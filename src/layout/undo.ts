/**
 * Undo support: stores positions and bend points on disk before a layout apply so that
 * "original" can restore them. Only component IDs and positions are stored; no secrets.
 * Files are kept for 24 hours and named by preview ID.
 */
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Point } from 'nifi-analyzer';
import { z } from 'zod';

const UNDO_TTL_MS = 24 * 60 * 60 * 1000;

export interface UndoEntry {
	readonly nodeId: string;
	readonly x: number;
	readonly y: number;
}

export interface UndoBendEntry {
	readonly connectionId: string;
	readonly bends: readonly Point[];
	readonly labelIndex: number;
}

export interface NoteUndoEntry {
	readonly noteId: string;
	readonly x: number;
	readonly y: number;
}

export interface UndoRecord {
	readonly previewId: string;
	readonly groupId: string;
	readonly nifiUrl: string;
	readonly user: string;
	readonly nodes: readonly UndoEntry[];
	readonly connections: readonly UndoBendEntry[];
	readonly notes: readonly NoteUndoEntry[];
	readonly createdAt: number;
}

function undoPath(dataDir: string, previewId: string): string {
	// Sanitise the preview ID: only allow hex characters and hyphens (UUID format)
	const safe = previewId.replaceAll(/[^a-f0-9-]/gi, '_');

	return path.join(dataDir, `layout-undo-${safe}.json`);
}

export function saveUndo(dataDir: string, record: UndoRecord): void {
	writeFileSync(undoPath(dataDir, record.previewId), JSON.stringify(record), 'utf8');
}

const id = z.string().min(1);
const point = { x: z.number(), y: z.number() };

/** One damaged entry makes the whole record unusable: half an undo would leave the canvas in a state nobody chose. */
const undoRecord: z.ZodType<UndoRecord> = z.object({
	previewId: z.string(),
	groupId: z.string(),
	nifiUrl: z.string(),
	user: z.string(),
	nodes: z.array(z.object({ nodeId: id, ...point })),
	connections: z.array(z.object({ connectionId: id, bends: z.array(z.object(point)), labelIndex: z.number() })),
	notes: z.array(z.object({ noteId: id, ...point })),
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
		unlinkSync(undoPath(dataDir, previewId));
	} catch {
		// Already gone
	}
}
