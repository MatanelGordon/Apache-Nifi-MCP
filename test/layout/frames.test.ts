import { describe, expect, it } from 'vitest';
import { layoutAroundFrames, type LayoutAlgorithm } from '../../src/layout/frames.js';
import { overlaps, routeLayered } from '../../src/layout/geometry.js';
import { layeredLayout } from '../../src/layout/layered.js';
import type { Edge, Node, Note } from '../../src/layout/model.js';
import { applyNotePositions, type NoteClassification } from '../../src/layout/notes.js';

const DOWN: LayoutAlgorithm = { place: (nodes, edges) => layeredLayout(nodes, edges, 'TB'), route: (from, to) => routeLayered(from, to, false) };
const node = (key: string, x: number, y: number, more: Partial<Node> = {}): Node => ({ key, id: `id-${key}`, kind: 'PROCESSOR', name: key, x, y, width: 352, height: 128, version: 1, canWrite: true, ...more });
const note = (key: string, x: number, y: number, width: number, height: number, more: Partial<Note> = {}): Note => ({ key, id: `id-${key}`, text: key, x, y, width, height, version: 1, canWrite: true, ...more });
const edge = (from: string, to: string, more: Partial<Edge> = {}): Edge => ({ key: `${from}-${to}`, id: `id-${from}-${to}`, from: `id-${from}`, to: `id-${to}`, bends: [], labelIndex: 0, version: 1, canWrite: true, ...more });
const frame = (key: string, ...nodes: readonly string[]): NoteClassification => ({ key, kind: 'background', relatedNodeIds: nodes.map(name => `id-${name}`), reason: '' });
const text = (key: string, related: string, placement?: NoteClassification['placement']): NoteClassification => ({ key, kind: 'text', relatedNodeIds: [`id-${related}`], reason: '', ...placement && { placement } });
const shift = (from: { readonly x: number; readonly y: number }, to: { readonly x: number; readonly y: number } | undefined) => to && [to.x - from.x, to.y - from.y];

/** a -> b -> c -> d, where c and d lie on the frame. */
const NODES = [node('a', 1000, 1400), node('b', 2200, 300), node('c', 103, 900), node('d', 103, 1150)];
const EDGES = [edge('a', 'b'), edge('b', 'c'), edge('c', 'd', { bends: [{ x: 300, y: 1050 }] })];
const WIDE = note('wide', 50, 830, 452, 498);

describe('background notes', () => {
	it('move with all their components by the same distance, along with the bends between them', () => {
		const layout = layoutAroundFrames(DOWN, NODES, EDGES, [WIDE], [frame('wide', 'c', 'd')]);
		const moved = shift(WIDE, layout.notes.get('wide'));

		expect(moved).not.toEqual([0, 0]);
		expect([shift(NODES[2]!, layout.nodes.get('c')), shift(NODES[3]!, layout.nodes.get('d')), shift({ x: 300, y: 1050 }, layout.edges.get('c-d')?.[0])]).toEqual([moved, moved, moved]);
	});

	it('leave no other component under them', () => {
		const layout = layoutAroundFrames(DOWN, NODES, EDGES, [WIDE], [frame('wide', 'c', 'd')]);
		const box = { ...WIDE, ...layout.notes.get('wide') };

		for (const key of ['a', 'b']) expect(overlaps(box, { ...layout.nodes.get(key)!, width: 352, height: 128 })).toBe(false);
	});

	it('that share a component move as one block', () => {
		const inner = note('inner', 80, 870, 400, 190);
		const layout = layoutAroundFrames(DOWN, NODES, EDGES, [inner, WIDE], [frame('inner', 'c'), frame('wide', 'c', 'd')]);

		expect(shift(inner, layout.notes.get('inner'))).toEqual(shift(WIDE, layout.notes.get('wide')));
	});

	it('take along a text that lies on them', () => {
		const remark = note('remark', 110, 1040, 200, 80);
		const layout = layoutAroundFrames(DOWN, NODES, EDGES, [WIDE, remark], [frame('wide', 'c', 'd'), text('remark', 'c')]);

		expect(shift(remark, layout.notes.get('remark'))).toEqual(shift(WIDE, layout.notes.get('wide')));
	});

	it.each([
		['the note may not be changed', [{ ...WIDE, canWrite: false }], NODES],
		['a component may not be changed', [WIDE], [...NODES.slice(0, 3), { ...NODES[3]!, canWrite: false }]],
	])('are no block that moves when %s (see fixed.test.ts for what stays then)', (_, notes, nodes) => {
		const classified = [frame('wide', 'c', 'd')];
		const layout = applyNotePositions(notes, classified, layoutAroundFrames(DOWN, nodes, EDGES, notes, classified), nodes);

		expect(layout.notes.get('wide')).toEqual({ x: WIDE.x, y: WIDE.y });
		expect(layout.nodes).toEqual(DOWN.place(nodes, EDGES).nodes);
	});
});

describe('text notes', () => {
	const classified = [text('remark', 'a', 'right')];
	const remark = note('remark', 0, 0, 200, 80);
	const beside = (nodes: readonly Node[], others: readonly Note[] = []) => {
		const layout = { nodes: new Map(nodes.map(({ key, x, y }) => [key, { x, y }])), edges: new Map(), notes: new Map() };

		return { ...remark, ...applyNotePositions([...others, remark], classified, layout, nodes).notes.get('remark')! };
	};

	it('go to the side the model suggests', () => {
		expect(beside([node('a', 0, 400)])).toMatchObject({ x: 400, y: 400 });
	});

	it('go to another side when a component or an unclear note is in the way', () => {
		const neighbour = node('b', 420, 400);
		const unclear = note('todo', 0, 300, 100, 60);
		const spot = beside([node('a', 0, 400), neighbour], [unclear]);

		expect(overlaps(spot, neighbour)).toBe(false);
		expect(overlaps(spot, unclear)).toBe(false);
	});
});

describe('an arrow against the flow', () => {
	const upper = { x: 0, y: 0, width: 352, height: 128 };
	const lower = { ...upper, y: 288 };
	const right = { ...upper, x: 552 };

	it('goes around the side, away from the one that leads forward', () => {
		expect(routeLayered(upper, lower, false).every(({ x }) => x === 176)).toBe(true);
		expect(routeLayered(lower, upper, false).every(({ x }) => x > 352)).toBe(true);
		expect(routeLayered(right, upper, true).every(({ y }) => y > 128)).toBe(true);
	});
});
