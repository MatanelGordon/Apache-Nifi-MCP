/**
 * The layout tools against real NiFi 1.28 and 2.2, with FlowFiles that really move and a live model
 * that really classifies. See `layout-stage.ts` for what is real and what is scripted.
 *
 *   pnpm test:e2e test/e2e/layout.test.ts
 *
 * Needs a model at http://127.0.0.1:5000/v1 (LAYOUT_E2E_MODEL_URL, LAYOUT_E2E_MODEL) for the notes.
 * What the model answers is never fixed here, so the notes fail when it classifies them wrongly.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { eventually, openOwnGroup } from '../../nifi-analyzer/test/e2e/own-group.js';
import { TARGETS } from '../../nifi-analyzer/test/e2e/seed.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import type { ScriptedCall } from '../support/fake-vllm.js';
import { picturesIn, problemsOf } from '../support/pictures.js';
import {
	addLabel, addRemoteGroup, bendArrow, byName, canvasOf, checkValid, contains, countsOf, dragProcessor, gapBetween, limitQueues, movedBetween, openLayoutStage, overlapping, provenanceOf, startBreakingProxy,
	type Canvas, type LayoutStage,
} from './layout-stage.js';
import { removeOwnGroup } from './stage.js';

const SCHEMA = '{"type":"record","name":"order","fields":[{"name":"id","type":"int"},{"name":"customer","type":"string"}]}';
const MAX_HOPS = 3;
const RECORDS = 10;
/** A note beside its processor is at most this far from it. */
const BESIDE = 64;

const create = (group: string, type: string, name: string, more: object = {}): ScriptedCall => ({ name: 'create_processor', arguments: { group, type, name, ...more } });
const service = (group: string, type: string, name: string): ScriptedCall => ({ name: 'create_controller_service', arguments: { group, type, name } });
const port = (group: string, direction: 'input' | 'output', name: string): ScriptedCall => ({ name: 'create_port', arguments: { group, direction, name } });
const state = (component: string, action: string): ScriptedCall => ({ name: 'set_state', arguments: { component, action } });
const link = (group: string, from: string, to: string, more: object = {}): ScriptedCall => ({ name: 'connect', arguments: { from: `${group} / ${from}`, to: `${group} / ${to}`, ...more } });
/** An expression of NiFi's language. */
const el = (expression: string): string => `\${${expression}}`;
const on = (...relationships: readonly string[]): object => ({ relationships });
/** How often the server says it called the tool that moves one component. */
const toolCallsIn = (text: string): number => Number(/^move_components ran (\d+) times?, with one component per call\.$/m.exec(text)?.[1] ?? Number.NaN);

/** Applies an option, checks it in NiFi, undoes it and checks that too. Returns what NiFi showed in between. */
async function applyAndUndo(stage: LayoutStage, groupId: string, previewId: string, option: string): Promise<{ readonly before: Canvas; readonly after: Canvas; readonly applied: string; readonly undone: string }> {
	const before = await canvasOf(stage.http, groupId);
	const applied = await stage.apply(previewId, option);

	expect(applied).toMatchObject({ isError: false });
	const after = await canvasOf(stage.http, groupId);
	const moved = movedBetween(before, after);

	expect(moved.length).toBeGreaterThan(0);
	expect(toolCallsIn(applied.text)).toBe(moved.length);
	expect(overlapping(after.nodes)).toEqual([]);
	const undone = await stage.apply(previewId, 'original');

	expect(undone).toMatchObject({ isError: false });
	expect(await canvasOf(stage.http, groupId)).toEqual(before);
	expect(toolCallsIn(undone.text)).toBe(moved.length);
	// The canvas is as in the preview again, and still the preview counts only once.
	expect(await stage.apply(previewId, option)).toMatchObject({ isError: true, text: expect.stringContaining('already used') });
	expect(await canvasOf(stage.http, groupId)).toEqual(before);

	return { before, after, applied: applied.text, undone: undone.text };
}

describe.each([TARGETS.v1, TARGETS.v2])('layout on NiFi $name', target => {
	const resources = useResources('all');
	let stage: LayoutStage;

	beforeAll(async () => { stage = await openLayoutStage(resources, target); });

	const makeGroup = async (name: string): Promise<{ readonly id: string; readonly path: string }> => {
		await stage.build([{ name: 'create_group', arguments: { name, parent: stage.groupName } }]);

		return { id: byName((await canvasOf(stage.http, stage.groupId)).nodes, name).id, path: `${stage.groupName} / ${name}` };
	};

	it('moves records from GenerateRecord to LogAttribute, then lays the flow out and back', async () => {
		const { http, build } = stage;
		const { id, path } = await makeGroup('Records');
		const records = { 'Record Reader': 'Layout reader', 'Record Writer': 'Layout writer' };

		await build([
			service(path, 'JsonTreeReader', 'Layout reader'), service(path, 'JsonRecordSetWriter', 'Layout writer'),
			state(`${path} / Layout reader`, 'enable'), state(`${path} / Layout writer`, 'enable'),
			create(path, 'GenerateRecord', 'Generate', { properties: { 'Record Writer': 'Layout writer', 'Number of Records': String(RECORDS), 'Schema Text': SCHEMA }, scheduling: { period: '1 sec' } }),
			create(path, 'SplitRecord', 'Split', { properties: { ...records, 'Records Per Split': '1' }, auto_terminate: ['failure', 'original'] }),
			create(path, 'UpdateAttribute', 'Mark', { properties: { origin: 'layout-e2e' } }),
			create(path, 'LogAttribute', 'Log', { auto_terminate: ['success'] }),
			link(path, 'Generate', 'Split', on('success')), link(path, 'Split', 'Mark', on('splits')), link(path, 'Mark', 'Log', on('success')),
		]);
		await limitQueues(http, id);
		await checkValid(http, id);
		const { nodes } = await canvasOf(http, id);
		const counts = async () => Object.fromEntries(await Promise.all(['Generate', 'Split', 'Mark', 'Log'].map(async name => [name, await countsOf(http, 'processors', byName(nodes, name).id)] as const)));

		await build([state(path, 'start')]);

		try {
			await eventually('records reach LogAttribute', async () => (await counts()).Log!.in >= 2 * RECORDS);
		} finally {
			await build([state(path, 'stop')]);
		}

		const flowed = await counts();
		const logged = await provenanceOf(http, byName(nodes, 'Log').id, 'DROP');

		expect(flowed.Generate!.out).toBeGreaterThan(0);
		expect(flowed.Split!.out).toBeGreaterThanOrEqual(flowed.Split!.in * RECORDS);
		expect(flowed.Log!.in).toBeGreaterThanOrEqual(2 * RECORDS);
		expect(logged.length).toBeGreaterThan(0);

		for (const attributes of logged) expect(attributes).toMatchObject({ origin: 'layout-e2e', 'record.count': '1' });

		const preview = await stage.preview(path, false);
		const result = await applyAndUndo(stage, id, preview.id, 'B');

		stage.record('records.json', { version: stage.version, counts: flowed, provenance: { type: 'DROP', events: logged.length, first: logged[0] }, preview: preview.answer.text, ...result });
	});

	it('sends FlowFiles around a bounded loop and out again, and lays out one level at a time', async () => {
		const { http, build } = stage;
		const outer = await makeGroup('Branches');
		const loop = `${outer.path} / Hop loop`;
		const archive = `${outer.path} / Archive`;

		await build([
			{ name: 'create_group', arguments: { name: 'Hop loop', parent: outer.path } }, { name: 'create_group', arguments: { name: 'Archive', parent: outer.path } },
			port(loop, 'input', 'hop in'), port(loop, 'output', 'hop out'), port(archive, 'input', 'archive in'),
			create(loop, 'UpdateAttribute', 'Count hop', { properties: { hop: el('hop:replaceNull(0):plus(1)') } }),
			create(loop, 'RouteOnAttribute', 'Enough hops', { properties: { done: el(`hop:ge(${MAX_HOPS})`) } }),
			link(loop, 'hop in', 'Count hop'), link(loop, 'Count hop', 'Enough hops', on('success')),
			link(loop, 'Enough hops', 'Count hop', on('unmatched')), link(loop, 'Enough hops', 'hop out', on('done')),
			create(archive, 'LogAttribute', 'Log result', { auto_terminate: ['success'] }), link(archive, 'archive in', 'Log result'),
		]);
		await build([
			create(outer.path, 'GenerateFlowFile', 'Source', { properties: { 'Batch Size': '4' }, scheduling: { period: '1 sec' } }),
			create(outer.path, 'UpdateAttribute', 'Draw lot', { properties: { lot: el('random():mod(2)') } }),
			create(outer.path, 'RouteOnAttribute', 'By lot', { properties: { even: el('lot:equals(0)') } }),
			create(outer.path, 'UpdateAttribute', 'Even', { properties: { branch: 'even' } }), create(outer.path, 'UpdateAttribute', 'Odd', { properties: { branch: 'odd' } }),
			link(outer.path, 'Source', 'Draw lot', on('success')), link(outer.path, 'Draw lot', 'By lot', on('success')),
			link(outer.path, 'By lot', 'Even', on('even')), link(outer.path, 'By lot', 'Odd', on('unmatched')),
			link(outer.path, 'Even', 'Hop loop', { ...on('success'), to_port: 'hop in' }), link(outer.path, 'Odd', 'Hop loop', { ...on('success'), to_port: 'hop in' }),
			link(outer.path, 'Hop loop', 'Archive', { from_port: 'hop out', to_port: 'archive in' }),
		]);
		const level = await canvasOf(http, outer.id);
		const loopId = byName(level.nodes, 'Hop loop').id;
		const archiveId = byName(level.nodes, 'Archive').id;

		for (const id of [outer.id, loopId, archiveId]) {
			await limitQueues(http, id);
			await checkValid(http, id);
		}

		const inside = await canvasOf(http, loopId);
		const arrow = (relationship: string): string => inside.arrows.find(({ relationships }) => relationships.includes(relationship))!.id;
		const logId = byName((await canvasOf(http, archiveId)).nodes, 'Log result').id;
		const counts = async () => ({
			even: await countsOf(http, 'processors', byName(level.nodes, 'Even').id), odd: await countsOf(http, 'processors', byName(level.nodes, 'Odd').id),
			countHop: await countsOf(http, 'processors', byName(inside.nodes, 'Count hop').id),
			feedback: await countsOf(http, 'connections', arrow('unmatched')), exit: await countsOf(http, 'connections', arrow('done')),
			log: await countsOf(http, 'processors', logId),
		});

		await build([state(outer.path, 'start')]);

		try {
			await eventually('FlowFiles go around, out, and through both branches', async () => {
				const now = await counts();

				return now.feedback.out > 0 && now.exit.out > 0 && now.log.in >= 8 && now.even.in > 0 && now.odd.in > 0;
			});
			// Only the source stops first, so that every FlowFile on its way comes out.
			await build([state(`${outer.path} / Source`, 'stop')]);
			await eventually('everything came out', async () => (await http.get(`/process-groups/${outer.id}`)).data.status.aggregateSnapshot.flowFilesQueued === 0);
		} finally {
			await build([state(outer.path, 'stop')]);
		}

		const flowed = await eventually('the counts agree', async () => {
			const now = await counts();

			return now.feedback.out === now.exit.out * (MAX_HOPS - 1) && now.log.in === now.exit.out ? now : null;
		});
		const logged = await provenanceOf(http, logId, 'DROP');

		expect(flowed.feedback.out).toBeGreaterThan(0);
		expect(flowed.exit.out).toBeGreaterThan(0);
		expect(logged.length).toBeGreaterThan(0);

		// Each one left exactly when it reached the limit.
		for (const attributes of logged) expect(attributes.hop).toBe(String(MAX_HOPS));

		const before = { top: await canvasOf(http, stage.groupId), loop: await canvasOf(http, loopId), archive: await canvasOf(http, archiveId) };
		const upper = await stage.preview(outer.path, false);
		const upperResult = await applyAndUndo(stage, outer.id, upper.id, 'B');
		const top = (name: string): number => byName(upperResult.after.nodes, name).y;

		// The groups take their place in the flow, although the arrows end at ports inside them.
		expect(top('Hop loop')).toBeGreaterThan(Math.max(top('Even'), top('Odd')));
		expect(top('Archive')).toBeGreaterThan(top('Hop loop'));

		for (const touching of upperResult.after.arrows.filter(({ from, to }) => [loopId, archiveId].some(id => id === from || id === to))) expect(touching.bends).toHaveLength(2);

		// Once more without an undo, to see that only this one level moves.
		const again = await stage.preview(outer.path, false);

		expect(await stage.apply(again.id, 'C')).toMatchObject({ isError: false });
		expect({ top: await canvasOf(http, stage.groupId), loop: await canvasOf(http, loopId), archive: await canvasOf(http, archiveId) }).toEqual(before);
		const upperNow = await canvasOf(http, outer.id);
		const inner = await stage.preview(loop, false);
		const innerResult = await applyAndUndo(stage, loopId, inner.id, 'B');
		const feedback = innerResult.after.arrows.find(({ id }) => id === arrow('unmatched'))!;
		const forward = innerResult.after.arrows.find(({ from, to }) => from === feedback.to && to === feedback.from)!;

		// Both ways between the same two processors must not lie on top of each other.
		expect(feedback.bends).not.toEqual([...forward.bends].reverse());
		expect(await canvasOf(http, outer.id)).toEqual(upperNow);
		expect(await canvasOf(http, archiveId)).toEqual(before.archive);

		// The arrow that leads back runs beside the components, and the page shows all of it.
		for (const { html } of [upper, inner]) {
			expect(picturesIn(html).length).toBeGreaterThan(1);
			expect(problemsOf(picturesIn(html))).toEqual([]);
		}

		stage.record('loop-preview.html', inner.html);
		stage.record('loop.json', { version: stage.version, maxHops: MAX_HOPS, counts: flowed, provenance: { type: 'DROP', events: logged.length, hops: logged.map(({ hop }) => hop), branches: logged.map(({ branch }) => branch) }, upper: { preview: upper.answer.text, ...upperResult }, inner: { preview: inner.answer.text, ...innerResult } });
	});

	it('moves background notes with their processors, keeps text beside them, and leaves an unclear note alone', async () => {
		const { http, build } = stage;
		const { id, path } = await makeGroup('Notes');
		const at = (x: number, y: number): object => ({ position: { x, y } });

		await build([
			create(path, 'GenerateFlowFile', 'Fetch orders', { scheduling: { period: '1 sec' }, ...at(1000, 1400) }),
			create(path, 'UpdateAttribute', 'Validate order', at(2200, 300)),
			create(path, 'UpdateAttribute', 'Store order', at(100, 900)),
			create(path, 'LogAttribute', 'Notify customer', { auto_terminate: ['success'], ...at(100, 1150) }),
			link(path, 'Fetch orders', 'Validate order', on('success')), link(path, 'Validate order', 'Store order', on('success')), link(path, 'Store order', 'Notify customer', on('success')),
		]);
		const notes = {
			text: await addLabel(http, id, 'Checks that every order has an id and a total. Ask the billing team before you change it.', { x: 2200, y: 180, width: 352, height: 96 }),
			single: await addLabel(http, id, 'Ingest', { x: 950, y: 1330, width: 452, height: 248 }),
			multi: await addLabel(http, id, 'Delivery', { x: 50, y: 830, width: 452, height: 498 }),
			unclear: await addLabel(http, id, 'TODO', { x: 1300, y: 700, width: 120, height: 60 }),
		};
		const preview = await stage.preview(path, true);
		const option = 'B';
		const before = await canvasOf(http, id);

		stage.record('notes-preview.html', preview.html);
		const { after, applied, undone } = await applyAndUndo(stage, id, preview.id, option);
		const label = (canvas: Canvas, which: keyof typeof notes) => canvas.labels.find(item => item.id === notes[which])!;
		const node = (canvas: Canvas, name: string) => byName(canvas.nodes, name);
		const shift = (from: { readonly x: number; readonly y: number }, to: { readonly x: number; readonly y: number }) => ({ dx: to.x - from.x, dy: to.y - from.y });
		const classified = [...preview.html.matchAll(/<tr data-note="([0-9a-f-]+)" data-kind="(\w+)">/g)].map(([, noteId, kind]) => [noteId, kind] as const);

		stage.record('notes.json', { version: stage.version, notes, classified: Object.fromEntries(classified), preview: preview.answer.text, before, after, applied, undone });
		expect(new Map(classified)).toEqual(new Map([[notes.text, 'text'], [notes.single, 'background'], [notes.multi, 'background'], [notes.unclear, 'uncertain']]));

		for (const [which, members] of [['single', ['Fetch orders']], ['multi', ['Store order', 'Notify customer']]] as const) {
			const [old, now] = [label(before, which), label(after, which)];

			expect(shift(old, now)).not.toEqual({ dx: 0, dy: 0 });
			expect([now.width, now.height]).toEqual([old.width, old.height]);

			for (const name of members) {
				expect(shift(node(before, name), node(after, name))).toEqual(shift(old, now));
				expect(contains(now, node(after, name))).toBe(true);
				expect(preview.html).toContain(node(before, name).id);
			}
		}

		expect(contains(label(after, 'single'), node(after, 'Validate order'))).toBe(false);
		expect(gapBetween(label(after, 'text'), node(after, 'Validate order'))).toBeLessThanOrEqual(BESIDE);
		expect(overlapping([label(after, 'text'), ...after.nodes])).toEqual([]);
		expect(shift(label(before, 'text'), label(after, 'text'))).not.toEqual({ dx: 0, dy: 0 });
		expect(label(after, 'unclear')).toEqual(label(before, 'unclear'));
	});

	/** One -> Two -> Three on top of each other, and the arrow from One to Two has bends already. */
	const makeChain = async (name: string) => {
		const { http, build } = stage;
		const group = await makeGroup(name);
		const bends = [{ x: 700, y: 820 }, { x: 760, y: 900 }];

		await build([
			create(group.path, 'GenerateFlowFile', 'One', { position: { x: 200, y: 800 } }), create(group.path, 'UpdateAttribute', 'Two', { position: { x: 230, y: 830 } }),
			create(group.path, 'LogAttribute', 'Three', { auto_terminate: ['success'], position: { x: 260, y: 860 } }),
			link(group.path, 'One', 'Two', on('success')), link(group.path, 'Two', 'Three', on('success')),
		]);
		const { arrows, nodes } = await canvasOf(http, group.id);
		const first = arrows.find(({ from }) => from === byName(nodes, 'One').id)!;

		await build([{ name: 'move_components', arguments: { group: group.path, components: [{ component: first.id, bends }] } }]);
		expect((await canvasOf(http, group.id)).arrows.find(({ id }) => id === first.id)?.bends).toEqual(bends);

		return group;
	};

	it('lays out around a remote process group, which stays, and says so', async () => {
		const { http } = stage;
		const { id, path } = await makeChain('Remote');
		const remoteId = await addRemoteGroup(http, id, { x: 200, y: 160 });
		const remoteOf = (canvas: Canvas) => canvas.nodes.find(node => node.id === remoteId)!;

		for (const option of ['B', 'C', 'D']) {
			const preview = await stage.preview(path, false);
			const line = /^Cannot be moved and stay where they are: “.+”\.$/m.exec(preview.answer.text)?.[0] ?? 'no such line';
			const promised = new RegExp(`^${option} .*: (\\d+) overlaps`, 'm').exec(preview.answer.text)?.[1];

			expect(preview.html).toContain(line);
			expect(promised).toBe('0');
			const { before, after, applied } = await applyAndUndo(stage, id, preview.id, option);

			expect(applied).toContain(line);
			expect(remoteOf(after)).toEqual(remoteOf(before));
		}
	});

	it('keeps an arrow with 51 bends, says so, and undoes a run that ended and one that stopped', async () => {
		const { http } = stage;
		const { id, path } = await makeChain('Many bends');
		const start = await canvasOf(http, id);
		const one = byName(start.nodes, 'One').id;
		const arrow = start.arrows.find(({ from }) => from === one)!.id;
		const arrowOf = (canvas: Canvas) => canvas.arrows.find(candidate => candidate.id === arrow)!;
		const line = `Keep their bends, because an undo could not give back more than 50: connection “One” -> “Two” (${arrow}).`;

		await bendArrow(http, arrow, Array.from({ length: 51 }, (_, i) => ({ x: 700 + i, y: 700 + i * 10 })));

		for (const option of ['B', 'C', 'D']) {
			const preview = await stage.preview(path, false);
			const { before, after, applied } = await applyAndUndo(stage, id, preview.id, option);

			expect(preview.answer.text).toContain(line);
			expect(applied).toContain(line);
			expect(arrowOf(before).bends).toHaveLength(51);
			expect(arrowOf(after)).toEqual(arrowOf(before));
		}

		const before = await canvasOf(http, id);
		const proxy = await startBreakingProxy(resources, target);
		const login = { nifi: `${proxy.url}/nifi` };
		const preview = await stage.preview(path, false, login);

		// Components move before arrows, and this one is the last of them.
		proxy.refuse(byName(before.nodes, 'Three').id);
		expect(await stage.apply(preview.id, 'B', login)).toMatchObject({ isError: true, text: expect.stringContaining('Stopped early at “Three”') });
		expect(movedBetween(before, await canvasOf(http, id)).length).toBeGreaterThan(0);
		expect(await stage.apply(preview.id, 'original', login)).toMatchObject({ isError: false });
		expect(await canvasOf(http, id)).toEqual(before);
	});

	it('leaves alone in an undo what somebody has moved since, and takes back the rest', async () => {
		const { http } = stage;
		const { id, path } = await makeChain('By hand');
		const before = await canvasOf(http, id);
		const two = byName(before.nodes, 'Two').id;
		const preview = await stage.preview(path, false);

		expect(await stage.apply(preview.id, 'B')).toMatchObject({ isError: false });
		await dragProcessor(http, two, { x: 7777, y: 8888 });
		const undone = await stage.apply(preview.id, 'original');
		const after = await canvasOf(http, id);

		expect(undone).toMatchObject({ isError: true, text: expect.stringMatching(/^- “Two”: .*changed.*7777, 8888/m) });
		expect(movedBetween(before, after)).toEqual([two]);
		expect(byName(after.nodes, 'Two')).toMatchObject({ x: 7777, y: 8888 });
		await dragProcessor(http, two, { x: 9000, y: 40 });
		await stage.apply(preview.id, 'original');
		expect(byName((await canvasOf(http, id)).nodes, 'Two')).toMatchObject({ x: 9000, y: 40 });
	});

	it('lists and undoes what NiFi moved although 503 came back, also when the next change is refused', async () => {
		const { http } = stage;
		const { id, path } = await makeChain('Broken answers');
		const before = await canvasOf(http, id);
		const proxy = await startBreakingProxy(resources, target);
		const login = { nifi: `${proxy.url}/nifi` };
		const [two, arrow] = [byName(before.nodes, 'Two').id, before.arrows[0]!.id];
		const first = await stage.preview(path, false, login);

		for (const broken of [two, arrow]) proxy.breakAnswer(broken);

		const applied = await stage.apply(first.id, 'B', login);
		const moved = movedBetween(before, await canvasOf(http, id));

		expect(applied).toMatchObject({ isError: false });
		expect(proxy.broken()).toBe(2);
		expect(moved).toEqual(expect.arrayContaining([two, arrow]));
		expect(applied.text.match(/^- Moved /gm)).toHaveLength(moved.length);
		expect(await stage.apply(first.id, 'original', login)).toMatchObject({ isError: false });
		expect(await canvasOf(http, id)).toEqual(before);

		const second = await stage.preview(path, false, login);

		// Whichever comes first is moved with a broken answer, and the other one is refused.
		const [start, next] = [...before.nodes].filter(node => moved.includes(node.id)).sort((a, b) => a.y - b.y || a.x - b.x);

		proxy.breakAnswer(start!.id);
		proxy.refuse(next!.id);
		const stopped = await stage.apply(second.id, 'B', login);

		expect(stopped).toMatchObject({ isError: true, text: expect.stringContaining(`Stopped early at “${next!.name}”`) });
		expect(stopped.text).not.toContain('Nothing was moved');
		expect(movedBetween(before, await canvasOf(http, id))).toEqual([start!.id]);
		expect(await stage.apply(second.id, 'original', login)).toMatchObject({ isError: false });
		expect(await canvasOf(http, id)).toEqual(before);
	});

	it('refuses a move that arrives only after the undo, whether a second try had made it or none', async () => {
		const { http } = stage;
		const { id, path } = await makeChain('Late');
		const before = await canvasOf(http, id);
		const proxy = await startBreakingProxy(resources, target);
		const login = { nifi: `${proxy.url}/nifi` };
		const [two, arrow] = [byName(before.nodes, 'Two').id, before.arrows[0]!.id];

		for (const held of [two, arrow]) {
			// The first try of each is held up, and the second one makes the move.
			const first = await stage.preview(path, false, login);

			proxy.holdBack(held, 1);
			expect(await stage.apply(first.id, 'B', login)).toMatchObject({ isError: false });
			expect(movedBetween(before, await canvasOf(http, id))).toContain(held);
			expect(await stage.apply(first.id, 'original', login)).toMatchObject({ isError: false });
			expect(await proxy.deliverLate()).toEqual([400]);
			expect(await canvasOf(http, id)).toEqual(before);

			// None of the tries gets through, and the undo finds the old place.
			const second = await stage.preview(path, false, login);

			proxy.holdBack(held);
			expect(await stage.apply(second.id, 'B', login)).toMatchObject({ isError: true, text: expect.stringContaining('NiFi may have moved it all the same') });
			proxy.holdBack(held, 0);
			expect(await stage.apply(second.id, 'original', login)).toMatchObject({ isError: false, text: expect.stringMatching(/^For 1 component, .*refuses/m) });
			expect(await proxy.deliverLate()).toEqual([400, 400, 400, 400]);
			expect(await canvasOf(http, id)).toEqual(before);
		}
	});

	it('keeps an uncertain move in the undo while nothing can rule it out, and takes it back when it arrives', async () => {
		const { http } = stage;
		const { id, path } = await makeChain('Very late');
		const before = await canvasOf(http, id);
		const proxy = await startBreakingProxy(resources, target);
		const login = { nifi: `${proxy.url}/nifi` };
		const two = byName(before.nodes, 'Two').id;
		const preview = await stage.preview(path, false, login);

		// The writes of the undo are held up as well.
		proxy.holdBack(two);
		expect(await stage.apply(preview.id, 'B', login)).toMatchObject({ isError: true });
		expect(await stage.apply(preview.id, 'original', login)).toMatchObject({ isError: true, text: expect.stringMatching(/^- “Two”: it was in its old place, but NiFi may still/m) });
		const [arrived, ...others] = await proxy.deliverLate();

		expect(arrived).toBe(200);
		expect(new Set(others)).toEqual(new Set([400]));
		expect(movedBetween(before, await canvasOf(http, id))).toEqual([two]);
		expect(await stage.apply(preview.id, 'original', login)).toMatchObject({ isError: false });
		expect(await canvasOf(http, id)).toEqual(before);
	});

	it('applies only one of two previews of a group at the same time', async () => {
		const { http } = stage;
		const { id, path } = await makeChain('Competing');
		const before = await canvasOf(http, id);
		const [first, second] = [await stage.preview(path, false), await stage.preview(path, false)];
		const [down, right] = await Promise.all([stage.apply(first.id, 'B'), stage.apply(second.id, 'C')]);
		const [won, lost] = down.isError ? [second, down] : [first, right];

		expect([down.isError, right.isError].sort()).toEqual([false, true]);
		expect(lost.text).toContain('The canvas changed since the preview');
		expect(await stage.apply(won.id, 'original')).toMatchObject({ isError: false });
		expect(await canvasOf(http, id)).toEqual(before);
	});

	it('refuses an outdated preview, another login, and ids and options it did not give out', async () => {
		const { build } = stage;
		const { path } = await makeGroup('Refusals');

		await build([create(path, 'UpdateAttribute', 'One', { position: { x: 300, y: 40 } }), create(path, 'LogAttribute', 'Two', { position: { x: 320, y: 60 } })]);
		const preview = await stage.preview(path, false);
		const other = target === TARGETS.v1 ? TARGETS.v2 : TARGETS.v1;

		expect(await stage.apply(preview.id, 'Z')).toMatchObject({ isError: true, text: expect.stringContaining('not available') });
		expect(await stage.apply('00000000-0000-4000-8000-000000000000', 'B')).toMatchObject({ isError: true });
		expect(await stage.apply(preview.id, 'B', { nifi: `${other.url}/nifi` })).toMatchObject({ isError: true });
		expect(await stage.apply(preview.id, 'original')).toMatchObject({ isError: true });
		await build([{ name: 'move_components', arguments: { group: path, components: [{ component: 'Two', x: 900, y: 60 }] } }]);
		expect(await stage.apply(preview.id, 'B')).toMatchObject({ isError: true, text: expect.stringContaining('The canvas changed since the preview') });
	});

	it('warns in a version-controlled group and in the groups inside it, and not around it', async () => {
		const own = await openOwnGroup(target);

		resources.defer(() => removeOwnGroup(own));
		const { http, id, name, seeded: { registryClientId: registryId, bucketId, flowId } } = own;
		const makeIn = async (parent: string, component: object): Promise<string> =>
			(await http.post(`/process-groups/${parent}/process-groups`, { revision: { version: 0 }, component: { position: { x: 0, y: 900 }, ...component } })).data.id as string;
		const versioned = await makeIn(id, { versionControlInformation: { registryId, bucketId, flowId, version: 1 } });
		const inside = await makeIn(versioned, { name: 'Inside' });

		await makeIn(inside, { name: 'Any' });

		for (const group of [versioned, inside]) expect((await stage.preview(group, false)).answer.text).toMatch(/^Warning: “.+” is inside a version-controlled group\. Moving components here counts as local changes\./);

		expect((await stage.preview(name, false)).answer.text).not.toContain('Warning');
	});

	it('previews the top level without touching it', async () => {
		const before = await canvasOf(stage.http, 'root');

		expect((await stage.preview('root', false)).answer.text).toContain('Nothing has moved.');
		expect(movedBetween(before, await canvasOf(stage.http, 'root'))).toEqual([]);
	});
});
