/** The pictures on the preview page show all that is drawn. An SVG in a page hides what lies outside it. */
import { describe, expect, it } from 'vitest';
import type { Edge, LayoutOption, Level, Node, Note } from '../../src/layout/model.js';
import { computePreview } from '../../src/layout/options.js';
import { buildPreviewHtml } from '../../src/layout/preview-html.js';
import { picturesIn, problemsOf, type Picture } from '../support/pictures.js';

const METRICS = { overlaps: 0, crossings: 0, boxViolations: 0, moved: 0, medianMove: 0, canvasWidth: 0, canvasHeight: 0 };
const node = (key: string, x: number, y: number): Node => ({ key, id: `id-${key}`, kind: 'PROCESSOR', name: key, x, y, width: 352, height: 128, version: 1, canWrite: true });
const edge = (from: string, to: string, bends: Edge['bends'] = []): Edge => ({ key: `${from}-${to}`, id: `id-${from}-${to}`, from: `id-${from}`, to: `id-${to}`, bends, labelIndex: 0, version: 1, canWrite: true });
const level = (nodes: readonly Node[], edges: readonly Edge[] = [], notes: readonly Note[] = []): Level => ({ groupId: 'g', name: 'G', path: 'G', fingerprint: 'f', isVersioned: false, nodes, edges, notes });
const option = (layout: Partial<LayoutOption['layout']>): LayoutOption => ({ letter: 'B', name: 'Flow down', metrics: METRICS, layout: { nodes: new Map(), edges: new Map(), notes: new Map(), ...layout } });

const pictures = (shown: Level, options: readonly LayoutOption[]): readonly Picture[] => picturesIn(buildPreviewHtml(shown, METRICS, options, [], '', 'id', Date.now()));

describe('the picture of an option', () => {
	it('shows arrows that lead back, and the loop of a component, in every option', async () => {
		const shown = level([node('a', 0, 0), node('b', 40, 30), node('c', 80, 60)], [edge('a', 'b'), edge('b', 'c'), edge('c', 'a'), edge('b', 'b')]);
		const { options } = await computePreview(shown, null, new AbortController().signal);

		expect(options.map(({ letter }) => letter)).toEqual(['B', 'C', 'D']);
		const all = pictures(shown, options);

		expect(all).toHaveLength(3);
		expect(problemsOf(all)).toEqual([]);
	});

	it.each([
		['left and above', -3000, -2000],
		['right and below', 3000, 2000],
	])('shows the old place of a component that came from the %s', (_, x, y) => {
		expect(problemsOf(pictures(level([node('a', x, y)]), [option({ nodes: new Map([['a', { x: 0, y: 0 }]]) })]))).toEqual([]);
	});

	it('shows the bends an arrow keeps, on every side', () => {
		const bends = [{ x: -900, y: 64 }, { x: 176, y: -900 }, { x: 1500, y: 64 }, { x: 176, y: 1500 }];

		expect(problemsOf(pictures(level([node('a', 0, 0), node('b', 0, 300)], [edge('a', 'b', bends)]), [option({})]))).toEqual([]);
	});

	it('shows a note that lies beside the components, where the option puts it', () => {
		const note: Note = { key: 'n', id: 'id-n', text: 'N', x: 0, y: 0, width: 200, height: 80, version: 1, canWrite: true };

		for (const place of [{ x: -2000, y: -1000 }, { x: 2000, y: 1000 }]) {
			expect(problemsOf(pictures(level([node('a', 0, 0)], [], [note]), [option({ notes: new Map([['n', place]]) })]))).toEqual([]);
		}
	});

	it('leaves no room for an arrow that is not drawn, because its other end is not on this level', () => {
		const nodes = [node('a', 0, 0), node('b', 0, 300)];
		const [without] = pictures(level(nodes), [option({})]);
		const [withStray] = pictures(level(nodes, [edge('a', 'elsewhere', [{ x: 9000, y: 9000 }])]), [option({})]);

		expect(withStray).toEqual(without);
	});

	it('still fits the page, and cuts off nothing, when the canvas is very large', () => {
		const shown = level([node('a', 0, 0), node('b', 90_000, 70_000)], [edge('b', 'a', [{ x: 120_000, y: 70_064 }, { x: 120_000, y: 64 }])]);

		expect(problemsOf(pictures(shown, [option({})]))).toEqual([]);
	});
});
