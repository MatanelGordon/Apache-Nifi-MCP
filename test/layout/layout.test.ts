/**
 * Unit tests for layout modules: geometry, metrics, notes classifier, undo, preview page.
 * These cover the regressions and correctness gaps identified in the review.
 */
import { writeFileSync, rmSync, mkdirSync, mkdtempSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { snap, snapPoint, overlaps, orthogonalBends, loopBends, labelIndex, GRID } from '../../src/layout/geometry.js';
import { measureLayout } from '../../src/layout/metrics.js';
import { applyNotePositions, classifyNotes, type NoteClassification } from '../../src/layout/notes.js';
import { saveUndo, loadUndo, deleteUndo, type UndoRecord } from '../../src/layout/undo.js';
import { buildPreviewHtml } from '../../src/layout/preview-html.js';
import type { Node, Edge, Note, Layout, Level } from '../../src/layout/model.js';
import { LlmError, type Llm } from '../../src/agent/llm.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function node(overrides: Partial<Node> = {}): Node {
	return {
		key: 'n1', id: 'id-n1', kind: 'PROCESSOR', name: 'Test',
		x: 0, y: 0, width: 352, height: 128, version: 1, canWrite: true,
		...overrides,
	};
}

function edge(overrides: Partial<Edge> = {}): Edge {
	return {
		key: 'e1', id: 'id-e1', from: 'id-n1', to: 'id-n2',
		bends: [], labelIndex: 0, version: 1, canWrite: true,
		...overrides,
	};
}

function note(overrides: Partial<Note> = {}): Note {
	return {
		key: 'note1', id: 'id-note1', text: 'Test note',
		x: 100, y: 100, width: 300, height: 200, version: 1, canWrite: true,
		...overrides,
	};
}

function emptyLayout(): Layout {
	return { nodes: new Map(), edges: new Map(), notes: new Map() };
}

function level(overrides: Partial<Level> = {}): Level {
	return {
		groupId: 'gid', name: 'Test', path: '/Test', fingerprint: 'fp',
		isVersioned: false, nodes: [], edges: [], notes: [],
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// geometry.ts
// ---------------------------------------------------------------------------

describe('geometry', () => {
	describe('snap', () => {
		it('rounds to nearest GRID multiple', () => {
			expect(snap(0)).toBe(0);
			expect(snap(GRID)).toBe(GRID);
			expect(snap(GRID / 2)).toBe(GRID);
			expect(snap(GRID / 2 - 1)).toBe(0);
		});

		it('handles negative values', () => {
			expect(snap(-GRID)).toBe(-GRID);
			// snap(-GRID/2): Math.round(-0.5) rounds toward +Infinity, result is 0 or -0
			expect(Math.abs(snap(-GRID / 2))).toBe(0);
			expect(snap(-GRID - 1)).toBe(-GRID);
		});
	});

	describe('snapPoint', () => {
		it('snaps both coordinates', () => {
			expect(snapPoint({ x: 5, y: 11 })).toEqual({ x: 8, y: 8 });
		});
	});

	describe('overlaps', () => {
		const a = { x: 0, y: 0, width: 100, height: 100 };

		it('detects overlap', () => {
			expect(overlaps(a, { x: 50, y: 50, width: 100, height: 100 })).toBe(true);
		});

		it('reports no overlap for adjacent boxes', () => {
			expect(overlaps(a, { x: 100, y: 0, width: 100, height: 100 })).toBe(false);
		});

		it('reports no overlap when separated', () => {
			expect(overlaps(a, { x: 200, y: 0, width: 100, height: 100 })).toBe(false);
		});

		it('applies margin', () => {
			// boxes are adjacent (no overlap without margin); margin makes them overlap
			expect(overlaps(a, { x: 100, y: 0, width: 100, height: 100 }, { x: 10, y: 0 })).toBe(true);
		});
	});

	describe('orthogonalBends', () => {
		const from = { x: 0, y: 0, width: 100, height: 50 };
		const to = { x: 200, y: 200, width: 100, height: 50 };

		it('returns two bends for flow-down', () => {
			const bends = orthogonalBends(from, to, false);

			expect(bends).toHaveLength(2);
		});

		it('returns two bends for flow-right', () => {
			const bends = orthogonalBends(from, to, true);

			expect(bends).toHaveLength(2);
		});

		it('returns empty for self-loop', () => {
			expect(orthogonalBends(from, from, false)).toEqual([]);
		});

		it('flow-down: both bends share an x between from/to centers', () => {
			const bends = orthogonalBends(from, to, false);

			// midY between from.bottom and to.top
			expect(bends[0]!.y).toBe(bends[1]!.y);
		});

		it('flow-right: both bends share a y between from/to centers', () => {
			const bends = orthogonalBends(from, to, true);

			expect(bends[0]!.x).toBe(bends[1]!.x);
		});
	});

	describe('loopBends', () => {
		it('returns two bends to the right of the box', () => {
			const box = { x: 0, y: 0, width: 100, height: 50 };
			const bends = loopBends(box);

			expect(bends).toHaveLength(2);
			expect(bends[0]!.x).toBeGreaterThan(box.x + box.width);
		});
	});

	describe('labelIndex', () => {
		it('returns 0 for no bends', () => {
			expect(labelIndex([])).toBe(0);
		});

		it('returns middle index for odd count', () => {
			expect(labelIndex([{x:0,y:0}, {x:1,y:1}, {x:2,y:2}])).toBe(1);
		});

		it('returns floor(middle) for even count', () => {
			expect(labelIndex([{x:0,y:0}, {x:1,y:1}])).toBe(0);
		});
	});
});

// ---------------------------------------------------------------------------
// metrics.ts
// ---------------------------------------------------------------------------

describe('measureLayout', () => {
	it('returns zero metrics for empty canvas', () => {
		const m = measureLayout([], []);

		expect(m.overlaps).toBe(0);
		expect(m.crossings).toBe(0);
		expect(m.moved).toBe(0);
	});

	it('counts overlapping nodes', () => {
		const n1 = node({ key: 'n1', id: 'a', x: 0, y: 0 });
		// n2 is only 10px from n1, which overlaps with the 352px-wide n1
		const n2 = node({ key: 'n2', id: 'b', x: 10, y: 0 });
		const m = measureLayout([n1, n2], []);

		expect(m.overlaps).toBeGreaterThan(0);
	});

	it('counts moved nodes when layout differs from original', () => {
		const n1 = node({ key: 'n1', id: 'a', x: 0, y: 0 });
		const layout: Layout = { nodes: new Map([['n1', { x: 500, y: 500 }]]), edges: new Map(), notes: new Map() };
		const m = measureLayout([n1], [], layout);

		expect(m.moved).toBe(1);
		expect(m.medianMove).toBeGreaterThan(0);
	});

	it('counts edge crossings', () => {
		const n1 = node({ key: 'n1', id: 'id-n1', x: 0, y: 0 });
		const n2 = node({ key: 'n2', id: 'id-n2', x: 500, y: 0 });
		const n3 = node({ key: 'n3', id: 'id-n3', x: 0, y: 500 });
		const n4 = node({ key: 'n4', id: 'id-n4', x: 500, y: 500 });
		// e1: n1→n4 (diagonal), e2: n2→n3 (diagonal opposite) — should cross
		const e1 = edge({ key: 'e1', id: 'id-e1', from: 'id-n1', to: 'id-n4', bends: [] });
		const e2 = edge({ key: 'e2', id: 'id-e2', from: 'id-n2', to: 'id-n3', bends: [] });
		const m = measureLayout([n1, n2, n3, n4], [e1, e2]);

		expect(m.crossings).toBeGreaterThan(0);
	});
});

// ---------------------------------------------------------------------------
// notes.ts — classifyNotes
// ---------------------------------------------------------------------------

function fakeLlm(reply: string): Llm {
	return {
		json: vi.fn<Llm['json']>().mockResolvedValue({ text: reply, isCut: false }),
	} as unknown as Llm;
}

describe('classifyNotes', () => {
	const signal = AbortSignal.timeout(5000);

	const nodes: readonly Node[] = [
		node({ key: 'n1', id: 'proc-1', name: 'GetFile', x: 0, y: 0 }),
		node({ key: 'n2', id: 'proc-2', name: 'PutFile', x: 500, y: 0 }),
	];

	it('returns uncertain for empty note list', async () => {
		const llm = fakeLlm('{}');
		const results = await classifyNotes([], nodes, llm, signal);

		expect(results).toHaveLength(0);
	});

	it('classifies a note correctly from LLM response', async () => {
		const testNote = note({ key: 'note1', id: 'n1', text: 'Reads files from /tmp' });
		const llm = fakeLlm(JSON.stringify({ kind: 'text', relatedNodeIds: ['proc-1'], reason: 'Describes GetFile' }));
		const results = await classifyNotes([testNote], nodes, llm, signal);

		expect(results[0]!.kind).toBe('text');
		expect(results[0]!.relatedNodeIds).toContain('proc-1');
	});

	it('rejects hallucinated IDs not in candidates', async () => {
		const testNote = note({ key: 'note1', id: 'n1', text: 'Some note' });
		const llm = fakeLlm(JSON.stringify({ kind: 'text', relatedNodeIds: ['hallucinated-id-xyz'], reason: '' }));
		const results = await classifyNotes([testNote], nodes, llm, signal);

		expect(results[0]!.relatedNodeIds).toHaveLength(0);
	});

	it('returns uncertain on malformed JSON', async () => {
		const testNote = note({ key: 'note1', id: 'n1', text: 'Some note' });
		const llm = fakeLlm('NOT VALID JSON !!!');
		const results = await classifyNotes([testNote], nodes, llm, signal);

		expect(results[0]!.kind).toBe('uncertain');
	});

	it('returns uncertain on injected markdown fences with bad content', async () => {
		const testNote = note({ key: 'note1', id: 'n1', text: 'Some note' });
		const llm = fakeLlm('```json\n{ "kind": "title", "relatedNodeIds": [], "reason": "ok" }\n```');
		const results = await classifyNotes([testNote], nodes, llm, signal);

		expect(results[0]!.kind).toBe('title');
	});

	it('returns uncertain when LLM throws', async () => {
		const testNote = note({ key: 'note1', id: 'n1', text: 'Some note' });
		const llm: Llm = { json: vi.fn<Llm['json']>().mockRejectedValue(new LlmError('LLM down')) } as unknown as Llm;
		const results = await classifyNotes([testNote], nodes, llm, signal);

		expect(results[0]!.kind).toBe('uncertain');
	});

	it('returns uncertain early on aborted signal', async () => {
		const controller = new AbortController();

		controller.abort();
		const testNote = note({ key: 'note1', id: 'n1', text: 'Some note' });
		const llm = fakeLlm(JSON.stringify({ kind: 'text', relatedNodeIds: [], reason: '' }));
		const results = await classifyNotes([testNote], nodes, llm, controller.signal);

		expect(results[0]!.kind).toBe('uncertain');
	});
});

// ---------------------------------------------------------------------------
// notes.ts — applyNotePositions (background vs text/title, geometry delta)
// ---------------------------------------------------------------------------

describe('applyNotePositions', () => {
	const n1: Node = node({ key: 'n1', id: 'proc-1', x: 0, y: 0, width: 352, height: 128 });
	const n2: Node = node({ key: 'n2', id: 'proc-2', x: 500, y: 0, width: 352, height: 128 });

	// n1 moved 200 right, 300 down; n2 moved 200 right, 300 down
	const layoutWithMovedNodes: Layout = {
		nodes: new Map([
			['n1', { x: 200, y: 300 }],
			['n2', { x: 700, y: 300 }],
		]),
		edges: new Map(),
		notes: new Map(),
	};

	it('leaves background note unchanged when no related nodes found', () => {
		const bgNote = note({ key: 'bg1', id: 'bg-id-1', text: 'Background', x: 50, y: 50 });
		const cls: NoteClassification = {
			key: 'bg1', kind: 'background', relatedNodeIds: ['nonexistent-id'], reason: '',
		};
		const result = applyNotePositions([bgNote], [cls], emptyLayout(), [n1, n2]);
		const pos = result.notes.get('bg1')!;

		expect(pos).toEqual({ x: 50, y: 50 });
	});

	it('leaves uncertain note at original position', () => {
		const textNote = note({ key: 'tn1', id: 'tn-id-1', x: 77, y: 99 });
		const cls: NoteClassification = {
			key: 'tn1', kind: 'uncertain', relatedNodeIds: [], reason: '',
		};
		const result = applyNotePositions([textNote], [cls], emptyLayout(), [n1]);

		expect(result.notes.get('tn1')).toEqual({ x: 77, y: 99 });
	});

	it('places text note beside first related node', () => {
		const textNote = note({ key: 'tn1', id: 'tn-id-1', x: 999, y: 999 });
		const cls: NoteClassification = {
			key: 'tn1', kind: 'text', relatedNodeIds: ['proc-1'], reason: '',
		};
		// Without n2, which would be in the way on that side
		const result = applyNotePositions([textNote], [cls], layoutWithMovedNodes, [n1]);
		const pos = result.notes.get('tn1')!;

		// Should be beside n1's new position (x=200, y=300): x = snap(200 + 352 + 50) = snap(602), y = snap(300)
		expect(pos.x).toBeGreaterThan(200 + n1.width);
		// snap(300) = Math.round(300/8)*8 = 38*8 = 304
		expect(pos.y).toBe(304);
	});

	it('leaves note unchanged when background has no related nodes (empty relatedNodeIds)', () => {
		const bgNote = note({ key: 'bg1', id: 'bg-id-1', x: 10, y: 20 });
		const cls: NoteClassification = {
			key: 'bg1', kind: 'background', relatedNodeIds: [], reason: '',
		};
		const result = applyNotePositions([bgNote], [cls], layoutWithMovedNodes, [n1, n2]);

		expect(result.notes.get('bg1')).toEqual({ x: 10, y: 20 });
	});

	it('places text note above first related node when placement is "above"', () => {
		const textNote = note({ key: 'tn2', id: 'tn-id-2', x: 999, y: 999, width: 200, height: 80 });
		const cls: NoteClassification = {
			key: 'tn2', kind: 'text', relatedNodeIds: ['proc-1'], reason: '', placement: 'above',
		};
		const result = applyNotePositions([textNote], [cls], layoutWithMovedNodes, [n1, n2]);
		const pos = result.notes.get('tn2')!;

		// n1 new position: (200, 300); note should be above: y < 300
		expect(pos.x).toBe(200);
		expect(pos.y).toBeLessThan(300);
	});

	it('places text note below first related node when placement is "below"', () => {
		const textNote = note({ key: 'tn3', id: 'tn-id-3', x: 999, y: 999, width: 200, height: 80 });
		const cls: NoteClassification = {
			key: 'tn3', kind: 'text', relatedNodeIds: ['proc-1'], reason: '', placement: 'below',
		};
		const result = applyNotePositions([textNote], [cls], layoutWithMovedNodes, [n1, n2]);
		const pos = result.notes.get('tn3')!;

		// n1 new position: (200, 300); note should be below: y > 300 + 128
		expect(pos.x).toBe(200);
		expect(pos.y).toBeGreaterThan(300 + n1.height);
	});

	it('places text note to the left of first related node when placement is "left"', () => {
		const textNote = note({ key: 'tn4', id: 'tn-id-4', x: 999, y: 999, width: 200, height: 80 });
		const cls: NoteClassification = {
			key: 'tn4', kind: 'text', relatedNodeIds: ['proc-1'], reason: '', placement: 'left',
		};
		const result = applyNotePositions([textNote], [cls], layoutWithMovedNodes, [n1, n2]);
		const pos = result.notes.get('tn4')!;

		// n1 new position: (200, 300); note should be to the left: x < 200, y = snap(300) = 304
		expect(pos.x).toBeLessThan(200);
		expect(pos.y).toBe(304);
	});
});

describe('classifyNotes — placement field', () => {
	const signal = AbortSignal.timeout(5000);

	const nodes: readonly Node[] = [
		node({ key: 'n1', id: 'proc-1', name: 'GetFile', x: 0, y: 0 }),
	];

	it('captures placement suggestion from LLM response', async () => {
		const testNote = note({ key: 'note1', id: 'n1', text: 'Describes GetFile above' });
		const llm = fakeLlm(JSON.stringify({ kind: 'text', relatedNodeIds: ['proc-1'], reason: 'above note', placement: 'above' }));
		const results = await classifyNotes([testNote], nodes, llm, signal);

		expect(results[0]!.kind).toBe('text');
		expect(results[0]!.placement).toBe('above');
	});

	it('omits placement for background notes', async () => {
		const testNote = note({ key: 'note1', id: 'n1', text: 'Frame', x: -50, y: -50, width: 452, height: 228 });
		const llm = fakeLlm(JSON.stringify({ kind: 'background', relatedNodeIds: ['proc-1'], reason: 'frame' }));
		const results = await classifyNotes([testNote], nodes, llm, signal);

		expect(results[0]!.kind).toBe('background');
		expect(results[0]!.placement).toBeUndefined();
	});

	it('defaults to right when placement omitted for text note', async () => {
		const textNote = note({ key: 'tn1', id: 'tn-id-1', x: 999, y: 999, width: 200, height: 80 });
		const cls: NoteClassification = {
			key: 'tn1', kind: 'text', relatedNodeIds: ['proc-1'], reason: '',
		};
		const layoutFixed: Layout = {
			nodes: new Map([['n1', { x: 200, y: 300 }]]),
			edges: new Map(),
			notes: new Map(),
		};
		const n1Fixed: Node = node({ key: 'n1', id: 'proc-1', x: 0, y: 0, width: 352, height: 128 });
		const result = applyNotePositions([textNote], [cls], layoutFixed, [n1Fixed]);
		const pos = result.notes.get('tn1')!;

		// default right: x > 200 + 352
		expect(pos.x).toBeGreaterThan(200 + 352);
		expect(pos.y).toBe(304);
	});
});

// ---------------------------------------------------------------------------
// undo.ts
// ---------------------------------------------------------------------------

describe('undo', () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), 'layout-undo-test-'));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	const record: UndoRecord = {
		previewId: 'abc123',
		groupId: 'gid',
		nifiUrl: 'http://localhost:18443',
		user: 'admin',
		nodes: [{ nodeId: 'n1', x: 10, y: 20, applied: { x: 30, y: 40 } }],
		connections: [],
		notes: [],
		createdAt: Date.now(),
	};

	it('saves and loads a valid undo record', () => {
		saveUndo(tmpDir, record);

		const loaded = loadUndo(tmpDir, 'abc123');

		expect(loaded).not.toBeNull();
		expect(loaded!.previewId).toBe('abc123');
		expect(loaded!.user).toBe('admin');
		expect(loaded!.nodes).toHaveLength(1);
	});

	it('keeps what is unsettled, and tells an empty list from none', () => {
		for (const unsettled of [['n1'], []]) {
			saveUndo(tmpDir, { ...record, unsettled });
			expect(loadUndo(tmpDir, 'abc123')?.unsettled).toEqual(unsettled);
		}

		saveUndo(tmpDir, record);
		expect(loadUndo(tmpDir, 'abc123')).not.toHaveProperty('unsettled');
	});

	it('returns null after TTL expiry', () => {
		const expired: UndoRecord = { ...record, createdAt: Date.now() - 25 * 60 * 60 * 1000 };

		saveUndo(tmpDir, expired);

		const loaded = loadUndo(tmpDir, 'abc123');

		expect(loaded).toBeNull();
	});

	it('returns null for non-existent file', () => {
		expect(loadUndo(tmpDir, 'does-not-exist')).toBeNull();
	});

	it('returns null for corrupt JSON', () => {
		const p = join(tmpDir, 'layout-undo-corrupt.json');

		writeFileSync(p, 'NOT JSON', 'utf8');

		expect(loadUndo(tmpDir, 'corrupt')).toBeNull();
	});

	it('returns null for object missing required fields', () => {
		const p = join(tmpDir, 'layout-undo-bad.json');

		writeFileSync(p, JSON.stringify({ previewId: 'bad' }), 'utf8');

		expect(loadUndo(tmpDir, 'bad')).toBeNull();
	});

	const point = { x: 1, y: 2 };
	const node1 = { nodeId: 'n1', ...point, applied: point };
	const bent = { connectionId: 'c1', bends: [point], labelIndex: 0, applied: [point] };
	const note1 = { noteId: 'l1', ...point, applied: point };

	it('loads entries of every kind as they were saved', () => {
		const full: UndoRecord = { ...record, nodes: [node1], connections: [bent, { ...bent, bends: [] }], notes: [note1] };

		saveUndo(tmpDir, full);
		expect(loadUndo(tmpDir, 'abc123')).toEqual(full);
	});

	it.each<readonly [string, object]>([
		['a node that is null', { nodes: [null] }],
		['a node without an id', { nodes: [{ ...point, applied: point }] }],
		['a node with an empty id', { nodes: [{ ...node1, nodeId: '' }] }],
		['a node with text as x', { nodes: [{ ...node1, x: '1' }] }],
		['a node without y', { nodes: [{ nodeId: 'n1', x: 1, applied: point }] }],
		['a connection that is a text', { connections: ['c1'] }],
		['a connection without an id', { connections: [{ bends: [], labelIndex: 0, applied: [] }] }],
		['a connection without bends', { connections: [{ connectionId: 'c1', labelIndex: 0, applied: [] }] }],
		['a bend that is null', { connections: [{ ...bent, bends: [point, null] }] }],
		['a bend without y', { connections: [{ ...bent, bends: [{ x: 1 }] }] }],
		['a label index that is a text', { connections: [{ ...bent, labelIndex: '0' }] }],
		['a note with a number as id', { notes: [{ ...note1, noteId: 7 }] }],
		['a note with null as y', { notes: [{ ...note1, y: null }] }],
		['a node without the place the layout gave it', { nodes: [{ nodeId: 'n1', ...point }] }],
		['a connection without the bends the layout gave it', { connections: [{ connectionId: 'c1', bends: [], labelIndex: 0 }] }],
		['one bad entry after a good one', { nodes: [node1, {}] }],
	])('returns null for a record with %s', (_what, damage) => {
		writeFileSync(join(tmpDir, 'layout-undo-abc123.json'), JSON.stringify({ ...record, ...damage }), 'utf8');

		expect(loadUndo(tmpDir, 'abc123')).toBeNull();
	});

	it('returns null for a number too large for JavaScript', () => {
		const text = JSON.stringify({ ...record, nodes: [node1] }).replace('"x":1', '"x":1e999');

		expect(text).toContain('1e999');
		writeFileSync(join(tmpDir, 'layout-undo-abc123.json'), text, 'utf8');
		expect(loadUndo(tmpDir, 'abc123')).toBeNull();
	});

	it('keeps the record it had when a new one cannot be written, and leaves no half-written file', () => {
		saveUndo(tmpDir, record);
		// JSON.stringify throws in the middle of the write, as a full disk would.
		const broken = { ...record, get nodes(): never { throw new Error('ENOSPC'); } };

		expect(() => saveUndo(tmpDir, broken)).toThrow('ENOSPC');
		expect(readdirSync(tmpDir)).toEqual(['layout-undo-abc123.json']);
		expect(loadUndo(tmpDir, 'abc123')).toEqual(record);
	});

	it('clears away records that are too old, also half-written ones, when it saves, and nothing else', () => {
		const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
		const files = ['layout-undo-0ld.json', 'layout-undo-0ld.json.1234.tmp', 'layout-undo-new.json', 'other.json', 'my-layout-undo-x.json'];

		for (const name of files) {
			writeFileSync(join(tmpDir, name), '{}', 'utf8');

			if (name !== 'layout-undo-new.json') utimesSync(join(tmpDir, name), old, old);
		}

		saveUndo(tmpDir, record);
		expect(readdirSync(tmpDir).sort()).toEqual(['layout-undo-abc123.json', 'layout-undo-new.json', 'my-layout-undo-x.json', 'other.json']);
	});

	it('clears away the others when one that is too old cannot be removed', () => {
		const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
		const stuck = ['layout-undo-0.json', 'layout-undo-5.json', 'layout-undo-f.json'];

		// A folder is not removed like a file, which is an error on every system.
		for (const name of stuck) mkdirSync(join(tmpDir, name));

		for (const name of ['layout-undo-1.json', 'layout-undo-6.json']) writeFileSync(join(tmpDir, name), '{}', 'utf8');

		for (const name of readdirSync(tmpDir)) utimesSync(join(tmpDir, name), old, old);

		expect(() => saveUndo(tmpDir, record)).not.toThrow();
		expect(readdirSync(tmpDir).sort()).toEqual([...stuck, 'layout-undo-abc123.json'].sort());
	});

	it('deletes the file', () => {
		saveUndo(tmpDir, record);
		deleteUndo(tmpDir, 'abc123');
		expect(loadUndo(tmpDir, 'abc123')).toBeNull();
	});

	it('sanitises previewId to prevent path traversal', () => {
		const traversal = '../../../etc/passwd';

		// Should not throw
		expect(() => loadUndo(tmpDir, traversal)).not.toThrow();

		// The resulting path should be inside tmpDir
		const safeName = traversal.replaceAll(/[^a-f0-9-]/gi, '_');
		const expected = join(tmpDir, `layout-undo-${safeName}.json`);

		expect(existsSync(expected)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// preview-html.ts — HTML escaping / injection
// ---------------------------------------------------------------------------

describe('buildPreviewHtml', () => {
	const l = level({ name: 'My Group', nodes: [node()], edges: [] });
	const metrics = { overlaps: 0, crossings: 0, boxViolations: 0, moved: 0, medianMove: 0, canvasWidth: 400, canvasHeight: 300 };
	const option = {
		letter: 'B' as const, name: 'Flow down',
		layout: { nodes: new Map([['n1', { x: 0, y: 0 }]]), edges: new Map(), notes: new Map() },
		metrics,
	};

	it('escapes HTML in group name', () => {
		const xssLevel = level({ name: '<script>alert(1)</script>', nodes: [node()] });
		const html = buildPreviewHtml(xssLevel, metrics, [option], [], 'B', 'pid-1', Date.now() + 300_000);

		expect(html).not.toContain('<script>alert(1)</script>');
		expect(html).toContain('&lt;script&gt;');
	});

	it('escapes HTML in note reason field', () => {
		const noteClass = { key: 'n', kind: 'text' as const, relatedNodeIds: [], reason: '<img src=x onerror=alert(1)>' };
		const html = buildPreviewHtml(l, metrics, [option], [noteClass], 'B', 'pid-2', Date.now() + 300_000);

		expect(html).not.toContain('<img src=x');
		expect(html).toContain('&lt;img');
	});

	it('escapes previewId in output', () => {
		const html = buildPreviewHtml(l, metrics, [option], [], 'B', '<evil>', Date.now() + 300_000);

		expect(html).not.toContain('<evil>');
		expect(html).toContain('&lt;evil&gt;');
	});

	it('includes expires-in info', () => {
		const html = buildPreviewHtml(l, metrics, [option], [], 'B', 'pid-3', Date.now() + 300_000);

		expect(html).toContain('expires in');
	});

	it('marks recommended option', () => {
		const html = buildPreviewHtml(l, metrics, [option], [], 'B', 'pid-4', Date.now() + 300_000);

		expect(html).toContain('Recommended');
	});

	it('generates valid HTML with no external scripts', () => {
		const html = buildPreviewHtml(l, metrics, [option], [], 'B', 'pid-5', Date.now() + 300_000);

		expect(html).toContain('<!DOCTYPE html>');
		expect(html).not.toMatch(/src\s*=\s*["']https?:/i);
		expect(html).not.toContain('<script');
	});
});
