/**
 * Selects which layout options to present, runs them, measures their quality,
 * and formats the preview summary for the AI client.
 */
import type { Point } from 'nifi-analyzer';
import type { Llm } from '../agent/llm.js';
import { quoteName, singleLine } from '../changes/resolve.js';
import { MAX_BENDS } from '../nifi/positions.js';
import { layoutAroundFixed, stayingParts, type Staying, type StayingConnection } from './fixed.js';
import type { LayoutAlgorithm } from './frames.js';
import { orthogonalBends, routeLayered } from './geometry.js';
import { gridLayout } from './grid.js';
import { layeredLayout } from './layered.js';
import { measureLayout } from './metrics.js';
import { nameOfNote, type Layout, type LayoutMetrics, type LayoutOption, type Level, type Node, type Note } from './model.js';
import { applyNotePositions, classifyNotes, type NoteClassification } from './notes.js';

export interface LayoutPreviewResult {
	readonly level: Level;
	readonly currentMetrics: LayoutMetrics;
	readonly options: readonly LayoutOption[];
	readonly noteClassifications: readonly NoteClassification[];
	readonly recommendedLetter: string;
	/** What no option moves. */
	readonly staying: Staying;
}

export async function computePreview(
	level: Level,
	llm: Llm | null,
	signal: AbortSignal,
): Promise<LayoutPreviewResult> {
	const { nodes, edges, notes } = level;

	const currentMetrics = measureLayout(nodes, edges);

	// Classify notes with LLM if available
	const noteClassifications: readonly NoteClassification[] = llm && notes.length > 0 ? await classifyNotes(notes, nodes, llm, signal) : [];

	const algorithms: readonly (readonly [string, LayoutAlgorithm])[] = [
		['B', { place: (n, e) => layeredLayout(n, e, 'TB'), route: (from, to) => routeLayered(from, to, false) }],
		['C', { place: (n, e) => layeredLayout(n, e, 'LR'), route: (from, to) => routeLayered(from, to, true) }],
		['D', { place: gridLayout, route: (from, to) => orthogonalBends(from, to, false) }],
	];
	const layouts: ReadonlyMap<string, Layout> = new Map(algorithms.map(([letter, algorithm]) => {
		const layout = layoutAroundFixed(algorithm, nodes, edges, notes, noteClassifications);

		return [letter, applyNotePositions(notes, noteClassifications, layout, nodes, edges)];
	}));

	const options: LayoutOption[] = [];

	for (const [letter, layout] of layouts) {
		if (letter !== 'B' && letter !== 'C' && letter !== 'D') continue;

		const metrics = measureLayout(nodes, edges, layout);

		// Skip an option that is identical to another one already offered
		const duplicate = options.find(o => isSameLayout(o.layout, layout, nodes));

		if (!duplicate) {
			options.push({ letter, name: letterName(letter), layout, metrics });
		}
	}

	const recommendedLetter = recommend(options, currentMetrics);

	return { level, currentMetrics, options, noteClassifications, recommendedLetter, staying: stayingParts(nodes, edges, notes, noteClassifications) };
}

function letterName(letter: string): string {
	if (letter === 'B') return 'Flow down';

	if (letter === 'C') return 'Flow right';

	if (letter === 'D') return 'Grid';

	return letter;
}

/** Same layout = all node positions match within 1 pixel. */
function isSameLayout(a: Layout, b: Layout, nodes: readonly { readonly key: string }[]): boolean {
	for (const node of nodes) {
		const pa = a.nodes.get(node.key);
		const pb = b.nodes.get(node.key);

		if (!pa || !pb) continue;

		if (Math.abs(pa.x - pb.x) > 1 || Math.abs(pa.y - pb.y) > 1) return false;
	}

	return true;
}

/** Recommendation rule: prefer fewer crossings, then fewer overlaps, then fewer box violations. */
function recommend(options: readonly LayoutOption[], current: LayoutMetrics): string {
	if (options.length === 0) return '';

	// Prefer an option that eliminates all overlaps and box violations
	const perfect = options.filter(o => o.metrics.overlaps === 0 && o.metrics.boxViolations === 0);
	const pool = perfect.length > 0 ? perfect : options;

	// Among candidates, pick the one with fewest crossings, then fewest moved nodes
	const best = pool.reduce((a, b) => {
		if (a.metrics.crossings !== b.metrics.crossings) return a.metrics.crossings < b.metrics.crossings ? a : b;

		if (a.metrics.moved !== b.metrics.moved) return a.metrics.moved < b.metrics.moved ? a : b;

		return a;
	});

	// Only recommend if it is actually better than the current layout
	const improvesOn = best.metrics.overlaps < current.overlaps || best.metrics.crossings < current.crossings || best.metrics.boxViolations < current.boxViolations;

	return improvesOn ? best.letter : '';
}

/** Format the preview summary for the AI client. Without a page, it says so instead of naming one nobody can open. */
export function formatPreviewSummary(
	result: LayoutPreviewResult,
	previewId: string,
	previewUrl: string | null,
	ttlMinutes: number,
): string {
	const { level, currentMetrics, options, recommendedLetter } = result;
	const nodeCount = level.nodes.length;
	const edgeCount = level.edges.length;

	const lines: string[] = [
		`${quoteName(level.name)}: ${nodeCount} components, ${edgeCount} connections.`,
		formatMetricsLine('Now', currentMetrics, false),
	];

	for (const option of options) {
		const isRecommended = option.letter === recommendedLetter;

		lines.push(formatMetricsLine(`${option.letter} ${option.name}`, option.metrics, isRecommended));
	}

	lines.push(
		...stayingLines(result.staying),
		...noteLines(result, previewUrl !== null),
		previewUrl === null
			? `No preview page: only the HTTP server of NiFi MCP has one. The preview_id is valid ${ttlMinutes} min.`
			: `Preview page: ${previewUrl} (valid ${ttlMinutes} min)`,
		`preview_id: ${previewId}`, 'Ask the user to choose an option letter. Nothing has moved.',
	);

	return lines.join('\n');
}

const MAX_NAMED = 10;

/** What a person may miss among the moves, by name. */
export function stayingLines({ cannotMove, onFixedBackground, connections, tooManyBends, labels, heldLabels }: Staying): readonly string[] {
	const line = <T>(what: string, items: readonly T[], show: (item: T) => string): readonly string[] => items.length === 0 ? [] : [
		`${what}: ${items.slice(0, MAX_NAMED).map(show).join(', ')}${items.length > MAX_NAMED ? ` and ${items.length - MAX_NAMED} more` : ''}.`,
	];
	const component = ({ name, id }: Node): string => quoteName(name || id);
	// Two components can have more than one connection, so the id tells which.
	const connection = ({ id, from, to }: StayingConnection): string => `connection ${quoteName(from)} -> ${quoteName(to)} (${singleLine(id)})`;
	const label = (note: Note): string => quoteName(nameOfNote(note));

	return [
		...line('Cannot be moved and stay where they are', cannotMove, component),
		...line('Stay too, because the background they are on cannot be moved', onFixedBackground, component),
		...line('Cannot be changed and keep their bends', connections, connection),
		...line(`Keep their bends, because an undo could not give back more than ${MAX_BENDS}`, tooManyBends, connection),
		...line('Labels that cannot be moved and stay where they are', labels, label),
		...line('Labels that stay too, because their background holds something that cannot be moved', heldLabels, label),
	];
}

/** Counts only: what the notes say is on the page, for the person who chooses. */
function noteLines({ noteClassifications }: LayoutPreviewResult, hasPage: boolean): readonly string[] {
	const unanswered = noteClassifications.filter(note => note.isUnanswered);
	const kinds = ['background', 'text', 'title', 'uncertain'].flatMap(kind => {
		const found = noteClassifications.filter(note => note.kind === kind && !note.isUnanswered).length;

		return found > 0 ? [`${found} ${kind}`] : [];
	});

	return [
		...kinds.length > 0 ? [`Notes, as the model sees them: ${kinds.join(', ')}.${hasPage ? ' The preview page lists them.' : ''}`] : [],
		...unanswered.length > 0 ? [`${unanswered.length} of ${noteClassifications.length} notes could not be classified and would stay where they are. ${singleLine(unanswered[0]!.reason)}`] : [],
	];
}

function formatMetricsLine(label: string, m: LayoutMetrics, recommended: boolean): string {
	const parts = [`${m.overlaps} overlaps`, `${m.crossings} crossings`, `${m.boxViolations} arrows through boxes`];

	if (m.moved > 0) parts.push(`moves ${m.moved}`, `median ${m.medianMove} px`);

	return `${label}: ${parts.join(', ')}${recommended ? '. Recommended ★' : '.'}`;
}

/** What an apply did and how to take it back, for the AI client. */
export function formatApplySummary(
	moved: number,
	toolCalls: number,
	previewId: string,
	optionLetter: string,
	levelName: string,
	isUndoLasting: boolean,
	isCertain = true,
): string {
	const lines: string[] = [
		`${isCertain ? 'Applied' : 'Started to apply'} option ${optionLetter} to ${quoteName(levelName)}. ${isCertain ? 'Moved' : 'Known to have moved:'} ${moved} components.`,
		formatToolCalls(toolCalls),
		`To undo${isUndoLasting ? ' within 24 hours' : ''}: call nifi_layout_apply with option "original" and preview_id ${previewId}`,
		...isUndoLasting ? [] : ['This undo works only until NiFi MCP ends: it found no folder of this user that it can write to. To keep undos for 24 hours, set DATA_DIR to one.'],
	];

	return lines.join('\n');
}

export const formatToolCalls = (calls: number): string => `move_components ran ${calls} ${calls === 1 ? 'time' : 'times'}, with one component per call.`;

/** Extract node positions from a layout for a given set of nodes. */
export function layoutPositions(layout: Layout, nodes: readonly { readonly key: string; readonly x: number; readonly y: number }[]): ReadonlyMap<string, Point> {
	const result = new Map<string, Point>();

	for (const n of nodes) {
		result.set(n.key, layout.nodes.get(n.key) ?? { x: n.x, y: n.y });
	}

	return result;
}
