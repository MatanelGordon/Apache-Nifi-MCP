/** Layouts of a canvas on which not everything can be moved: the preview has to show what an apply really leaves behind. */
import { describe, expect, it } from 'vitest';
import type { Llm } from '../../src/agent/llm.js';
import { plannedUndo } from '../../src/layout/apply.js';
import { overlaps } from '../../src/layout/geometry.js';
import { measureLayout } from '../../src/layout/metrics.js';
import type { Edge, Layout, Level, Node, Note } from '../../src/layout/model.js';
import { computePreview, formatPreviewSummary } from '../../src/layout/options.js';
import { buildPreviewHtml } from '../../src/layout/preview-html.js';

const SIGNAL = new AbortController().signal;
const node = (key: string, x: number, y: number, more: Partial<Node> = {}): Node => ({ key, id: `id-${key}`, kind: 'PROCESSOR', name: `Name of ${key}`, x, y, width: 352, height: 128, version: 1, canWrite: true, ...more });
const remote = (key: string, x: number, y: number): Node => node(key, x, y, { kind: 'REMOTE_GROUP', width: 384, height: 176 });
const note = (key: string, x: number, y: number, width: number, height: number, more: Partial<Note> = {}): Note => ({ key, id: `id-${key}`, text: key, x, y, width, height, version: 1, canWrite: true, ...more });
const edge = (from: string, to: string, more: Partial<Edge> = {}): Edge => ({ key: `${from}-${to}`, id: `id-${from}-${to}`, from: `id-${from}`, to: `id-${to}`, bends: [], labelIndex: 0, version: 1, canWrite: true, ...more });
/** That many bends, each in a place of its own. */
const bendsOf = (amount: number) => Array.from({ length: amount }, (_, i) => ({ x: 600 + i, y: i * 10 }));
const levelOf = (nodes: readonly Node[], edges: readonly Edge[] = [], notes: readonly Note[] = []): Level => ({ groupId: 'g', name: 'Group', path: 'Group', fingerprint: 'f', isVersioned: false, nodes, edges, notes });

/** Gives every note the next of these answers. */
const modelSaying = (...answers: readonly object[]): Llm => {
	let left = answers;

	return { json: async () => {
		const [next = {}, ...rest] = left;

		left = rest;

		return { text: JSON.stringify(next), isCut: false };
	} } as unknown as Llm;
};

/** Where everything is after an apply, from the moves it would make. */
function afterApply(level: Level, layout: Layout): Layout {
	const { nodes, connections, notes } = plannedUndo(level, layout);

	return {
		nodes: new Map(level.nodes.map(({ key, id, x, y }) => [key, nodes.find(({ nodeId }) => nodeId === id)?.applied ?? { x, y }])),
		edges: new Map(level.edges.map(({ key, id, bends }) => [key, connections.find(({ connectionId }) => connectionId === id)?.applied ?? bends])),
		notes: new Map(level.notes.map(({ key, id, x, y }) => [key, notes.find(({ noteId }) => noteId === id)?.applied ?? { x, y }])),
	};
}

async function checkOptions(level: Level, llm: Llm | null = null) {
	const result = await computePreview(level, llm, SIGNAL);

	expect(result.options.length).toBeGreaterThan(0);

	for (const { layout, metrics } of result.options) {
		const real = afterApply(level, layout);

		for (const { key } of level.nodes) expect([key, layout.nodes.get(key)]).toEqual([key, real.nodes.get(key)]);

		for (const { key } of level.edges) expect([key, layout.edges.get(key)]).toEqual([key, real.edges.get(key)]);

		for (const { key } of level.notes) expect([key, layout.notes.get(key)]).toEqual([key, real.notes.get(key)]);

		expect(metrics).toEqual(measureLayout(level.nodes, level.edges, real));
	}

	return result;
}

describe('a layout around components that cannot move', () => {
	it.each([
		['a remote process group', remote('r', 200, 160)],
		['a component without write permission', node('r', 200, 160, { canWrite: false })],
	])('puts nothing onto %s', async (_, fixed) => {
		const { options, currentMetrics } = await checkOptions(levelOf([node('a', 200, 800), fixed], [edge('a', 'r')]));

		expect(currentMetrics.overlaps).toBe(0);

		for (const { layout, metrics } of options) {
			expect(layout.nodes.get('r')).toEqual({ x: 200, y: 160 });
			expect(metrics.overlaps).toBe(0);
		}
	});

	it('keeps the order of the flow around a single one', async () => {
		const level = levelOf([node('a', 900, 900), remote('r', 200, 163), node('b', 900, 0)], [edge('a', 'r'), edge('r', 'b')]);
		const { options } = await checkOptions(level);
		const down = options.find(({ letter }) => letter === 'B')!.layout.nodes;

		expect(down.get('a')!.y + 128).toBeLessThan(163);
		expect(down.get('b')!.y).toBeGreaterThan(163 + 176);
	});

	it('finds room beside several, wherever they are', async () => {
		const fixed = [remote('r1', 0, 0), remote('r2', 150, 400), remote('r3', 700, 250), node('r4', 260, 700, { canWrite: false })];
		const free = ['a', 'b', 'c', 'd', 'e'].map((key, i) => node(key, i * 90, 1500 + i * 40));
		const level = levelOf([...fixed, ...free], [edge('a', 'r1'), edge('r1', 'b'), edge('b', 'r2'), edge('r3', 'c'), edge('c', 'd'), edge('d', 'r4'), edge('a', 'e')]);
		const { options } = await checkOptions(level);

		for (const { layout } of options) {
			for (const a of free) {
				for (const b of fixed) expect([a.key, b.key, overlaps({ ...a, ...layout.nodes.get(a.key) }, b)]).toEqual([a.key, b.key, false]);
			}
		}
	});

	it('shows what an apply leaves behind on any canvas, with nothing on what stays', async () => {
		// The same numbers on every run.
		let seed = 7;
		const random = (below: number): number => {
			seed = (seed * 48_271) % 2_147_483_647;

			return seed % below;
		};
		const clashes: string[] = [];

		for (let round = 0; round < 150; round++) {
			const nodes = Array.from({ length: 2 + random(9) }, (_, i) => {
				const [x, y] = [random(3000) - 1500, random(3000) - 1500];

				return random(4) === 0 ? remote(`n${i}`, x, y) : node(`n${i}`, x, y, { canWrite: random(5) > 0 });
			});
			const edges = Array.from({ length: random(12) }, (_, i) => edge(`n${random(nodes.length)}`, `n${random(nodes.length)}`, { key: `e${i}`, id: `id-e${i}`, canWrite: random(6) > 0, bends: random(2) ? [{ x: random(99), y: random(99) }] : [] }));
			const area = note('area', random(1000) - 1000, random(1000) - 1000, 300 + random(1500), 300 + random(1500), { canWrite: random(5) > 0 });
			const level = levelOf(nodes, edges, [area]);
			const { options, staying } = await checkOptions(level, modelSaying({ kind: 'background' }));
			const stays = new Set([...staying.cannotMove, ...staying.onFixedBackground]);

			for (const { letter, layout } of options) {
				const moved = nodes.filter(one => !stays.has(one)).map(one => ({ ...one, ...layout.nodes.get(one.key) }));

				clashes.push(...moved.flatMap(a => [...stays].filter(b => overlaps(a, b)).map(b => `round ${round}, ${letter}: ${a.key} on ${b.key}`)));
			}
		}

		expect(clashes).toEqual([]);
	});

	it('leaves connections and labels without write permission as they are, in the picture too', async () => {
		const bends = [{ x: 5, y: 6 }, { x: 7, y: 9 }];
		const level = levelOf([node('a', 0, 0), node('b', 10, 10)], [edge('a', 'b', { bends, canWrite: false })], [note('l', 3, 4, 200, 80, { canWrite: false })]);
		const { options } = await checkOptions(level, modelSaying({ kind: 'text', relatedNodeIds: ['a'], placement: 'right' }));

		for (const { layout } of options) {
			expect(layout.edges.get('a-b')).toEqual(bends);
			expect(layout.notes.get('l')).toEqual({ x: 3, y: 4 });
		}
	});

	it('routes a connection with 50 bends, and leaves one with 51 as it is, because no undo could give those back', async () => {
		const level = levelOf([node('a', 0, 0), node('b', 10, 10), node('c', 20, 20)], [edge('a', 'b', { bends: bendsOf(50) }), edge('b', 'c', { bends: bendsOf(51) })]);
		const { options } = await checkOptions(level);

		for (const { layout } of options) {
			expect(layout.edges.get('a-b')!.length).toBeLessThan(50);
			expect(layout.edges.get('b-c')).toEqual(bendsOf(51));
			expect(plannedUndo(level, layout).connections.map(({ connectionId }) => connectionId)).toEqual(['id-a-b']);
		}
	});

	it('leaves a connection with 51 bends as it is on a background that moves, where one with 50 moves along', async () => {
		const level = levelOf(
			[node('a', 1040, 1060), node('b', 1040, 1300), node('c', 5000, 0)],
			[edge('a', 'b', { bends: bendsOf(51) }), edge('b', 'a', { bends: bendsOf(50) }), edge('c', 'a')],
			[note('area', 1000, 1000, 900, 700)],
		);
		const { options } = await checkOptions(level, modelSaying({ kind: 'background', relatedNodeIds: ['a', 'b'] }));

		for (const { layout } of options) {
			expect(layout.notes.get('area')).not.toEqual({ x: 1000, y: 1000 });
			expect(layout.edges.get('a-b')).toEqual(bendsOf(51));
			expect(layout.edges.get('b-a')).toHaveLength(50);
			expect(layout.edges.get('b-a')).not.toEqual(bendsOf(50));
		}
	});

	it.each([
		['a component on it', note('area', 0, 0, 900, 700), remote('r', 450, 400)],
		['the label itself', note('area', 0, 0, 900, 700, { canWrite: false }), node('r', 450, 400)],
	])('keeps a background and everything on it together when %s cannot move', async (_, area, other) => {
		const on = [node('a', 40, 60), node('b', 40, 300), other];
		const level = levelOf([...on, node('c', 300, 500 + 2000), node('d', 310, 2510)], [edge('a', 'b'), edge('b', 'r'), edge('r', 'c'), edge('c', 'd')], [area]);
		const { options } = await checkOptions(level, modelSaying({ kind: 'background', relatedNodeIds: on.map(({ key }) => key) }));

		for (const { layout } of options) {
			expect(layout.notes.get('area')).toEqual({ x: 0, y: 0 });

			for (const { key, x, y } of on) expect([key, layout.nodes.get(key)]).toEqual([key, { x, y }]);

			for (const key of ['c', 'd']) expect([key, overlaps({ ...layout.nodes.get(key)!, width: 352, height: 128 }, area)]).toEqual([key, false]);
		}
	});
});

describe('a label without write permission on a background that moves', () => {
	it('stays, in the picture too', async () => {
		const area = note('area', 0, 0, 900, 700);
		const text = note('text', 500, 20, 200, 80, { canWrite: false });
		const level = levelOf([node('a', 40, 60), node('b', 40, 300), node('c', 2000, 0)], [edge('c', 'a'), edge('a', 'b')], [area, text]);

		const { options } = await checkOptions(level, modelSaying({ kind: 'background', relatedNodeIds: ['a', 'b'] }, { kind: 'text', relatedNodeIds: ['a'] }));

		for (const { layout } of options) expect(layout.notes.get('text')).toEqual({ x: 500, y: 20 });
	});
});

describe('the preview of a canvas with components that cannot move', () => {
	const level = levelOf([node('a', 200, 800), remote('r', 200, 160), node('f', 900, 0, { kind: 'FUNNEL', name: '', canWrite: false, width: 48, height: 48 })], [edge('a', 'r')]);

	it('names them in the answer and on the page', async () => {
		const result = await computePreview(level, null, SIGNAL);
		const line = 'Cannot be moved and stay where they are: “Name of r”, “id-f”.';

		expect(formatPreviewSummary(result, 'id', null, 15).split('\n')).toContain(line);
		expect(buildPreviewHtml(level, result.currentMetrics, result.options, [], '', 'id', 0, result.staying)).toContain(line);
	});

	/** In the answer, and on the page without its escapes. */
	const said = (result: Awaited<ReturnType<typeof computePreview>>): readonly string[] => [
		formatPreviewSummary(result, 'id', null, 15),
		buildPreviewHtml(result.level, result.currentMetrics, result.options, result.noteClassifications, '', 'id', 0, result.staying).replaceAll('&gt;', '>'),
	];

	it('says nothing of the kind when everything can move', async () => {
		const result = await computePreview(levelOf([node('a', 0, 0), node('b', 10, 10)], [edge('a', 'b')], [note('l', 900, 900, 200, 80)]), null, SIGNAL);

		for (const text of said(result)) expect(text).not.toMatch(/Cannot be (?:moved|changed)|Stay too/);
	});

	it('names connections by their ends and labels by their text, when only those cannot be changed', async () => {
		const bends = [{ x: 3000, y: 3000 }];
		const canvas = levelOf(
			[node('a', 0, 0), node('b', 10, 10), node('f', 20, 20, { kind: 'FUNNEL', name: '' })],
			[edge('a', 'b', { bends, canWrite: false }), edge('a', 'f', { canWrite: false }), edge('b', 'f')],
			[note('Orders\nfrom the shop', 50, 60, 200, 80, { canWrite: false }), note('', 90, 90, 200, 80, { canWrite: false }), note('free', 900, 900, 200, 80)],
		);
		const result = await computePreview(canvas, null, SIGNAL);

		for (const text of said(result)) {
			expect(text).toContain('Cannot be changed and keep their bends: connection “Name of a” -> “Name of b” (id-a-b), connection “Name of a” -> “id-f” (id-a-f).');
			expect(text).toContain('Labels that cannot be moved and stay where they are: “Orders from the shop”, “id-”.');
			expect(text).not.toContain('id-b-f');
			expect(text).not.toContain('Cannot be moved and stay where they are: “');
		}
	});

	it('names connections with too many bends for an undo, and once only when they cannot be changed anyway', async () => {
		const canvas = levelOf([node('a', 0, 0), node('b', 10, 10), node('c', 20, 20)], [
			edge('a', 'b', { bends: bendsOf(51) }), edge('b', 'c', { bends: bendsOf(50) }), edge('a', 'c', { bends: bendsOf(51), canWrite: false }),
		]);

		for (const text of said(await computePreview(canvas, null, SIGNAL))) {
			expect(text).toContain('Keep their bends, because an undo could not give back more than 50: connection “Name of a” -> “Name of b” (id-a-b).');
			expect(text).toContain('Cannot be changed and keep their bends: connection “Name of a” -> “Name of c” (id-a-c).');
			expect(text).not.toContain('id-b-c');
		}
	});

	it('names at most ten of each, and says how many more there are', async () => {
		const keys = Array.from({ length: 12 }, (_, i) => `n${i}`);
		const canvas = levelOf(
			[node('a', 0, 0), node('b', 10, 10)],
			keys.map(key => edge('a', 'b', { key, id: key, canWrite: false })),
			keys.map(key => note(key, 50, 60, 200, 80, { canWrite: false })),
		);

		for (const text of said(await computePreview(canvas, null, SIGNAL))) expect(text.match(/ and 2 more\./g)).toHaveLength(2);
	});

	it('names the labels that stay only because of a background that cannot move', async () => {
		const area = note('area', 0, 0, 900, 700);
		const canvas = levelOf([node('a', 40, 60), remote('r', 450, 400), node('c', 300, 2500)], [edge('a', 'c')], [area, note('text', 500, 20, 200, 80)]);
		const result = await computePreview(canvas, modelSaying({ kind: 'background' }, { kind: 'text', relatedNodeIds: ['a'], placement: 'right' }), SIGNAL);

		for (const text of said(result)) expect(text).toContain('Labels that stay too, because their background holds something that cannot be moved: “area”, “text”.');
	});
});
