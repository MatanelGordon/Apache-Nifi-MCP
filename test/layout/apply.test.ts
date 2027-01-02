/** Applying and undoing a layout, with the real tool `move_components` against a fake NiFi. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NiFiError, type RequestOptions } from 'nifi-analyzer';
import type { Llm } from '../../src/agent/llm.js';
import type { AgentTool } from '../../src/agent/tool.js';
import { applyLayout, undoLayout, type ApplyResult, type Mover } from '../../src/layout/apply.js';
import type { Layout, Level } from '../../src/layout/model.js';
import { readCanvas } from '../../src/nifi/canvas.js';
import { moveComponents } from '../../src/tools/move-components.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeBuildingNiFi } from '../support/fake-building.js';
import { toolContextFor } from '../support/tool-context.js';

const resources = useResources();

afterEach(() => { vi.restoreAllMocks(); });

/** The group Deliver: in -> Slow enrich -> Audit log, and one note. Everything gets a new place. */
async function setUp({ signal, decide }: { readonly signal?: AbortSignal; readonly decide?: Llm['decide'] } = {}) {
	const nifi = await startFakeBuildingNiFi(resources);
	const ids = addSampleFlow(nifi);
	const label = nifi.addLabel({ text: 'Orders', groupId: ids.deliverId, x: 700, y: 0, width: 200, height: 80 });
	const context = await toolContextFor(resources, nifi, signal ? { signal } : {});
	const level = await readCanvas(context.client, ids.deliverId);
	const invocations: unknown[] = [];
	const tool: AgentTool = {
		...moveComponents,
		async prepare(args, toolContext) {
			const change = await moveComponents.prepare!(args, toolContext);

			if (typeof change === 'string') return change;

			return { ...change, run: requireComplete => {
				invocations.push(args);

				return change.run(requireComplete);
			} };
		},
	};
	const mover: Mover = { tool, context, retryDelaysMs: [1, 1, 1], ...decide && { judge: { decide } as Llm } };
	const layout: Layout = {
		nodes: new Map(level.nodes.map((node, i) => [node.key, { x: 1000, y: i * 300 }])),
		edges: new Map(level.edges.map((edge, i) => [edge.key, [{ x: 900, y: i * 300 }]])),
		notes: new Map(level.notes.map(note => [note.key, { x: 1500, y: 0 }])),
	};
	const now = () => readCanvas(context.client, ids.deliverId);

	return {
		nifi, ids, label, context, level, layout, mover, invocations, now,
		apply: () => applyLayout(mover, level, layout),
		undo: async (result: ApplyResult) => undoLayout(mover, { nodes: result.undoNodes, connections: result.undoConnections, notes: result.undoNotes, unsettled: result.unsettled }, await now()),
	};
}

const places = ({ nodes, edges, notes }: Level) => [
	...[...nodes, ...notes].map(({ id, x, y }) => [id, x, y] as const),
	...edges.map(({ id, bends }) => [id, bends[0]?.x ?? 0, bends[0]?.y ?? 0] as const),
];

describe('applying a layout', () => {
	it('calls move_components once for every component, with only that one in it', async () => {
		const { level, layout, apply, invocations, context, now } = await setUp();
		const result = await apply();
		const all = [...level.nodes, ...level.edges, ...level.notes].map(({ id }) => id);

		expect(all).toHaveLength(6);
		expect(invocations.map(args => (args as { components: readonly { component: string }[] }).components.map(({ component }) => component))).toEqual(all.map(id => [id]));
		expect(result).toMatchObject({ movedNodes: 3, movedConnections: 2, movedNotes: 1, toolCalls: 6 });
		expect(result).not.toHaveProperty('stop');
		// The tool keeps the audit: one line for each call.
		expect(context.changes.lines()).toHaveLength(6);
		expect((await now()).nodes.map(({ y }) => y).sort()).toEqual([...layout.nodes.values()].map(({ y }) => y).sort());
	});

	it('takes everything back with one call each', async () => {
		const { level, apply, undo, now, invocations } = await setUp();
		const result = await apply();

		expect(places(await now())).not.toEqual(places(level));
		expect(await undo(result)).toEqual({ restored: 6, alreadyBack: 0, secured: 0, toolCalls: 6, skipped: [], left: { nodes: [], connections: [], notes: [] } });
		expect(invocations).toHaveLength(12);
		expect(new Set(places(await now()).map(String))).toEqual(new Set(places(level).map(String)));
	});

	it('makes no call for what is in its place already, may not be changed, or is a remote group', async () => {
		const { level, mover, invocations } = await setUp();
		const [first, second, third] = level.nodes;
		const changed: Level = { ...level, edges: [], notes: [], nodes: [first!, { ...second!, canWrite: false }, { ...third!, kind: 'REMOTE_GROUP' }] };
		const result = await applyLayout(mover, changed, {
			nodes: new Map([[first!.key, { x: first!.x, y: first!.y }], [second!.key, { x: 9, y: 9 }], [third!.key, { x: 9, y: 9 }]]), edges: new Map(), notes: new Map(),
		});

		expect(result).toMatchObject({ toolCalls: 0, movedNodes: 0 });
		expect(invocations).toEqual([]);
	});

	it('makes no call for a connection with more bends than the tool could put back, whatever the layout says', async () => {
		const { level, layout, mover, invocations } = await setUp();
		const [first, second] = level.edges;
		const bends = Array.from({ length: 51 }, (_, i) => ({ x: i, y: i }));
		const result = await applyLayout(mover, { ...level, nodes: [], notes: [], edges: [{ ...first!, bends }, second!] }, layout);

		expect(result).toMatchObject({ toolCalls: 1, movedConnections: 1 });
		expect(result).not.toHaveProperty('stop');
		expect(JSON.stringify(invocations)).not.toContain(first!.id);
	});

	it('tries again after an error of the server that passes', async () => {
		const { nifi, apply, level } = await setUp();

		nifi.fail({ method: 'PUT', path: new RegExp(`/${level.nodes[0]!.id}$`), status: 503, times: 2 });
		const result = await apply();

		expect(result).not.toHaveProperty('stop');
		expect(result.toolCalls).toBeGreaterThan(6);
		expect(result.undoNodes).toHaveLength(3);
	});

	describe('when NiFi makes a move but its answer is an error or gets lost', () => {
		const LOST = new NiFiError('timeout', 'NiFi did not answer in time.');

		/** Once the move of this component is made, its place cannot be read for that many requests. The client itself has given up on each by then. */
		const unreadableAfterMove = (mover: Mover, id: string, { answer, reads }: { readonly answer: NiFiError; readonly reads: number }): Mover => {
			const { client } = mover.context;
			let left = 0;
			let isAnswered = false;

			return { ...mover, context: { ...mover.context, client: {
				...client,
				async get<T>(path: string, options?: RequestOptions): Promise<T> {
					if (left > 0 && path.endsWith(`/${id}`)) {
						left -= 1;
						throw new NiFiError('server', 'Nobody knows.', 503);
					}

					return client.get<T>(path, options);
				},
				async put<T>(path: string, body: unknown, options?: RequestOptions): Promise<T> {
					const result = await client.put<T>(path, body, options);

					if (isAnswered || !path.endsWith(`/${id}`)) return result;

					isAnswered = true;
					left = reads;
					throw answer;
				},
			} } };
		};

		it.each([500, 502, 503])('counts, lists and undoes it after a %i, for a component, a connection and a label', async status => {
			const { nifi, level, apply, undo, now, context } = await setUp();
			const ids = [level.nodes[1]!.id, level.edges[0]!.id, level.notes[0]!.id];

			for (const id of ids) nifi.breakAnswers(id, status);

			const result = await apply();

			expect(result).toMatchObject({ movedNodes: 3, movedConnections: 2, movedNotes: 1 });
			expect(result).not.toHaveProperty('stop');
			expect([result.undoNodes, result.undoConnections, result.undoNotes].map(entries => entries.length)).toEqual([3, 2, 1]);
			expect(context.changes.lines()).toHaveLength(6);
			expect(context.changes.lines().every(line => line.startsWith('Moved '))).toBe(true);

			for (const id of ids) nifi.breakAnswers(id, status);

			expect(await undo(result)).toMatchObject({ restored: 6, alreadyBack: 0, skipped: [], left: { nodes: [], connections: [], notes: [] } });
			expect(new Set(places(await now()).map(String))).toEqual(new Set(places(level).map(String)));
		});

		it.each([
			['a 503', new NiFiError('server', 'Unavailable.', 503)],
			['a lost answer', LOST],
			['a page of a proxy', new NiFiError('not-nifi', 'That is no NiFi.')],
		])('finds out with the next try when the place could not be read right after %s', async (_, answer) => {
			const { mover, level, layout, context } = await setUp();
			const { id, name } = level.nodes[1]!;
			const result = await applyLayout(unreadableAfterMove(mover, id, { answer, reads: 1 }), level, layout);

			expect(result).toMatchObject({ movedNodes: 3, movedConnections: 2, movedNotes: 1, toolCalls: 7 });
			expect(result.undoNodes).toHaveLength(3);
			expect(result).not.toHaveProperty('stop');
			// One line for each move, and none that says it failed.
			expect(context.changes.lines()).toHaveLength(6);
			expect(context.changes.lines()[1]).toMatch(new RegExp(`^Moved .*${name}`));
			expect(context.changes.lines().join('\n')).not.toContain('Failed');
		});

		it('keeps it in the undo, and says that it is uncertain, when its place can never be read', async () => {
			const { mover, level, layout, context, nifi, now } = await setUp();
			const first = level.nodes[0]!;
			const result = await applyLayout(unreadableAfterMove(mover, first.id, { answer: new NiFiError('server', 'Unavailable.', 503), reads: Infinity }), level, layout);

			expect(result).toMatchObject({ movedNodes: 0, toolCalls: 4, undoNodes: [{ nodeId: first.id }], stop: { stoppedAt: first.name, mayHaveMoved: true } });
			expect(context.changes.lines()).toEqual([expect.stringMatching(/^Failed: Move .*could not be read/)]);
			expect(nifi.changes).toHaveLength(1);
			expect(await undoLayout(mover, { nodes: result.undoNodes, connections: [], notes: [] }, await now())).toMatchObject({ restored: 1, skipped: [] });
			expect(new Set(places(await now()).map(String))).toEqual(new Set(places(level).map(String)));
		});

		it('keeps it in the undo when the request is cancelled before the next try', async () => {
			const controller = new AbortController();
			const { mover, level, layout } = await setUp({ signal: controller.signal });
			const first = level.nodes[0]!;
			const unreadable = unreadableAfterMove(mover, first.id, { answer: LOST, reads: Infinity });
			const { client } = unreadable.context;
			const cancelled: Mover = { ...unreadable, context: { ...unreadable.context, client: { ...client, put: <T>(path: string, body: unknown): Promise<T> => client.put<T>(path, body).finally(() => controller.abort()) } } };

			expect(await applyLayout(cancelled, level, layout)).toMatchObject({ toolCalls: 1, undoNodes: [{ nodeId: first.id }], stop: { reason: 'cancelled', mayHaveMoved: true } });
		});

		it('names as unsettled only what it stopped at without knowing', async () => {
			const { nifi, apply, undo, level, now } = await setUp();
			const label = level.notes[0]!;

			nifi.holdBack(label.id);
			const result = await apply();

			expect(result).toMatchObject({ movedNodes: 3, movedConnections: 2, movedNotes: 0, unsettled: [label.id], stop: { mayHaveMoved: true } });
			nifi.holdBack(label.id, 0);
			expect(await undo(result)).toMatchObject({ restored: 5, alreadyBack: 1, secured: 1, toolCalls: 6, skipped: [] });
			expect(new Set(nifi.deliverLate())).toEqual(new Set(['refused']));
			expect(new Set(places(await now()).map(String))).toEqual(new Set(places(level).map(String)));
		});

		it('names nothing as unsettled after a run that worked, or that NiFi refused to go on with', async () => {
			const worked = await setUp();

			worked.nifi.holdBack(worked.level.nodes[0]!.id, 1);
			expect(await worked.apply()).toMatchObject({ movedNodes: 3, unsettled: [] });

			const refused = await setUp();

			refused.nifi.fail({ method: 'PUT', path: new RegExp(`/${refused.level.nodes[1]!.id}$`), status: 403, body: 'No.' });
			expect(await refused.apply()).toMatchObject({ unsettled: [], stop: { mayHaveMoved: false } });
		});

		it('leaves an unsettled one in the undo when the undo is cancelled, and when somebody has moved it since', async () => {
			const controller = new AbortController();
			const { nifi, mover, apply, level } = await setUp({ signal: controller.signal });
			const first = level.nodes[0]!;

			nifi.holdBack(first.id);
			const { undoNodes, unsettled } = await apply();
			const plan = { nodes: undoNodes, connections: [], notes: [], unsettled };
			const elsewhere: Level = { ...level, nodes: level.nodes.map(node => node.id === first.id ? { ...node, x: 7777, y: 8888 } : node) };

			expect(await undoLayout(mover, plan, elsewhere)).toMatchObject({ secured: 0, toolCalls: 0, skipped: [expect.stringContaining('7777, 8888')], left: { nodes: undoNodes } });
			controller.abort();
			expect(await undoLayout(mover, plan, level)).toMatchObject({ secured: 0, toolCalls: 0, left: { nodes: undoNodes } });
		});

		it('leaves it where somebody else has put it before the next try', async () => {
			const { mover, level, layout, nifi } = await setUp();
			const second = level.nodes[1]!;
			const unreadable = unreadableAfterMove(mover, second.id, { answer: LOST, reads: 1 });
			const { client } = unreadable.context;
			const moved: Mover = { ...unreadable, context: { ...unreadable.context, client: { ...client, async put<T>(path: string, body: unknown): Promise<T> {
				return client.put<T>(path, body).finally(() => {
					const processor = nifi.flow.processors.get(second.id);

					if (processor && path.endsWith(`/${second.id}`)) nifi.flow.processors.set(second.id, { ...processor, x: 7777, y: 8888, revision: processor.revision + 1 });
				});
			} } } };
			const result = await applyLayout(moved, level, layout);

			expect(nifi.flow.processors.get(second.id)).toMatchObject({ x: 7777, y: 8888 });
			expect(result).toMatchObject({ movedNodes: 1, stop: { stoppedAt: second.name, mayHaveMoved: true, reason: expect.stringContaining('7777, 8888') } });
			expect(result.undoNodes).toHaveLength(2);
		});

		it('keeps in the undo what it cannot restore for sure', async () => {
			const { mover, level, apply, undo, now, nifi } = await setUp();
			const result = await apply();
			const first = level.nodes[0]!;

			nifi.fail({ method: 'PUT', path: new RegExp(`/${first.id}$`), status: 503 });
			expect(await undo(result)).toMatchObject({ restored: 5, skipped: [expect.stringContaining(first.name)], left: { nodes: [{ nodeId: first.id }], connections: [], notes: [] } });
			nifi.recover();
			expect(await undoLayout(mover, { nodes: [result.undoNodes[0]!], connections: [], notes: [] }, await now())).toMatchObject({ restored: 1, skipped: [] });
		});
	});

	it('stops at the first failure that stays, and undoes exactly what moved before it', async () => {
		const { nifi, apply, undo, now, level } = await setUp();
		const failing = level.nodes[1]!;

		nifi.fail({ method: 'PUT', path: new RegExp(`/${failing.id}$`), status: 403, body: 'No.' });
		const result = await apply();

		expect(result.stop).toMatchObject({ stoppedAt: failing.name, mayHaveMoved: false });
		expect(result).toMatchObject({ movedNodes: 1, movedConnections: 0, movedNotes: 0, toolCalls: 2, undoNodes: [{ nodeId: level.nodes[0]!.id }] });
		nifi.recover();
		expect(await undo(result)).toMatchObject({ restored: 1, toolCalls: 1, skipped: [] });
		expect(new Set(places(await now()).map(String))).toEqual(new Set(places(level).map(String)));
	});

	it('gives up after three more tries when the server keeps failing', async () => {
		const { nifi, apply, level } = await setUp();

		nifi.fail({ method: 'GET', path: new RegExp(`^/processors/${level.nodes[0]!.id}$`), status: 500 });

		expect(await apply()).toMatchObject({ toolCalls: 4, movedNodes: 0, undoNodes: [], stop: { stoppedAt: level.nodes[0]!.name } });
	});

	it('undoes the rest when one thing is gone, and says which', async () => {
		const { apply, mover, now, nifi, level } = await setUp();
		const result = await apply();
		const gone = result.undoNodes[0]!.nodeId;

		nifi.flow.processors.delete(gone);
		nifi.flow.ports.delete(gone);
		const canvas = await now();
		const undone = await undoLayout(mover, { nodes: result.undoNodes, connections: [], notes: result.undoNotes }, canvas);

		expect(undone).toEqual({ restored: 3, alreadyBack: 0, secured: 0, toolCalls: 3, skipped: [gone], left: { nodes: [result.undoNodes[0]], connections: [], notes: [] } });
		expect(level.nodes.map(({ id }) => id)).toContain(gone);
	});

	it('asks the decision layer about every call, and stops when it refuses one', async () => {
		const decide = vi.fn<Llm['decide']>().mockResolvedValueOnce({ yes: true, answer: 'Y' }).mockResolvedValue({ yes: false, answer: 'N' });
		const { apply, level, invocations } = await setUp({ decide });
		const result = await apply();

		expect(decide).toHaveBeenCalledTimes(2);
		expect(decide.mock.calls[0]![0]).toContain(`Component ${level.nodes[0]!.id}`);
		expect(result).toMatchObject({ movedNodes: 1, toolCalls: 2, stop: { reason: expect.stringContaining('decision layer') } });
		expect(invocations).toHaveLength(1);
	});

	describe('when somebody changes a component right before its turn', () => {
		/** Moves the second component by hand once the run has read the canvas and moved the first. */
		const interrupted = (mover: Mover, nifi: Awaited<ReturnType<typeof setUp>>['nifi'], id: string): Mover => {
			let calls = 0;

			return { ...mover, tool: { ...mover.tool, prepare: (args, context) => {
				calls += 1;

				if (calls === 2) {
					const processor = nifi.flow.processors.get(id)!;

					nifi.flow.processors.set(id, { ...processor, x: 7777, y: 8888, revision: processor.revision + 1 });
				}

				return mover.tool.prepare!(args, context);
			} } };
		};

		it('an apply stops there, so that no undo record has a wrong old place', async () => {
			const { mover, nifi, level, layout } = await setUp();
			const second = level.nodes.filter(({ kind }) => kind === 'PROCESSOR')[1]!;

			expect(level.nodes[1]).toBe(second);
			const result = await applyLayout(interrupted(mover, nifi, second.id), level, layout);

			expect(nifi.flow.processors.get(second.id)).toMatchObject({ x: 7777, y: 8888 });
			expect(result).toMatchObject({ movedNodes: 1, toolCalls: 2, stop: { stoppedAt: second.name, reason: expect.stringContaining('7777, 8888') } });
			expect(result.undoNodes).toHaveLength(1);
		});

		it('an undo leaves it alone and takes back the rest', async () => {
			const { mover, nifi, level, apply, now } = await setUp();
			const result = await apply();
			const second = level.nodes[1]!;
			const undone = await undoLayout(interrupted(mover, nifi, second.id), { nodes: result.undoNodes, connections: result.undoConnections, notes: result.undoNotes }, await now());

			expect(nifi.flow.processors.get(second.id)).toMatchObject({ x: 7777, y: 8888 });
			expect(undone).toMatchObject({ restored: 5, skipped: [expect.stringContaining('7777, 8888')] });
		});
	});

	it('moves nothing once the request is cancelled', async () => {
		const controller = new AbortController();
		const { apply, invocations } = await setUp({ signal: controller.signal });

		controller.abort();
		expect(await apply()).toMatchObject({ toolCalls: 0, stop: { reason: 'cancelled' } });
		expect(invocations).toEqual([]);
	});

	it('keeps the undo of what moved when a tool breaks', async () => {
		const { mover, level, layout } = await setUp();
		let calls = 0;
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const tool: AgentTool = { ...mover.tool, prepare: (args, context) => {
			calls += 1;

			if (calls > 1) throw new TypeError('a bug');

			return mover.tool.prepare!(args, context);
		} };
		const result = await applyLayout({ ...mover, tool }, level, layout);

		expect(result).toMatchObject({ undoNodes: [{ nodeId: level.nodes[0]!.id }], stop: { reason: expect.stringContaining('unexpectedly') } });
		expect(log).toHaveBeenCalledOnce();
	});
});
