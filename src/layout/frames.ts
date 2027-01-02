/**
 * Background notes and the components on them move as one block. A note keeps its size, so
 * only a block that keeps its inner arrangement is sure to still hold its components afterwards.
 * The layout sees each block as one box.
 */
import type { Point } from 'nifi-analyzer';
import type { Box } from './geometry.js';
import type { Edge, Layout, Node, Note } from './model.js';
import type { NoteClassification } from './notes.js';

interface Block extends Box { readonly key: string; readonly nodes: readonly Node[]; readonly notes: readonly Note[] }

const MARGIN = 8;

/** Frames that share a component, such as one inside another, belong to the same block. */
function blocksOf(nodes: readonly Node[], notes: readonly Note[], classifications: readonly NoteClassification[]): readonly Block[] {
	let blocks: readonly { readonly nodes: readonly Node[]; readonly notes: readonly Note[] }[] = [];

	for (const { key, kind, relatedNodeIds } of classifications) {
		const note = notes.find(candidate => candidate.key === key);
		const members = nodes.filter(node => relatedNodeIds.includes(node.id));

		// When one of them cannot be moved, the others would leave it behind.
		if (kind !== 'background' || !note?.canWrite || members.length === 0 || members.some(node => !node.canWrite || node.kind === 'REMOTE_GROUP')) continue;

		const shared = blocks.filter(block => block.nodes.some(node => members.includes(node)));

		blocks = [
			...blocks.filter(block => !shared.includes(block)),
			{ nodes: [...new Set([...shared.flatMap(block => block.nodes), ...members])], notes: [...shared.flatMap(block => block.notes), note] },
		];
	}

	return blocks.map((block, i) => ({ ...block, ...around([...block.nodes, ...block.notes]), key: `block${i + 1}` }));
}

function around(boxes: readonly Box[]): Box {
	const x = Math.min(...boxes.map(box => box.x));
	const y = Math.min(...boxes.map(box => box.y));

	return { x, y, width: Math.max(...boxes.map(box => box.x + box.width)) - x, height: Math.max(...boxes.map(box => box.y + box.height)) - y };
}

export interface LayoutAlgorithm {
	readonly place: (nodes: readonly Node[], edges: readonly Edge[]) => Layout;
	/** The bends of one connection between two placed boxes. */
	readonly route: (from: Box, to: Box) => readonly Point[];
}

/** Runs the algorithm with every block as one box, then puts its parts back into place. Texts on a frame stay where they are on it. */
export function layoutAroundFrames({ place, route }: LayoutAlgorithm, nodes: readonly Node[], edges: readonly Edge[], notes: readonly Note[], classifications: readonly NoteClassification[]): Layout {
	const blocks = blocksOf(nodes, notes, classifications);

	if (blocks.length === 0) return place(nodes, edges);

	const blockOf = (id: string): Block | undefined => blocks.find(block => block.nodes.some(node => node.id === id));
	const standIns = blocks.map(({ key, x, y, width, height, nodes: [first] }): Node => ({
		key, id: key, kind: first!.kind, name: first!.name, x, y, width: width + MARGIN, height: height + MARGIN, version: 0, canWrite: true,
	}));
	const outside = edges.filter(({ from, to }) => blockOf(from) === undefined || blockOf(from) !== blockOf(to));
	const layout = place(
		[...nodes.filter(node => !blockOf(node.id)), ...standIns],
		outside.map(edge => ({ ...edge, from: blockOf(edge.from)?.key ?? edge.from, to: blockOf(edge.to)?.key ?? edge.to })),
	);
	const shiftOf = new Map(blocks.map(block => {
		const to = layout.nodes.get(block.key) ?? block;

		return [block, { x: to.x - block.x, y: to.y - block.y }] as const;
	}));
	const shifted = (point: Point, block: Block): Point => {
		const { x, y } = shiftOf.get(block)!;

		return { x: point.x + x, y: point.y + y };
	};
	const positions = new Map(nodes.map(node => {
		const block = blockOf(node.id);

		return [node.key, block ? shifted(node, block) : layout.nodes.get(node.key) ?? { x: node.x, y: node.y }] as const;
	}));
	const boxes = new Map(nodes.map(node => [node.id, { ...positions.get(node.key)!, width: node.width, height: node.height }]));
	const bends = new Map(edges.map(edge => {
		const [from, to] = [blockOf(edge.from), blockOf(edge.to)];

		if (from && from === to) return [edge.key, edge.bends.map(bend => shifted(bend, from))] as const;

		const [start, end] = [boxes.get(edge.from), boxes.get(edge.to)];

		return [edge.key, (from || to) && start && end ? route(start, end) : layout.edges.get(edge.key) ?? edge.bends] as const;
	}));
	const inFrames = blocks.flatMap(block => [
		...block.notes,
		...notes.filter(note => isTextOn(note, block, classifications)),
	].map(note => [note.key, shifted(note, block)] as const));

	return { nodes: positions, edges: bends, notes: new Map(inFrames) };
}

function isTextOn(note: Note, block: Block, classifications: readonly NoteClassification[]): boolean {
	const found = classifications.find(({ key }) => key === note.key);
	const isText = found?.kind === 'text' || found?.kind === 'title';

	return isText && block.nodes.some(node => found.relatedNodeIds.includes(node.id))
		&& note.x >= block.x && note.y >= block.y && note.x + note.width <= block.x + block.width && note.y + note.height <= block.y + block.height;
}
