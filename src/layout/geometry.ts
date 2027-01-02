/**
 * Component sizes, grid snapping, overlap detection, and orthogonal connection routing.
 * All coordinates use the NiFi convention: top-left corner, y grows downward.
 */
import type { Point } from 'nifi-analyzer';
import type { NodeKind } from './model.js';

export interface Size { readonly width: number; readonly height: number }
export interface Box extends Size { readonly x: number; readonly y: number }

export const GRID = 8;

/** NiFi component sizes as drawn on the canvas (same in 1.28 and 2.2). */
export const SIZES: Readonly<Record<NodeKind, Size>> = {
	PROCESSOR: { width: 352, height: 128 },
	PROCESS_GROUP: { width: 384, height: 176 },
	INPUT_PORT: { width: 240, height: 48 },
	OUTPUT_PORT: { width: 240, height: 48 },
	FUNNEL: { width: 48, height: 48 },
	REMOTE_GROUP: { width: 384, height: 176 },
} as const;

/** Minimum gap between boxes, enough to show queue labels. */
export const GAP = { x: 200, y: 160 } as const;

export const snap = (value: number): number => Math.round(value / GRID) * GRID;
export const snapPoint = ({ x, y }: Point): Point => ({ x: snap(x), y: snap(y) });

export const centerOf = ({ x, y, width, height }: Box): Point => ({
	x: x + width / 2,
	y: y + height / 2,
});

/** True when boxes a and b overlap, counting `margin` as extra space around b. */
export function overlaps(a: Box, b: Box, margin?: Point): boolean {
	const mx = margin?.x ?? 0, my = margin?.y ?? 0;

	return a.x < b.x + b.width + mx && a.x + a.width > b.x - mx
		&& a.y < b.y + b.height + my && a.y + a.height > b.y - my;
}

/**
 * Two bends that route a connection orthogonally from one box to another.
 * For `flowRight=false` (flow down): exits the bottom of `from`, enters the top of `to`.
 * For `flowRight=true` (flow right): exits the right of `from`, enters the left of `to`.
 * Returns an empty array for self-loops (use `loopBends` instead).
 */
export function orthogonalBends(from: Box, to: Box, flowRight: boolean): readonly Point[] {
	if (from === to) return [];

	const fc = centerOf(from);
	const tc = centerOf(to);

	if (flowRight) {
		const midX = snap((from.x + from.width + to.x) / 2);

		return [{ x: midX, y: snap(fc.y) }, { x: midX, y: snap(tc.y) }];
	}

	const midY = snap((from.y + from.height + to.y) / 2);

	return [{ x: snap(fc.x), y: midY }, { x: snap(tc.x), y: midY }];
}

/** How far beside the boxes an arrow against the flow runs, clear of their sides and of a queue label. */
const LANE = 120;

/**
 * The bends of a connection in a layered layout. One that leads back against the flow goes around
 * the side, or it would lie on top of the arrow that leads forward between the same two.
 */
export function routeLayered(from: Box, to: Box, flowRight: boolean): readonly Point[] {
	if (from === to) return loopBends(from);

	const leadsForward = flowRight ? to.x >= from.x + from.width : to.y >= from.y + from.height;

	if (leadsForward) return orthogonalBends(from, to, flowRight);

	const start = centerOf(from);
	const end = centerOf(to);

	if (flowRight) {
		const y = snap(Math.max(from.y + from.height, to.y + to.height) + LANE);

		return [{ x: snap(start.x), y }, { x: snap(end.x), y }];
	}

	const x = snap(Math.max(from.x + from.width, to.x + to.width) + LANE);

	return [{ x, y: snap(start.y) }, { x, y: snap(end.y) }];
}

/**
 * Two bends for a self-loop, placed to the right of the box.
 * Matches NiFi's own loop placement.
 */
export function loopBends(box: Box): readonly Point[] {
	const x = snap(box.x + box.width + 117);
	const midY = snap(box.y + box.height / 2);

	return [{ x, y: midY - 25 }, { x, y: midY + 25 }];
}

/**
 * Index in the bends array where the queue label sits. The label goes on the middle bend
 * when there is one, which is the convention NiFi uses.
 * Returns 0 for a straight connection (no bends).
 */
export function labelIndex(bends: readonly Point[]): number {
	if (bends.length === 0) return 0;

	return Math.floor((bends.length - 1) / 2);
}
