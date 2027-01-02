/**
 * Where things are on a canvas: one request per component, because NiFi has no way to move several
 * at once. Each carries the component's latest revision and is read back afterwards. NiFi takes a new
 * position while a component runs.
 */
import { describeError, NiFiError, type NiFiClient, type Point } from 'nifi-analyzer';
import { ChangeError } from '../changes/resolve.js';
import { change, CLIENT_ID, type RevisionedEntity } from './revision.js';
import { isNoRefusal } from './writes.js';

export type MovableKind = 'PROCESSOR' | 'PROCESS_GROUP' | 'INPUT_PORT' | 'OUTPUT_PORT' | 'FUNNEL' | 'LABEL';
export interface Movable { readonly kind: MovableKind; readonly id: string }

const RESOURCE: Readonly<Record<MovableKind, string>> = {
	PROCESSOR: 'processors', PROCESS_GROUP: 'process-groups', INPUT_PORT: 'input-ports', OUTPUT_PORT: 'output-ports', FUNNEL: 'funnels', LABEL: 'labels',
};

/** NiFi takes any number. Further out than this nobody would find the component again. */
export const COORDINATE_LIMIT = 1_000_000;

export interface Moved<T> {
	readonly from: T;
	readonly to: T;
	/** False when it was there already, so nothing was sent. */
	readonly changed: boolean;
}

/** A fixed place, or one that depends on where it is now. */
type Goal<T> = T | ((from: T) => T);

interface CanvasEntity extends RevisionedEntity { readonly position?: Partial<Point>; readonly bends?: readonly Partial<Point>[] }

export const showPoint = ({ x, y }: Point): string => `${x}, ${y}`;
export const showBends = (bends: readonly Point[]): string => bends.length === 0 ? 'none' : bends.map(bend => `(${showPoint(bend)})`).join(' ');

export function checkPoint(point: Point): Point {
	const isUsable = [point.x, point.y].every(value => Number.isFinite(value) && Math.abs(value) <= COORDINATE_LIMIT);

	if (!isUsable) throw new ChangeError(`${showPoint(point)} is not a usable position. Both coordinates have to be numbers from -${COORDINATE_LIMIT} to ${COORDINATE_LIMIT}.`);

	return point;
}

const isBends = (place: Point | readonly Point[]): place is readonly Point[] => Array.isArray(place);

/** Somebody else moved it, so the caller's plan for it no longer fits. */
export const changedSince = (now: Point | readonly Point[]): string => isBends(now)
	? `Somebody changed it in the meantime. Its bends are now ${showBends(now)}, and were left like that.`
	: `Somebody changed it in the meantime. It is now at ${showPoint(now)}, and was left there.`;

/** Moves one component and reads it back. Fails when it does not show the new position, and before any change when it is not at `expected`. */
export function moveComponent(client: NiFiClient, { kind, id }: Movable, position: Goal<Point>, expected?: Point): Promise<Moved<Point>> {
	return edit(client, `/${RESOURCE[kind]}/${encodeURIComponent(id)}`, {
		read: entity => toPoint(entity.position),
		next: from => checkPoint(typeof position === 'function' ? position(from) : position),
		body: to => ({ id, position: { x: to.x, y: to.y } }),
		isSame: isSamePoint, show: showPoint, expected,
	});
}

/** Gives a connection these bend points, in order from its source. None makes it straight. With `expected`, only while it has those. */
export function bendConnection(client: NiFiClient, id: string, bends: Goal<readonly Point[]>, expected?: readonly Point[]): Promise<Moved<readonly Point[]>> {
	return edit(client, `/connections/${encodeURIComponent(id)}`, {
		read: entity => (entity.bends ?? []).map(toPoint),
		next: from => (typeof bends === 'function' ? bends(from) : bends).map(checkPoint),
		body: to => ({ id, bends: to }),
		isSame: (a, b) => a.length === b.length && a.every((bend, i) => isSamePoint(bend, b[i] ?? { x: NaN, y: NaN })),
		show: showBends, expected,
	});
}

const toPoint = (point: Partial<Point> | undefined): Point => ({ x: point?.x ?? 0, y: point?.y ?? 0 });
const isSamePoint = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y;

interface Edit<T extends Point | readonly Point[]> {
	readonly read: (entity: CanvasEntity) => T;
	readonly next: (from: T) => T;
	readonly body: (to: T) => object;
	readonly isSame: (a: T, b: T) => boolean;
	readonly show: (value: T) => string;
	readonly expected: T | undefined;
}

async function edit<T extends Point | readonly Point[]>(client: NiFiClient, path: string, { read, next: goalFor, body, isSame, show, expected }: Edit<T>): Promise<Moved<T>> {
	// The revision and the old position come from the same answer, so the position cannot be older than the revision says.
	const attempt = async (): Promise<Moved<T> & { readonly lost: unknown }> => {
		const entity = await client.get<CanvasEntity>(path);
		const from = read(entity);
		const to = goalFor(from);

		if (isSame(from, to)) return { from, to, changed: false, lost: null };

		if (expected !== undefined && !isSame(from, expected)) throw new ChangeError(changedSince(from));

		const revision = { version: entity.revision?.version ?? 0, clientId: CLIENT_ID };

		try {
			await change(client.put(path, { revision, component: body(to) }));

			return { from, to, changed: true, lost: null };
		} catch (error) {
			// It may have moved all the same. What NiFi shows now tells.
			if (isNoRefusal(error)) return { from, to, changed: true, lost: error };

			throw error;
		}
	};
	const { lost, ...moved } = await attempt().catch((error: unknown) => {
		if (!isOutdated(error)) throw error;

		return attempt();
	});

	if (!moved.changed) return moved;

	// The cause tells a caller in code that trying again may help. It is safe: the goal is the same, and `expected` is checked again.
	const now = await client.get<CanvasEntity>(path).then(read).catch((error: unknown) => {
		throw new ChangeError(`${lost ? describeError(lost) : 'NiFi accepted the change.'} Where it is now could not be read: ${describeError(error)}`, { cause: lost ?? error });
	});

	if (!isSame(now, moved.to)) throw new ChangeError(lost ? describeError(lost) : `NiFi accepted ${show(moved.to)}, but shows ${show(now)}.`, { cause: lost });

	return moved;
}

/** Somebody else changed it in between. NiFi 1.28 and 2.2 answer that with 400, not 409, so the text has to tell. */
const isOutdated = (error: unknown): boolean =>
	error instanceof NiFiError && (error.kind === 'conflict' || (error.status === 400 && /up-to-date revision/i.test(error.message)));
