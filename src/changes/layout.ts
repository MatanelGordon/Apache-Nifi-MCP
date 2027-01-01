import type { GroupFlow, Point } from 'nifi-analyzer';

interface Size { readonly width: number; readonly height: number }
interface Box extends Size, Point {}

/** Sizes NiFi draws its components in. */
const SIZES = {
	group: { width: 384, height: 176 },
	processor: { width: 352, height: 128 },
	port: { width: 240, height: 80 },
	funnel: { width: 48, height: 48 },
} as const satisfies Record<string, Size>;

const GAP_X = 160;
const GAP_Y = 120;
/** Groups and ports keep enough distance for connection labels. */
const WIDE = { x: GAP_X / 2, y: GAP_Y / 2 } as const;
/**
 * The grid of spots for a new component, and how far it stays away from others. Processors stand
 * closer, since a flow has many of them: what is left of a cell beside the largest component.
 */
const GRIDS = {
	group: { x: SIZES.group.width + GAP_X, y: SIZES.group.height + GAP_Y, margin: WIDE },
	port: { x: SIZES.group.width + GAP_X, y: SIZES.port.height + GAP_Y, margin: WIDE },
	processor: { x: 400, y: 200, margin: { x: 400 - SIZES.group.width, y: 200 - SIZES.group.height } },
} as const satisfies Record<string, Point & { readonly margin: Point }>;
const COLUMNS = 4;
const MAX_ROWS = 500;

/** NiFi's own distances for an arrow that leads back to where it starts. */
const LOOP_X = 117;
const LOOP_Y = 25;
/** Room for the label of one arrow, with its From, To and Name lines. */
const LANE = { width: 248, height: 110 } as const;

/** The first free spot on the canvas in reading order, so new components never cover others. */
export function freePosition(flow: GroupFlow, kind: 'group' | 'port' | 'processor'): Point {
	const size = SIZES[kind];
	const grid = GRIDS[kind];
	const boxes: readonly Box[] = [
		...flow.groups.map(c => ({ ...c.position, ...SIZES.group })),
		...flow.remoteGroups.map(c => ({ ...c.position, ...SIZES.group })),
		...flow.processors.map(c => ({ ...c.position, ...SIZES.processor })),
		...flow.ports.map(c => ({ ...c.position, ...SIZES.port })),
		...flow.funnels.map(c => ({ ...c.position, ...SIZES.funnel })),
		...flow.labels.map(({ x, y, width, height }) => ({ x, y, width, height })),
	];

	if (boxes.length === 0) return { x: 0, y: 0 };

	const left = Math.min(...boxes.map(box => box.x));
	const top = Math.min(...boxes.map(box => box.y));

	for (let row = 0; row < MAX_ROWS; row++) {
		for (let column = 0; column < COLUMNS; column++) {
			const spot = { x: left + column * grid.x, y: top + row * grid.y };

			if (!boxes.some(box => overlaps(box, { ...spot, ...size }, grid.margin))) return spot;
		}
	}

	return { x: left, y: Math.max(...boxes.map(box => box.y + box.height)) + GAP_Y };
}

interface ArrowEnd { readonly id: string; readonly groupId: string }

/**
 * Where a new arrow has to bend, as NiFi's own page does it: a loop beside a component that
 * is connected to itself, and a detour when another arrow already links the same two.
 */
export function bendsFor(flow: GroupFlow, source: ArrowEnd, destination: ArrowEnd): readonly Point[] {
	const boxes = boxesById(flow);
	const pairOf = (from: ArrowEnd, to: ArrowEnd): readonly (string | undefined)[] =>
		[from, to].map(end => [end.id, end.groupId].find(id => boxes.has(id)));
	const [from, to] = pairOf(source, destination);
	const [start, end] = [boxes.get(from ?? ''), boxes.get(to ?? '')];

	if (!start || !end) return [];

	if (start === end) return loopBeside(start);

	const key = [from, to].sort().join(',');
	const taken = flow.connections
		.filter(other => [...pairOf(other.source, other.destination)].sort().join(',') === key)
		.map(other => other.bends[Math.floor((other.bends.length - 1) / 2)] ?? between(start, end));
	const lanes = Array.from({ length: taken.length + 1 }, (_, index) => Math.ceil(index / 2) * (index % 2 === 1 ? 1 : -1));
	const free = lanes.find(lane => !taken.some(point => isNear(point, between(start, end, lane)))) ?? 0;

	return free === 0 ? [] : [between(start, end, free)];
}

function boxesById(flow: GroupFlow): ReadonlyMap<string, Box> {
	const sized = (components: readonly { readonly id: string; readonly position: Point }[], size: Size) =>
		components.map(({ id, position }) => [id, { ...position, ...size }] as const);

	return new Map([
		...sized(flow.groups, SIZES.group), ...sized(flow.remoteGroups, SIZES.group), ...sized(flow.processors, SIZES.processor),
		...sized(flow.ports, SIZES.port), ...sized(flow.funnels, SIZES.funnel),
	]);
}

function loopBeside(box: Box): readonly Point[] {
	const x = box.x + box.width + LOOP_X;
	const middle = box.y + box.height / 2;

	return [{ x, y: middle - LOOP_Y }, { x, y: middle + LOOP_Y }];
}

/** The middle between two boxes, or beside it: above and below a flat arrow, left and right of a steep one. */
function between(a: Box, b: Box, lane = 0): Point {
	const centerOf = (box: Box): Point => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

	const from = centerOf(a);
	const to = centerOf(b);
	const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
	const isFlat = Math.abs(to.x - from.x) >= Math.abs(to.y - from.y);

	return isFlat ? { ...middle, y: middle.y + lane * LANE.height } : { ...middle, x: middle.x + lane * LANE.width };
}

const isNear = (a: Point, b: Point): boolean => Math.abs(a.x - b.x) < LANE.width / 2 && Math.abs(a.y - b.y) < LANE.height / 2;

/** Counts the margin as part of the box. */
function overlaps(a: Box, b: Box, margin: Point): boolean {
	return a.x < b.x + b.width + margin.x && b.x < a.x + a.width + margin.x
		&& a.y < b.y + b.height + margin.y && b.y < a.y + a.height + margin.y;
}
