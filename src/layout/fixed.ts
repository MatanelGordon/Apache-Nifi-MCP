/**
 * Layouts around what cannot be moved: remote process groups, which `move_components` does not know, and
 * everything this NiFi user may not change. An apply leaves all of it where it is, so the
 * preview, its metrics and its arrows have to do the same.
 *
 * The algorithm places everything first, as if all could move. Then the whole result is shifted so that
 * one of the fixed components is where it really is, which keeps the order of the flow around it.
 */
import type { Point } from 'nifi-analyzer';
import { backgroundBlocks, isTextOn, layoutAroundFrames, type Block, type LayoutAlgorithm } from './frames.js';
import { GAP, overlaps, snap, snapPoint, type Box } from './geometry.js';
import { canBend, hasTooManyBends, isMovable, type Edge, type Layout, type Node, type Note } from './model.js';
import type { NoteClassification } from './notes.js';

export interface Staying {
	/** NiFi MCP cannot move these. */
	readonly cannotMove: readonly Node[];
	/** These could move, but lie on a background that has to stay. Without them it would be torn apart. */
	readonly onFixedBackground: readonly Node[];
	/** Connections this user may not change. They keep their bends, also when an end of them moves. */
	readonly connections: readonly StayingConnection[];
	/** Connections this user may change, but with more bends than an undo could give back. They keep them too. */
	readonly tooManyBends: readonly StayingConnection[];
	/** Labels this user may not change. */
	readonly labels: readonly Note[];
	/** Labels that could move: backgrounds that hold something that has to stay, and the texts on them. */
	readonly heldLabels: readonly Note[];
}

/** With the names of both ends, because a connection rarely has one of its own. */
export interface StayingConnection { readonly id: string; readonly from: string; readonly to: string }

const fixedBlocks = (nodes: readonly Node[], notes: readonly Note[], classifications: readonly NoteClassification[]): readonly Block[] =>
	backgroundBlocks(nodes, notes, classifications).filter(block => !block.canMove);

const notesOf = (blocks: readonly Block[], notes: readonly Note[], classifications: readonly NoteClassification[]): readonly Note[] =>
	blocks.flatMap(block => [...block.notes, ...notes.filter(note => isTextOn(note, block, classifications))]);

export function stayingParts(nodes: readonly Node[], edges: readonly Edge[], notes: readonly Note[], classifications: readonly NoteClassification[]): Staying {
	const blocks = fixedBlocks(nodes, notes, classifications);
	const held = new Set(blocks.flatMap(block => block.nodes));
	const heldNotes = new Set(notesOf(blocks, notes, classifications));
	const nameOf = (id: string): string => nodes.find(node => node.id === id)?.name || id;
	const withEnds = ({ id, from, to }: Edge): StayingConnection => ({ id, from: nameOf(from), to: nameOf(to) });

	return {
		cannotMove: nodes.filter(node => !isMovable(node)),
		onFixedBackground: nodes.filter(node => isMovable(node) && held.has(node)),
		connections: edges.filter(edge => !edge.canWrite).map(withEnds),
		tooManyBends: edges.filter(edge => edge.canWrite && hasTooManyBends(edge)).map(withEnds),
		labels: notes.filter(note => !note.canWrite),
		heldLabels: notes.filter(note => note.canWrite && heldNotes.has(note)),
	};
}

const ROOM: Point = { x: GAP.x / 4, y: GAP.y / 4 };
const shifted = (point: Point, by: Point): Point => ({ x: point.x + by.x, y: point.y + by.y });

/** How far to shift what moves, so that nothing of it ends up on what stays. */
function clearShift(moving: readonly Box[], obstacles: readonly Box[], anchors: readonly Point[]): Point {
	if (moving.length === 0 || obstacles.length === 0) return { x: 0, y: 0 };

	const isClear = (by: Point): boolean => !moving.some(box => obstacles.some(obstacle => overlaps({ ...box, ...shifted(box, by) }, obstacle, ROOM)));

	// Beside all of them there is always room.
	return anchors.find(isClear) ?? {
		x: snap(Math.max(...obstacles.map(({ x, width }) => x + width)) + GAP.x - Math.min(...moving.map(({ x }) => x))),
		y: snap(Math.min(...obstacles.map(({ y }) => y)) - Math.min(...moving.map(({ y }) => y))),
	};
}

export function layoutAroundFixed(algorithm: LayoutAlgorithm, nodes: readonly Node[], edges: readonly Edge[], notes: readonly Note[], classifications: readonly NoteClassification[]): Layout {
	const layout = layoutAroundFrames(algorithm, nodes, edges, notes, classifications);
	const blocks = fixedBlocks(nodes, notes, classifications);
	const { cannotMove, onFixedBackground } = stayingParts(nodes, edges, notes, classifications);
	const fixed = new Set([...cannotMove, ...onFixedBackground]);
	const placeOf = (node: Node): Point => layout.nodes.get(node.key) ?? { x: node.x, y: node.y };
	const moving = [
		...nodes.filter(node => !fixed.has(node)).map(node => ({ ...placeOf(node), width: node.width, height: node.height })),
		...notes.flatMap(note => {
			const place = layout.notes.get(note.key);

			return place ? [{ ...place, width: note.width, height: note.height }] : [];
		}),
	];
	const anchors = [...fixed].map(node => {
		const { x, y } = placeOf(node);

		return snapPoint({ x: node.x - x, y: node.y - y });
	});
	const by = clearShift(moving, [...fixed, ...blocks.flatMap(block => block.notes)], anchors);
	const positions = new Map(nodes.map(node => [node.key, fixed.has(node) ? { x: node.x, y: node.y } : shifted(placeOf(node), by)] as const));
	const ends = new Map(nodes.map(node => [node.id, { isFixed: fixed.has(node), box: { ...positions.get(node.key)!, width: node.width, height: node.height } }]));
	const bendsOf = (edge: Edge): readonly Point[] => {
		const [from, to] = [ends.get(edge.from), ends.get(edge.to)];

		// Between two that stay, the arrow fits as it is.
		if (!canBend(edge) || (from?.isFixed && to?.isFixed)) return edge.bends;

		if (from && to && (from.isFixed || to.isFixed)) return algorithm.route(from.box, to.box);

		return layout.edges.get(edge.key)?.map(bend => shifted(bend, by)) ?? edge.bends;
	};

	return {
		nodes: positions,
		edges: new Map(edges.map(edge => [edge.key, bendsOf(edge)])),
		notes: new Map([
			...[...layout.notes].map(([key, place]) => [key, shifted(place, by)] as const),
			...notesOf(blocks, notes, classifications).map(({ key, x, y }) => [key, { x, y }] as const),
		]),
	};
}
