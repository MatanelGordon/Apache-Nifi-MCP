/**
 * Layered layout options using @dagrejs/dagre:
 *   B — Flow down (rankdir: TB)
 *   C — Flow right (rankdir: LR)
 *
 * dagre outputs centre positions; we convert to NiFi's top-left convention and snap to the
 * 8-pixel grid. dagre has no orthogonal routing, so we add a separate deterministic stage
 * that gives each edge two bend points forming an L-shape.
 */
import { Graph, layout } from '@dagrejs/dagre';
import type { Point } from 'nifi-analyzer';
import { GAP, routeLayered, snap, snapPoint } from './geometry.js';
import type { Edge, Layout, Node } from './model.js';

export type LayeredDirection = 'TB' | 'LR';

/**
 * Runs dagre on the node list and edge list, then converts to NiFi positions.
 * Nodes that dagre cannot place (disconnected graph components) are arranged in a row
 * beside the main layout.
 */
export function layeredLayout(nodes: readonly Node[], edges: readonly Edge[], rankdir: LayeredDirection): Layout {
	if (nodes.length === 0) return { nodes: new Map(), edges: new Map(), notes: new Map() };

	// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
	const g = new Graph({ directed: true, multigraph: true });

	// eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
	g.setGraph({
		rankdir,
		nodesep: GAP.x,
		ranksep: GAP.y,
		marginx: GAP.x,
		marginy: GAP.y,
	});

	// eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
	g.setDefaultEdgeLabel(() => ({}));

	for (const node of nodes) {
		// eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
		g.setNode(node.id, { width: node.width, height: node.height });
	}

	for (const edge of edges) {
		const fromNode = nodes.find(n => n.id === edge.from);
		const toNode = nodes.find(n => n.id === edge.to);

		if (!fromNode || !toNode) continue;

		// Skip self-loops in the dagre graph; we handle them separately
		if (edge.from === edge.to) continue;

		// eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
		g.setEdge(edge.from, edge.to, {}, edge.key);
	}

	// eslint-disable-next-line @typescript-eslint/no-unsafe-call
	layout(g);

	// Convert dagre centre positions to NiFi top-left positions
	const nodePositions = new Map<string, Point>();

	for (const node of nodes) {
		// eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-type-assertion
		const placed = g.node(node.id) as { x?: number; y?: number } | undefined;

		if (placed?.x !== undefined && placed.y !== undefined) {
			nodePositions.set(node.key, snapPoint({
				x: placed.x - node.width / 2,
				y: placed.y - node.height / 2,
			}));
		}
	}

	// For nodes dagre did not place (disconnected from the rest), lay them out in a row
	const unplaced = nodes.filter(n => !nodePositions.has(n.key));

	if (unplaced.length > 0) {
		let offsetX = 0;
		const offsetY = snap(Math.max(...nodes.filter(n => nodePositions.has(n.key)).map(n => {
			const pos = nodePositions.get(n.key)!;

			return pos.y + n.height;
		}), 0) + GAP.y);

		for (const node of unplaced) {
			nodePositions.set(node.key, { x: snap(offsetX), y: offsetY });
			offsetX += node.width + GAP.x;
		}
	}

	// Build a lookup: node id -> placed box
	const placedBoxByNodeId = new Map(nodes.map(n => {
		const pos = nodePositions.get(n.key) ?? { x: n.x, y: n.y };

		return [n.id, { x: pos.x, y: pos.y, width: n.width, height: n.height }];
	}));

	// Compute orthogonal bends for each edge
	const edgeBends = new Map<string, readonly Point[]>();
	const flowRight = rankdir === 'LR';

	for (const edge of edges) {
		const fromBox = placedBoxByNodeId.get(edge.from);
		const toBox = placedBoxByNodeId.get(edge.to);

		if (!fromBox || !toBox) {
			edgeBends.set(edge.key, []);
			continue;
		}

		edgeBends.set(edge.key, routeLayered(fromBox, toBox, flowRight));
	}

	return { nodes: nodePositions, edges: edgeBends, notes: new Map() };
}
