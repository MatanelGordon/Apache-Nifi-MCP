/**
 * Grid layout option D: places nodes in rows by kind, then name.
 * Best for root canvases with many groups and few connections.
 * Does not run dagre; just assigns a grid position.
 */
import type { Point } from 'nifi-analyzer';
import { GAP, loopBends, orthogonalBends, snap } from './geometry.js';
import type { Edge, Layout, Node, NodeKind } from './model.js';

const KIND_ORDER: Readonly<Record<NodeKind, number>> = {
	INPUT_PORT: 0,
	PROCESSOR: 1,
	PROCESS_GROUP: 2,
	FUNNEL: 3,
	REMOTE_GROUP: 4,
	OUTPUT_PORT: 5,
};

/** Number of columns in the grid before wrapping to a new row. */
const COLUMNS = 4;

export function gridLayout(nodes: readonly Node[], edges: readonly Edge[]): Layout {
	if (nodes.length === 0) return { nodes: new Map(), edges: new Map(), notes: new Map() };

	const sorted = [...nodes].sort((a, b) => {
		const kindDiff = (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9);

		return kindDiff === 0 ? a.name.localeCompare(b.name) : kindDiff;
	});

	const nodePositions = new Map<string, Point>();
	let maxRowHeight = 0;
	let rowY = 0;
	let colX = 0;
	let col = 0;
	let prevKind: NodeKind | null = null;

	for (const node of sorted) {
		if (prevKind !== null && node.kind !== prevKind) {
			// Start a new row when the kind changes
			col = COLUMNS;
		}

		if (col >= COLUMNS) {
			rowY = snap(rowY + maxRowHeight + GAP.y);
			colX = 0;
			col = 0;
			maxRowHeight = 0;
		}

		nodePositions.set(node.key, { x: snap(colX), y: snap(rowY) });
		colX = snap(colX + node.width + GAP.x);
		maxRowHeight = Math.max(maxRowHeight, node.height);
		col++;
		prevKind = node.kind;
	}

	const placedBoxByNodeId = new Map(nodes.map(n => {
		const pos = nodePositions.get(n.key) ?? { x: n.x, y: n.y };

		return [n.id, { x: pos.x, y: pos.y, width: n.width, height: n.height }];
	}));

	const edgeBends = new Map<string, readonly Point[]>();

	for (const edge of edges) {
		const fromBox = placedBoxByNodeId.get(edge.from);
		const toBox = placedBoxByNodeId.get(edge.to);

		if (!fromBox || !toBox) {
			edgeBends.set(edge.key, []);
			continue;
		}

		if (edge.from === edge.to) {
			edgeBends.set(edge.key, loopBends(fromBox));
			continue;
		}

		edgeBends.set(edge.key, orthogonalBends(fromBox, toBox, false));
	}

	return { nodes: nodePositions, edges: edgeBends, notes: new Map() };
}
