/**
 * Where things are on a canvas: one request per component, because NiFi has no way to move several
 * at once. Each carries the component's latest revision and is read back afterwards. NiFi takes a new
 * position while a component runs.
 *
 * A request can reach NiFi long after its answer was given up on. NiFi takes a revision as the latest when the version
 * fits, or when the client id is that of the latest change, whatever the version is. So each request here has a client id
 * of its own: then any later change makes NiFi refuse it.
 */
import { randomUUID } from 'node:crypto';
import { describeError, NiFiError, type NiFiClient, type Point } from 'nifi-analyzer';
import { ChangeError } from '../changes/resolve.js';
import { change, type RevisionedEntity } from './revision.js';
import { isNoRefusal } from './writes.js';

export type MovableKind = 'PROCESSOR' | 'PROCESS_GROUP' | 'INPUT_PORT' | 'OUTPUT_PORT' | 'FUNNEL' | 'LABEL';
export interface Movable { readonly kind: MovableKind; readonly id: string }

const RESOURCE: Readonly<Record<MovableKind, string>> = {
	PROCESSOR: 'processors', PROCESS_GROUP: 'process-groups', INPUT_PORT: 'input-ports', OUTPUT_PORT: 'output-ports', FUNNEL: 'funnels', LABEL: 'labels',
};

/** NiFi takes any number. Further out than this nobody would find the component again. */
export const COORDINATE_LIMIT = 1_000_000;

/** NiFi takes any number of bends for a connection. `move_components` takes at most this many. */
export const MAX_BENDS = 50;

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

/**
 * Moves one component and reads it back. Fails when it does not show the new position, and before any change when it is not at `expected`.
 * When `expected` is the new position itself, it is written there again, and success means that no request sent before can still move it.
 */
export function moveComponent(client: NiFiClient, { kind, id }: Movable, position: Goal<Point>, expected?: Point): Promise<Moved<Point>> {
	return edit(client, `/${RESOURCE[kind]}/${encodeURIComponent(id)}`, {
		read: entity => toPoint(entity.position),
		next: from => checkPoint(typeof position === 'function' ? position(from) : position),
		body: to => ({ id, position: { x: to.x, y: to.y } }),
		isSame: isSamePoint, show: showPoint, expected,
	});
}

/** Gives a connection these bend points, in order from its source. None makes it straight. With `expected`, as in `moveComponent`. */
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
const versionOf = ({ revision }: CanvasEntity): number => revision?.version ?? 0;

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
	/** `sentWith` is the version of the revision that was sent, or null when nothing was. */
	const attempt = async (): Promise<Moved<T> & { readonly lost: unknown; readonly sentWith: number | null }> => {
		const entity = await client.get<CanvasEntity>(path);
		const from = read(entity);
		const to = goalFor(from);
		const version = versionOf(entity);
		const isThere = isSame(from, to);
		const isWrittenAgain = isThere && expected !== undefined && isSame(expected, to);

		if (isThere && !isWrittenAgain) return { from, to, changed: false, lost: null, sentWith: null };

		if (expected !== undefined && !isSame(from, expected)) throw new ChangeError(changedSince(from));

		try {
			await change(client.put(path, { revision: { version, clientId: randomUUID() }, component: body(to) }));

			return { from, to, changed: !isThere, lost: null, sentWith: version };
		} catch (error) {
			// It may have moved all the same. What NiFi shows now tells.
			if (isNoRefusal(error)) return { from, to, changed: !isThere, lost: error, sentWith: version };

			throw error;
		}
	};
	const { lost, sentWith, ...moved } = await attempt().catch((error: unknown) => {
		if (!isOutdated(error)) throw error;

		return attempt();
	});

	if (sentWith === null) return moved;

	// The cause tells a caller in code that trying again may help. It is safe: the goal is the same, `expected` is checked again,
	// and once a try is taken, NiFi refuses the others.
	const { now, version } = await client.get<CanvasEntity>(path).then(entity => ({ now: read(entity), version: versionOf(entity) })).catch((error: unknown) => {
		throw new ChangeError(`${lost ? describeError(lost) : 'NiFi accepted the change.'} Where it is now could not be read: ${describeError(error)}`, { cause: lost ?? error });
	});

	if (!isSame(now, moved.to)) throw new ChangeError(lost ? describeError(lost) : `NiFi accepted ${show(moved.to)}, but shows ${show(now)}.`, { cause: lost });

	// It was there before, so its place says nothing. Only a newer revision shows that NiFi took this write, or another one since.
	if (!moved.changed && version <= sentWith) throw new ChangeError(lost ? describeError(lost) : 'NiFi accepted the change, but shows no newer revision.', { cause: lost });

	return moved;
}

/** Somebody else changed it in between. NiFi 1.28 and 2.2 answer that with 400, not 409, so the text has to tell. */
const isOutdated = (error: unknown): boolean =>
	error instanceof NiFiError && (error.kind === 'conflict' || (error.status === 400 && /up-to-date revision/i.test(error.message)));
