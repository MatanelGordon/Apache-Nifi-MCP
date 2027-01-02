/**
 * Layout quality measurements: overlaps, crossings, edges through boxes.
 * All measurements operate on the placed positions of nodes and edges.
 */
import type { Point } from 'nifi-analyzer';
import type { Edge, Layout, LayoutMetrics, Node } from './model.js';
import { centerOf, overlaps as boxOverlaps, type Box } from './geometry.js';

export interface Segment { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }
interface PlacedBox { readonly key: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }

function toPlacedBoxes(nodes: readonly Node[], layout?: Layout): readonly PlacedBox[] {
	return nodes.map(n => {
		const pos = layout?.nodes.get(n.key);

		return { key: n.key, x: pos?.x ?? n.x, y: pos?.y ?? n.y, width: n.width, height: n.height };
	});
}

/** True when segment AB and segment CD intersect (not at endpoints). */
function intersects(a: Segment, b: Segment): boolean {
	const dx1 = a.x2 - a.x1, dy1 = a.y2 - a.y1;
	const dx2 = b.x2 - b.x1, dy2 = b.y2 - b.y1;
	const denom = dx1 * dy2 - dy1 * dx2;

	if (Math.abs(denom) < 1e-9) return false;

	const dx = b.x1 - a.x1, dy = b.y1 - a.y1;
	const t = (dx * dy2 - dy * dx2) / denom;
	const u = (dx * dy1 - dy * dx1) / denom;

	return t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9;
}

/** True when segment passes through the interior of a box. */
export function segmentThroughBox(seg: Segment, box: Box): boolean {
	const { x: bx, y: by, width: bw, height: bh } = box;
	let t0 = 0, t1 = 1;
	const dx = seg.x2 - seg.x1, dy = seg.y2 - seg.y1;

	const clip = (p: number, q: number): boolean => {
		if (Math.abs(p) < 1e-9) return q >= 0;

		const r = q / p;

		if (p < 0) {
			if (r > t1) return false;

			if (r > t0) t0 = r;
		} else {
			if (r < t0) return false;

			if (r < t1) t1 = r;
		}

		return true;
	};

	if (!clip(-dx, seg.x1 - bx)) return false;

	if (!clip(dx, bx + bw - seg.x1)) return false;

	if (!clip(-dy, seg.y1 - by)) return false;

	if (!clip(dy, by + bh - seg.y1)) return false;

	return t1 - t0 > 0.01;
}

export function edgeSegments(from: Box, to: Box, bends: readonly Point[]): readonly Segment[] {
	const points: readonly Point[] = [centerOf(from), ...bends, centerOf(to)];
	const segs: Segment[] = [];

	for (let i = 0; i < points.length - 1; i++) {
		const a = points[i]!, b = points[i + 1]!;

		segs.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
	}

	return segs;
}

export function measureLayout(nodes: readonly Node[], edges: readonly Edge[], layout?: Layout): LayoutMetrics {
	const boxList = toPlacedBoxes(nodes, layout);
	const boxByNodeId = new Map(nodes.map((n, i) => [n.id, boxList[i]!]));

	let overlapCount = 0;

	for (let i = 0; i < boxList.length; i++) {
		for (let j = i + 1; j < boxList.length; j++) {
			if (boxOverlaps(boxList[i]!, boxList[j]!)) overlapCount++;
		}
	}

	interface EdgeInfo {
		readonly fromKey: string;
		readonly toKey: string;
		readonly segs: readonly Segment[];
	}

	const edgeInfos: EdgeInfo[] = [];

	for (const edge of edges) {
		const fromBox = boxByNodeId.get(edge.from);
		const toBox = boxByNodeId.get(edge.to);

		if (!fromBox || !toBox) continue;

		const bends = layout?.edges.get(edge.key) ?? edge.bends;
		const segs = edgeSegments(fromBox, toBox, bends);
		const fromNode = nodes.find(n => n.id === edge.from);
		const toNode = nodes.find(n => n.id === edge.to);

		edgeInfos.push({ fromKey: fromNode?.key ?? '', toKey: toNode?.key ?? '', segs });
	}

	let crossings = 0;

	for (let i = 0; i < edgeInfos.length; i++) {
		for (let j = i + 1; j < edgeInfos.length; j++) {
			for (const a of edgeInfos[i]!.segs) {
				if (edgeInfos[j]!.segs.some(b => intersects(a, b))) crossings++;
			}
		}
	}

	let boxViolations = 0;

	for (const { fromKey, toKey, segs } of edgeInfos) {
		for (const seg of segs) {
			for (const box of boxList) {
				if (box.key !== fromKey && box.key !== toKey && segmentThroughBox(seg, box)) {
					boxViolations++;
					break;
				}
			}
		}
	}

	const moves = nodes.map(n => {
		const pos = layout?.nodes.get(n.key);

		return pos && (pos.x !== n.x || pos.y !== n.y) ? Math.hypot(pos.x - n.x, pos.y - n.y) : 0;
	}).filter(d => d > 0);

	moves.sort((a, b) => a - b);

	const medianMove = moves.length === 0 ? 0 : (moves[Math.floor(moves.length / 2)] ?? 0);

	let maxX = -Infinity, maxY = -Infinity, minX = Infinity, minY = Infinity;

	for (const box of boxList) {
		minX = Math.min(minX, box.x);
		minY = Math.min(minY, box.y);
		maxX = Math.max(maxX, box.x + box.width);
		maxY = Math.max(maxY, box.y + box.height);
	}

	return {
		overlaps: overlapCount,
		crossings,
		boxViolations,
		moved: moves.length,
		medianMove: Math.round(medianMove),
		canvasWidth: boxList.length === 0 ? 0 : Math.round(maxX - minX),
		canvasHeight: boxList.length === 0 ? 0 : Math.round(maxY - minY),
	};
}
