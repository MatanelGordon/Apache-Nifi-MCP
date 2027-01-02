import { describe, expect, it } from 'vitest';
import type { ToolCall } from '../../src/agent/llm.js';
import { callTool } from '../../src/agent/loop.js';
import { ALL_TOOLS } from '../../src/agent/registry.js';
import { ChangeError } from '../../src/changes/resolve.js';
import { bendConnection, moveComponent } from '../../src/nifi/positions.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { failureOf } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeBuildingNiFi } from '../support/fake-building.js';
import { runTool, toolContextFor, toolNamed, type ToolContextOptions } from '../support/tool-context.js';

const resources = useResources();

type Args = Readonly<Record<string, unknown>>;

async function setUp(options: ToolContextOptions = {}) {
	const nifi = await startFakeBuildingNiFi(resources);
	const ids = addSampleFlow(nifi);
	const context = await toolContextFor(resources, nifi, options);
	const { flow } = nifi;

	return {
		nifi, ids, context, flow,
		move: (components: readonly Args[], more: Args = {}) => runTool(toolNamed('move_components'), { group: 'Deliver', components, ...more }, context),
		at: (id: string) => {
			const item = flow.processors.get(id) ?? flow.ports.get(id) ?? flow.funnels.get(id) ?? flow.groups.get(id) ?? nifi.label(id);

			return item && [item.x, item.y];
		},
		lines: () => context.changes.lines(),
	};
}

describe('move_components', () => {
	it('moves every kind of component, by name, id or path, and lists old and new places', async () => {
		const { nifi, ids, flow, move, at, lines } = await setUp();
		const funnel = flow.addFunnel({ groupId: ids.deliverId, x: 5, y: 5 });
		const label = nifi.addLabel({ text: 'Orders', groupId: ids.deliverId });
		const inner = flow.addGroup({ name: 'Inner', groupId: ids.deliverId });
		const text = await move([
			{ component: 'slow ENRICH', x: 544, y: 0 }, { component: 'Deliver / Audit log', x: 1088, y: 0.5 }, { component: ids.ordersInId, x: -100, y: 40 },
			{ component: funnel.id, x: 10, y: 20 }, { component: 'Orders', x: 30, y: 40 }, { component: 'Inner', x: 50, y: 60 },
		]);

		expect([ids.slowId, ids.auditId, ids.ordersInId, funnel.id, label.id, inner.id].map(at)).toEqual([[544, 0], [1088, 0.5], [-100, 40], [10, 20], [30, 40], [50, 60]]);
		expect(text.split('\n')).toEqual([
			'Done: Moved 6 components in NiFi Flow / Deliver.',
			'- processor “Slow enrich”: from 0, 250 to 544, 0',
			'- processor “Audit log”: from 0, 500 to 1088, 0.5',
			'- input port “in”: from 0, 0 to -100, 40',
			`- funnel (id ${funnel.id}): from 5, 5 to 10, 20`,
			`- label “Orders” (id ${label.id}): from 0, 0 to 30, 40`,
			'- process group “Inner”: from 0, 0 to 50, 60',
			'Running while they were moved, which does not disturb them: processor “Slow enrich”, processor “Audit log”, input port “in”.',
			'NiFi shows the new places. To undo this, move them back to the old ones above.',
		]);
		expect(lines()).toHaveLength(6);
		expect(lines()[0]).toBe('Moved processor “Slow enrich” in NiFi Flow / Deliver: from 0, 250 to 544, 0.');
	});

	it('bends a connection and makes it straight again', async () => {
		const { nifi, ids, move, lines } = await setUp();

		expect(await move([{ component: ids.toSlowId, bends: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }])).toContain('bends from none to (1, 2) (3, 4)');
		expect(nifi.bendsOf(ids.toSlowId)).toEqual([{ x: 1, y: 2 }, { x: 3, y: 4 }]);
		await move([{ component: 'in -> Slow enrich', bends: [] }]);
		expect(nifi.bendsOf(ids.toSlowId)).toEqual([]);
		expect(lines()[1]).toBe(`Moved connection from “in” to “Slow enrich” (id ${ids.toSlowId}) in NiFi Flow / Deliver: bends from (1, 2) (3, 4) to none.`);
	});

	it('shifts the whole list, bends included', async () => {
		const { nifi, ids, move, at } = await setUp();

		nifi.setBends(ids.toSlowId, [{ x: 100, y: 100 }]);
		await move([{ component: 'Slow enrich' }, { component: 'Audit log' }, { component: ids.toSlowId }], { shift: { dx: 400, dy: -50 } });
		expect([at(ids.slowId), at(ids.auditId), nifi.bendsOf(ids.toSlowId)]).toEqual([[400, 200], [400, 450], [{ x: 500, y: 50 }]]);
	});

	it('sends nothing for what is there already', async () => {
		const { nifi, move, lines } = await setUp();
		const text = await move([{ component: 'Slow enrich', x: 0, y: 250 }]);

		expect(text).toBe('Moved 0 of 1 component in NiFi Flow / Deliver.\n- processor “Slow enrich” was there already: 0, 250');
		expect(nifi.changes).toEqual([]);
		expect(lines()).toEqual([]);
	});

	it('moves the rest when one is missing or refused, and says which and why', async () => {
		const { nifi, ids, move, at, lines } = await setUp();

		nifi.fail({ method: 'PUT', path: new RegExp(`/processors/${ids.slowId}$`), status: 403, body: 'Not allowed.' });
		const text = await move([{ component: 'Nowhere', x: 1, y: 1 }, { component: 'Slow enrich', x: 1, y: 1 }, { component: ids.tagId, x: 1, y: 1 }, { component: 'Audit log', x: 7, y: 8 }]);

		expect(text).toMatch(/^Done: Moved 1 of 4 components in NiFi Flow \/ Deliver\.\n/);
		expect(text).toContain('- “Nowhere” was not moved: There is no “Nowhere” directly in this group.');
		expect(text).toMatch(/- processor “Slow enrich” was not moved: .*Not allowed\./);
		// On another level of the flow.
		expect(text).toContain(`- “${ids.tagId}” was not moved: `);
		expect([at(ids.slowId), at(ids.tagId), at(ids.auditId)]).toEqual([[0, 250], [0, 250], [7, 8]]);
		expect(lines()).toEqual(['Moved processor “Audit log” in NiFi Flow / Deliver: from 0, 500 to 7, 8.']);
	});

	it('fails when nothing could be moved', async () => {
		const { nifi, move, lines } = await setUp();
		const error = await failureOf(move([{ component: 'Nowhere', x: 1, y: 1 }]));

		expect(error).toBeInstanceOf(ChangeError);
		expect(error.message).toMatch(/^Moved 0 of 1 component/);
		expect([nifi.changes, lines()]).toEqual([[], []]);
	});

	it('does not guess between two of the same name', async () => {
		const { ids, flow, move } = await setUp();
		const other = flow.addProcessor({ name: 'Audit log', groupId: ids.deliverId });
		const { message } = await failureOf(move([{ component: 'Audit log', x: 1, y: 1 }]));

		expect(message).toContain('fits several things here. Use the id: ');
		expect(message).toContain(ids.auditId);
		expect(message).toContain(other.id);
	});

	it.each([
		['both a place and a shift', [{ component: 'Slow enrich', x: 1, y: 1 }], { shift: { dx: 1 } }, /a shift for the whole list/],
		['bends and a place', [{ component: 'Slow enrich', x: 1, y: 1, bends: [] }], {}, /both bends and a position/],
		['half a place', [{ component: 'Slow enrich', x: 1 }], {}, /Give both x and y/],
		['one component twice', [{ component: 'Slow enrich', x: 1, y: 1 }, { component: 'Deliver / Slow enrich', x: 2, y: 2 }], {}, /in the list twice/],
		['a group that does not exist', [{ component: 'Slow enrich', x: 1, y: 1 }], { group: 'Nowhere' }, /^There is no process group called “Nowhere”/],
		['bends for a processor', [{ component: 'Slow enrich', bends: [] }], {}, /Only a connection has bends/],
		['a place for a connection', [{ component: 'in -> Slow enrich', x: 1, y: 1 }], {}, /A connection has no position/],
		['a shift that leads too far', [{ component: 'Slow enrich' }], { shift: { dy: 999_900 } }, /is not a usable position/],
	])('refuses %s, and moves nothing', async (_, components, more, message) => {
		const { nifi, move, lines } = await setUp();

		expect((await failureOf(move(components, more))).message).toMatch(message);
		expect([nifi.changes, lines()]).toEqual([[], []]);
	});

	it('takes at most 100 components and no coordinate that is not a usable number', async () => {
		const { nifi, move } = await setUp();
		const many = Array.from({ length: 101 }, (_, i) => ({ component: `P${i}`, x: 0, y: 0 }));

		await expect(move(many)).rejects.toThrow('at most 100 components fit in one call');

		for (const x of [Number.NaN, Infinity, 1_000_001, -1_000_001, '5', null]) await expect(move([{ component: 'Slow enrich', x, y: 0 }])).rejects.toThrow();

		expect(nifi.changes).toEqual([]);
	});

	it('moves nothing more once the call is stopped, and says so', async () => {
		const stop = new AbortController();
		const { nifi, move, lines } = await setUp({ signal: stop.signal });

		stop.abort(new Error('Cancelled'));
		expect((await failureOf(move([{ component: 'Slow enrich', x: 1, y: 1 }]))).message).toContain('processor “Slow enrich” was not moved: the call was stopped.');
		expect([nifi.changes, lines()]).toEqual([[], []]);
	});
});

describe('moving one component', () => {
	it('reads it again and retries once when somebody else changed it, whatever NiFi answers then', async () => {
		const { nifi, ids, context, at } = await setUp();

		nifi.editInBetween(ids.slowId);
		expect(await moveComponent(context.client, { kind: 'PROCESSOR', id: ids.slowId }, { x: 9, y: 9 })).toEqual({ from: { x: 0, y: 250 }, to: { x: 9, y: 9 }, changed: true });
		nifi.fail({ method: 'PUT', path: /^\/processors\//, status: 409, body: '[1, x, y] is not the most up-to-date revision.', times: 1 });
		await moveComponent(context.client, { kind: 'PROCESSOR', id: ids.slowId }, { x: 10, y: 10 });
		expect(at(ids.slowId)).toEqual([10, 10]);
		nifi.editInBetween(ids.toSlowId);
		await bendConnection(context.client, ids.toSlowId, [{ x: 1, y: 1 }]);
		expect(nifi.bendsOf(ids.toSlowId)).toEqual([{ x: 1, y: 1 }]);
	});

	it('gives up after the second conflict, and does not retry another refusal', async () => {
		const { nifi, ids, context, at } = await setUp();

		nifi.editInBetween(ids.slowId, 5);
		expect((await failureOf(moveComponent(context.client, { kind: 'PROCESSOR', id: ids.slowId }, { x: 9, y: 9 }))).message).toContain('not the most up-to-date revision');
		expect(nifi.count('PUT', /^\/processors\//)).toBe(2);
		nifi.fail({ method: 'PUT', path: /^\/processors\//, status: 400, body: 'Something else is wrong.' });
		await failureOf(moveComponent(context.client, { kind: 'PROCESSOR', id: ids.auditId }, { x: 9, y: 9 }));
		expect(nifi.count('PUT', /^\/processors\//)).toBe(3);
		expect(at(ids.slowId)).toEqual([0, 250]);
	});

	it('looks where it is when the answer got lost', async () => {
		const { nifi, ids, context, move, lines } = await setUp();

		nifi.fail({ method: 'PUT', path: /^\/processors\//, reset: true, times: 1 });
		expect((await failureOf(moveComponent(context.client, { kind: 'PROCESSOR', id: ids.slowId }, { x: 9, y: 9 }))).message).toContain('may have made this change all the same');
		nifi.fail({ method: 'PUT', path: /^\/processors\//, reset: true, times: 1 });
		await failureOf(move([{ component: 'Slow enrich', x: 9, y: 9 }]));
		expect(lines()).toHaveLength(1);
		expect(lines()[0]).toMatch(/^Failed: Move processor “Slow enrich” in NiFi Flow \/ Deliver\. /);
	});

	it.each([500, 502, 503])('counts as moved when NiFi made the change but answered %i', async status => {
		const { nifi, ids, context, move, at, lines } = await setUp();

		nifi.breakAnswers(ids.slowId, status);
		expect(await moveComponent(context.client, { kind: 'PROCESSOR', id: ids.slowId }, { x: 9, y: 9 })).toEqual({ from: { x: 0, y: 250 }, to: { x: 9, y: 9 }, changed: true });
		nifi.breakAnswers(ids.toSlowId, status);
		expect(await bendConnection(context.client, ids.toSlowId, [{ x: 1, y: 1 }])).toMatchObject({ changed: true });
		nifi.breakAnswers(ids.auditId, status);
		expect(await move([{ component: 'Audit log', x: 7, y: 8 }])).toMatch(/^Done: Moved 1 component /);
		expect(at(ids.auditId)).toEqual([7, 8]);
		expect(lines()).toEqual(['Moved processor “Audit log” in NiFi Flow / Deliver: from 0, 500 to 7, 8.']);
	});

	it('does not claim that nothing moved when NiFi answered with an error of its own, and logs it', async () => {
		const { nifi, ids, move, lines } = await setUp();

		nifi.fail({ method: 'PUT', path: new RegExp(`/${ids.slowId}$`), status: 503, body: 'Busy.' });
		const { message } = await failureOf(move([{ component: 'Slow enrich', x: 9, y: 9 }]));

		expect(message).toContain('processor “Slow enrich” may or may not have been moved: Busy.');
		expect(message).not.toContain('was not moved');
		expect(message).not.toMatch(/^Moved 0/);
		expect(lines()).toEqual(['Failed: Move processor “Slow enrich” in NiFi Flow / Deliver. Busy.']);
	});

	it('still says that a refusal moved nothing', async () => {
		const { nifi, ids, move, lines } = await setUp();

		nifi.fail({ method: 'PUT', path: new RegExp(`/${ids.slowId}$`), status: 403, body: 'No.' });
		expect((await failureOf(move([{ component: 'Slow enrich', x: 9, y: 9 }]))).message).toBe('Moved 0 of 1 component in NiFi Flow / Deliver.\n- processor “Slow enrich” was not moved: No.');
		expect(lines()).toEqual([]);
	});

	it('fails when NiFi took the change but shows another place', async () => {
		const { nifi, ids, context } = await setUp();

		nifi.fail({ method: 'PUT', path: /^\/processors\//, status: 200, body: '{}', contentType: 'application/json', times: 1 });
		expect((await failureOf(moveComponent(context.client, { kind: 'PROCESSOR', id: ids.slowId }, { x: 9, y: 9 }))).message).toBe('NiFi accepted 9, 9, but shows 0, 250.');
	});
});

describe('a move that reaches NiFi late', () => {
	const ROW = [['a component', 'slowId'], ['a connection', 'toSlowId']] as const;
	/** The same edit for both, with a place or bends at that height. */
	const mover = ({ context, ids }: Awaited<ReturnType<typeof setUp>>, which: 'slowId' | 'toSlowId') => (y: number, expected?: number) => which === 'slowId'
		? moveComponent(context.client, { kind: 'PROCESSOR', id: ids.slowId }, { x: 0, y }, expected === undefined ? undefined : { x: 0, y: expected })
		: bendConnection(context.client, ids.toSlowId, [{ x: 0, y }], expected === undefined ? undefined : [{ x: 0, y: expected }]);
	const heightOf = ({ nifi, ids }: Awaited<ReturnType<typeof setUp>>, which: 'slowId' | 'toSlowId') => which === 'slowId' ? nifi.flow.processors.get(ids.slowId)!.y : nifi.bendsOf(ids.toSlowId)[0]?.y;

	it.each(ROW)('is refused once any later move of %s was made', async (_, which) => {
		const all = await setUp();
		const move = mover(all, which);

		await move(10);
		all.nifi.holdBack(all.ids[which], 1);
		await expect(move(20)).rejects.toThrow();
		await move(20);
		await move(10);
		expect(all.nifi.deliverLate()).toEqual(['refused']);
		expect(heightOf(all, which)).toBe(10);
	});

	it.each(ROW)('is refused once %s was written again where it is, which only happens when the caller expects it there', async (_, which) => {
		const all = await setUp();
		const move = mover(all, which);

		await move(10);
		all.nifi.holdBack(all.ids[which], 2);
		await expect(move(20)).rejects.toThrow();
		await expect(move(20)).rejects.toThrow();
		const sent = all.nifi.changes.length;

		expect(await move(10)).toMatchObject({ changed: false });
		expect(all.nifi.changes).toHaveLength(sent);
		expect(await move(10, 10)).toMatchObject({ changed: false });
		expect(all.nifi.changes).toHaveLength(sent + 1);
		expect(all.nifi.deliverLate()).toEqual(['refused', 'refused']);
		expect(heightOf(all, which)).toBe(10);
	});

	it('stays uncertain when what NiFi shows afterwards is no component', async () => {
		const { nifi, ids, context } = await setUp();
		const { client } = context;
		const get = async <T>(path: string): Promise<T> => nifi.changes.length > 0 ? null as T : client.get<T>(path);

		await expect(moveComponent({ ...client, get }, { kind: 'PROCESSOR', id: ids.slowId }, { x: 9, y: 9 })).rejects.toThrow(/^NiFi accepted the change\. Where it is now could not be read/);
	});

	it.each(ROW)('is not called refused when writing %s again got no answer and left no trace', async (_, which) => {
		const all = await setUp();
		const move = mover(all, which);

		await move(10);
		all.nifi.holdBack(all.ids[which], 1);
		await expect(move(10, 10)).rejects.toThrow(/did not answer/);
		// This time NiFi does it, and only the answer breaks. Its revision tells.
		all.nifi.breakAnswers(all.ids[which], 503);
		expect(await move(10, 10)).toMatchObject({ changed: false });
	});
});

describe('what a request lets the model move', () => {
	const call = (args: object): ToolCall => ({ id: 'c', type: 'function', function: { name: 'move_components', arguments: JSON.stringify(args) } });
	const ask = async (request: string, args: object) => {
		const { nifi, context } = await setUp();

		return { text: await callTool(ALL_TOOLS, call(args), context, { request, mode: 'named' }), changes: nifi.changes };
	};
	const two = { group: 'Deliver', components: [{ component: 'Slow enrich', x: 1, y: 1 }, { component: 'Audit log', x: 2, y: 2 }] };

	it('is what it names itself or by its group', async () => {
		expect((await ask('Move Slow enrich and Audit log', two)).text).toMatch(/^Done: /);
		expect((await ask('Tidy up Deliver', two)).text).toMatch(/^Done: /);
		const refused = await ask('Move Slow enrich', two);

		expect(refused.text).toMatch(/^Not changed: the request does not name processor “Audit log” in “Deliver”/);
		expect(refused.changes).toEqual([]);
	});

	it('is a connection when both its ends are named', async () => {
		const bend = { group: 'Deliver', components: [{ component: 'Slow enrich -> Audit log', bends: [{ x: 1, y: 1 }] }] };

		expect((await ask('Bend the arrow from Slow enrich to Audit log', bend)).text).toMatch(/^Done: /);
		expect((await ask('Bend the arrow after Slow enrich', bend)).text).toMatch(/^Not changed: the request does not name both ends of the connection/);
	});

	it('is a long list only when the request names the group', async () => {
		const many = { group: 'Deliver', components: Array.from({ length: 11 }, (_, i) => ({ component: `P${i}`, x: 0, y: 0 })) };

		expect((await ask('Move P0, P1 and the others', many)).text).toMatch(/^Not changed: the request does not name process group “Deliver”/);
		expect((await ask('Arrange Deliver', many)).text).toContain('“P0” was not moved');
	});

	it('is not what no request names, even when it does not exist', async () => {
		expect((await ask('What is in the flow?', { components: [{ component: 'Nowhere', x: 1, y: 1 }] })).text).toMatch(/^Not changed: the request does not name “Nowhere”/);
	});
});

describe('show_group with positions', () => {
	it('lists where everything is, and only when asked', async () => {
		const { nifi, ids, context } = await setUp();

		nifi.setBends(ids.toSlowId, [{ x: 1, y: 2 }]);
		nifi.addLabel({ text: 'Line one\nline “two”', groupId: ids.deliverId, x: 7, y: 8 });
		const text = await runTool(toolNamed('show_group'), { group: 'Deliver', positions: true }, context);

		expect(text).toContain('## Positions (x, y of the top left corner)\n- processor “Slow enrich”: 0, 250\n');
		expect(text).toContain("- label “Line one line 'two'” (id ");
		expect(text).toContain(`- connection from “in” to “Slow enrich” (id ${ids.toSlowId}): bends (1, 2)`);
		expect(await runTool(toolNamed('show_group'), { group: 'Deliver' }, context)).not.toContain('Positions');
	});
});
