/**
 * Undo support: the old places and bend points of everything a layout moves, so that "original" can
 * restore them. Only component IDs and positions are stored; no secrets.
 *
 * The whole record is on disk before the first move, so a crash in the middle of a run cannot lose it.
 * Each entry also holds the place the layout gives the component. So an undo can tell what still is where
 * the layout put it from what never moved, and from what somebody has moved since.
 * Files are kept for 24 hours and named by preview ID. Older ones go at the next save or start.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Point } from 'nifi-analyzer';
import { z } from 'zod';

const UNDO_TTL_MS = 24 * 60 * 60 * 1000;

/** The old place, and the one the layout gives it. */
export interface UndoEntry {
	readonly nodeId: string;
	readonly x: number;
	readonly y: number;
	readonly applied: Point;
}

export interface UndoBendEntry {
	readonly connectionId: string;
	readonly bends: readonly Point[];
	readonly labelIndex: number;
	readonly applied: readonly Point[];
}

export interface NoteUndoEntry {
	readonly noteId: string;
	readonly x: number;
	readonly y: number;
	readonly applied: Point;
}

export interface UndoEntries {
	readonly nodes: readonly UndoEntry[];
	readonly connections: readonly UndoBendEntry[];
	readonly notes: readonly NoteUndoEntry[];
}

/** What an undo starts from. */
export interface UndoPlan extends UndoEntries {
	/**
	 * Ids of what NiFi may still move by a request that got no clear answer, although it is in its old place now.
	 * Without the list, nothing is known about the run, as after a crash: then it can be any of them.
	 */
	readonly unsettled?: readonly string[] | undefined;
}

export interface UndoRecord extends UndoPlan {
	readonly previewId: string;
	readonly groupId: string;
	readonly nifiUrl: string;
	readonly user: string;
	readonly createdAt: number;
}

export const countEntries = ({ nodes, connections, notes }: UndoEntries): number => nodes.length + connections.length + notes.length;

/** Where the records are. */
export interface UndoFolder {
	readonly dir: string;
	/** False when it goes with the program, and every undo with it. */
	readonly isLasting: boolean;
}

export interface UndoStore {
	isLasting(): boolean;
	/** Throws when the record is not safely on disk. One that was there before is then still whole. */
	save(record: UndoRecord): void;
	/** Null when there is none, or when it is too old or damaged. */
	load(previewId: string): UndoRecord | null;
	remove(previewId: string): void;
}

export const createUndoStore = (folder: () => UndoFolder): UndoStore => ({
	isLasting: () => folder().isLasting,
	save: record => saveUndo(folder().dir, record),
	load: previewId => loadUndo(folder().dir, previewId),
	remove: previewId => deleteUndo(folder().dir, previewId),
});

function undoPath(dataDir: string, previewId: string): string {
	// Sanitise the preview ID: only allow hex characters and hyphens (UUID format)
	const safe = previewId.replaceAll(/[^a-f0-9-]/gi, '_');

	return path.join(dataDir, `layout-undo-${safe}.json`);
}

/** Writes to a file of its own first. Renaming it is one step, so nobody ever finds half a record. */
export function saveUndo(dataDir: string, record: UndoRecord): void {
	const target = undoPath(dataDir, record.previewId);
	const unfinished = `${target}.${randomUUID()}.tmp`;

	try {
		// Only for this user, because it has an address and a username.
		const file = openSync(unfinished, 'wx', 0o600);

		try {
			writeFileSync(file, JSON.stringify(record), 'utf8');
			// A full disk may show only here, and a power failure must not leave an empty file behind.
			fsyncSync(file);
		} finally {
			closeSync(file);
		}

		renameSync(unfinished, target);
		syncFolder(dataDir);
	} catch (error) {
		rmSync(unfinished, { force: true });
		throw error;
	}

	removeExpiredUndo(dataDir);
}

const OWN_FILE = /^layout-undo-[\w-]+\.json(?:\.[\w-]+\.tmp)?$/;

/**
 * Nobody asks for most records again, and the folder may be one that is never cleared. So this runs at each
 * save, and at start for when no other layout is applied. A folder that does not exist has none.
 */
export function removeExpiredUndo(dir: string): void {
	for (const name of undoFilesIn(dir)) {
		const file = path.join(dir, name);

		try {
			if (Date.now() - statSync(file).mtimeMs > UNDO_TTL_MS) rmSync(file, { force: true });
		} catch {
			// Another process may have been faster, or has it open. The others still go, and the next time tries again.
		}
	}
}

function undoFilesIn(dir: string): readonly string[] {
	try {
		return readdirSync(dir).filter(file => OWN_FILE.test(file));
	} catch {
		return [];
	}
}

/** Makes the new name last through a power failure too. Windows cannot open a folder for this, and some file systems refuse it. */
function syncFolder(dir: string): void {
	if (process.platform === 'win32') return;

	const folder = openSync(dir, 'r');

	try {
		fsyncSync(folder);
	} catch (error) {
		const isRefused = error instanceof Error && 'code' in error && (error.code === 'EINVAL' || error.code === 'ENOTSUP');

		if (!isRefused) throw error;
	} finally {
		closeSync(folder);
	}
}

const id = z.string().min(1);
const point = { x: z.number(), y: z.number() };
const place = z.object(point);

/** One damaged entry makes the whole record unusable: half an undo would leave the canvas in a state nobody chose. */
const undoRecord: z.ZodType<UndoRecord> = z.object({
	previewId: z.string(),
	groupId: z.string(),
	nifiUrl: z.string(),
	user: z.string(),
	nodes: z.array(z.object({ nodeId: id, ...point, applied: place })),
	connections: z.array(z.object({ connectionId: id, bends: z.array(place), labelIndex: z.number(), applied: z.array(place) })),
	notes: z.array(z.object({ noteId: id, ...point, applied: place })),
	unsettled: z.array(id).optional(),
	createdAt: z.number(),
});

export function loadUndo(dataDir: string, previewId: string): UndoRecord | null {
	try {
		const text = readFileSync(undoPath(dataDir, previewId), 'utf8');
		const record = undoRecord.parse(JSON.parse(text));

		if (Date.now() - record.createdAt > UNDO_TTL_MS) {
			deleteUndo(dataDir, previewId);

			return null;
		}

		return record;
	} catch {
		// Missing, not JSON, or damaged
		return null;
	}
}

export function deleteUndo(dataDir: string, previewId: string): void {
	try {
		rmSync(undoPath(dataDir, previewId), { force: true });
	} catch {
		// It is no longer needed, and ends with its time.
	}
}
