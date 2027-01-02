/** What the undo of a layout survives, and what it leaves alone, as an AI client sees it. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { createServices } from '../../src/mcp/services.js';
import { lastingUndoFolder } from '../../src/mcp/undo-folder.js';
import { setUpLayoutTools } from '../support/layout-tools.js';
import { testConfig } from '../support/mcp.js';

const resources = useResources();

afterEach(() => { vi.restoreAllMocks(); });

async function setUp() {
	const tools = await setUpLayoutTools(resources);
	const { nifi, ids, services } = tools;
	const { processors } = nifi.flow;
	const placeOf = (id: string) => {
		const { x, y } = processors.get(id)!;

		return { x, y };
	};

	return {
		...tools, placeOf,
		undoFile: (id: string) => join(services.config.dataDir, `layout-undo-${id}.json`),
		/** Somebody else, in NiFi itself. */
		moveByHand(id: string, x: number, y: number) {
			const processor = processors.get(id)!;

			processors.set(id, { ...processor, x, y, revision: processor.revision + 1 });
		},
		everything: () => ({ slow: placeOf(ids.slowId), audit: placeOf(ids.auditId), port: [nifi.flow.ports.get(ids.ordersInId)!.x, nifi.flow.ports.get(ids.ordersInId)!.y], bends: nifi.bendsOf(ids.toSlowId) }),
	};
}

const entriesIn = (file: string): number => {
	const { nodes, connections, notes } = JSON.parse(readFileSync(file, 'utf8')) as Readonly<Record<'nodes' | 'connections' | 'notes', readonly unknown[]>>;

	return nodes.length + connections.length + notes.length;
};

describe('the undo record of a layout', () => {
	it('is complete on disk before the first component moves, and then holds what moved', async () => {
		const { preview, apply, nifi, undoFile, services } = await setUp();
		const { id } = await preview();

		nifi.fail({ method: 'PUT', path: /./, delayMs: 200 });
		const running = apply(id, 'B');

		await vi.waitFor(() => expect(nifi.changes).toHaveLength(1), { timeout: 5000 });
		expect(existsSync(undoFile(id))).toBe(true);
		const planned = entriesIn(undoFile(id));

		expect(await running).toMatchObject({ isError: false });
		expect(nifi.changes.length).toBeGreaterThan(1);
		expect(planned).toBe(nifi.changes.length);
		expect(entriesIn(undoFile(id))).toBe(planned);
		// No half-written file is left beside it.
		expect(readdirSync(services.config.dataDir).filter(name => name.startsWith('layout-undo'))).toEqual([`layout-undo-${id}.json`]);
	});

	it('is needed for a start: without it nothing moves, and the preview can be used once there is room', async () => {
		const { preview, apply, nifi, services } = await setUp();
		const { id } = await preview();

		vi.spyOn(console, 'error').mockImplementation(() => {});
		rmSync(services.config.dataDir, { recursive: true, force: true });
		const refused = await apply(id, 'B');

		expect(nifi.changes).toEqual([]);
		expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(/undo.*could not be saved.*Nothing was moved/is) });
		mkdirSync(services.config.dataDir);
		expect(await apply(id, 'B')).toMatchObject({ isError: false });
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
	});

	it('goes away when nothing moved after all', async () => {
		const { preview, apply, nifi, undoFile } = await setUp();
		const { id } = await preview();

		nifi.fail({ method: 'PUT', path: /./, status: 403, body: 'No.' });
		expect(await apply(id, 'B')).toMatchObject({ isError: true });
		expect(existsSync(undoFile(id))).toBe(false);
	});

	it('stays as planned when it cannot be written again after the run, and the answer still lists every move', async () => {
		const { preview, apply, nifi, ids, services, everything } = await setUp();
		const before = everything();
		const { id } = await preview();
		const { save } = services.undo;
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});

		vi.spyOn(services.undo, 'save').mockImplementationOnce(save).mockImplementationOnce(() => { throw new Error('ENOSPC: no space left on device'); });
		nifi.fail({ method: 'PUT', path: new RegExp(`/${ids.auditId}$`), status: 403, body: 'No.' });
		const stopped = await apply(id, 'B');

		expect(stopped).toMatchObject({ isError: true, text: expect.stringMatching(/^- Moved /m) });
		expect(stopped.text).toContain('option "original"');
		expect(log).toHaveBeenCalled();
		nifi.recover();
		// It also holds what never moved. That is in its old place, so it takes no change.
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(everything()).toMatchObject({ slow: before.slow, audit: before.audit });
	});
});

describe('a move that NiFi made but answered with an error', () => {
	it.each([500, 503])('is listed and undone after a %i', async status => {
		const { preview, apply, nifi, ids, everything, undoFile } = await setUp();
		const before = everything();
		const { id } = await preview();

		nifi.breakAnswers(ids.slowId, status);
		const applied = await apply(id, 'B');

		expect(everything().slow).not.toEqual(before.slow);
		expect(applied).toMatchObject({ isError: false, text: expect.stringMatching(/^- Moved processor “Slow enrich”/m) });
		expect(entriesIn(undoFile(id))).toBe(new Set(nifi.changes).size);
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
	});

	it('is undone as well when NiFi refuses what comes next', async () => {
		const { preview, apply, nifi, ids, everything } = await setUp();
		const before = everything();
		const { id } = await preview();

		nifi.breakAnswers(ids.slowId, 503);
		nifi.fail({ method: 'PUT', path: new RegExp(`/(?:${ids.auditId}|${ids.ordersInId})$`), status: 403, body: 'No.' });
		const stopped = await apply(id, 'B');

		expect(stopped).toMatchObject({ isError: true });
		expect(stopped.text).not.toContain('Nothing was moved');
		nifi.recover();
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
	});

	it('leaves the whole record and says that it is not known, when NiFi keeps failing', async () => {
		const { preview, apply, nifi, undoFile, everything } = await setUp();
		const before = everything();
		const { id } = await preview();

		nifi.fail({ method: 'PUT', path: /./, status: 503, body: 'Busy.' });
		const stopped = await apply(id, 'B');

		expect(stopped.isError).toBe(true);
		expect(stopped.text).not.toMatch(/Nothing was (?:moved|changed)|was not moved:|Moved 0/);
		expect(stopped.text).toMatch(/^NiFi may have moved it all the same/m);
		expect(stopped.text).toContain('option "original"');
		const kept = entriesIn(undoFile(id));

		nifi.recover();
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
		// Everything that was planned, and not only the one that was tried.
		const whole = await preview();

		await apply(whole.id, 'B');
		expect(kept).toBe(entriesIn(undoFile(whole.id)));
		expect(kept).toBeGreaterThan(1);
	});
});

describe('a move that reaches NiFi only after the undo', () => {
	it('no longer changes anything when the undo found the component in its old place', async () => {
		const { preview, apply, nifi, ids, everything, undoFile } = await setUp();
		const before = everything();
		const { id } = await preview();

		nifi.holdBack(ids.slowId);
		expect(await apply(id, 'B')).toMatchObject({ isError: true, text: expect.stringMatching(/^NiFi may have moved it all the same/m) });
		expect(everything().slow).toEqual(before.slow);
		nifi.holdBack(ids.slowId, 0);
		const sent = nifi.changes.length;
		const undone = await apply(id, 'original');

		expect(undone).toMatchObject({ isError: false, text: expect.stringMatching(/^For 1 component, .*refuses/m) });
		// Only the uncertain one is written again, besides what has to go back.
		expect(nifi.changes.slice(sent).filter(change => change.endsWith(ids.slowId))).toHaveLength(1);
		expect(nifi.changes.slice(sent).filter(change => change.endsWith(ids.toSlowId))).toEqual([]);
		expect(nifi.deliverLate()).toEqual(['refused', 'refused', 'refused', 'refused']);
		expect(everything()).toEqual(before);
		expect(entriesIn(undoFile(id))).toBe(0);
	});

	it('no longer changes anything when a second try had moved the component', async () => {
		const { preview, apply, nifi, ids, everything } = await setUp();
		const before = everything();
		const { id } = await preview();

		for (const held of [ids.slowId, ids.toSlowId]) nifi.holdBack(held, 1);

		expect(await apply(id, 'B')).toMatchObject({ isError: false });
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
		expect(new Set(nifi.deliverLate())).toEqual(new Set(['refused']));
		expect(everything()).toEqual(before);
	});

	it.each([['NiFi refuses', 403], ['nobody confirms', 503]])('stays in the undo, which says so, when %s the write that would stop it', async (_, status) => {
		const { preview, apply, nifi, ids, everything, undoFile } = await setUp();
		const before = everything();
		const { id } = await preview();

		nifi.holdBack(ids.slowId);
		await apply(id, 'B');
		nifi.fail({ method: 'PUT', path: new RegExp(`/${ids.slowId}$`), status, body: 'No.' });
		const undone = await apply(id, 'original');

		expect(undone).toMatchObject({ isError: true, text: expect.stringMatching(/^- “Slow enrich”: .*in its old place.*may still/m) });
		// Nothing was to move there, so it is no change, and no failed one either.
		expect(undone.text).not.toMatch(/^- (?:Moved|Failed).*Slow enrich/m);
		expect(entriesIn(undoFile(id))).toBe(1);
		nifi.recover();
		// It arrives, so the undo that was kept has something to take back. The other tries are outdated by then.
		expect(nifi.deliverLate()).toEqual(['taken', 'refused', 'refused', 'refused']);
		expect(everything().slow).not.toEqual(before.slow);
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
		expect(entriesIn(undoFile(id))).toBe(0);
	});

	it('is covered as well when nothing is known about the run, as after a crash', async () => {
		const { preview, apply, nifi, ids, everything, services } = await setUp();
		const before = everything();
		const { id } = await preview();
		const { save } = services.undo;

		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(services.undo, 'save').mockImplementationOnce(save).mockImplementationOnce(() => { throw new Error('ENOSPC: no space left on device'); });
		nifi.holdBack(ids.slowId);
		await apply(id, 'B');
		nifi.holdBack(ids.slowId, 0);
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(new Set(nifi.deliverLate())).toEqual(new Set(['refused']));
		expect(everything()).toEqual(before);
	});

	it('is taken back by the next undo when it arrives in the middle of one', async () => {
		const { preview, apply, nifi, ids, everything } = await setUp();
		const before = everything();
		const { id } = await preview();

		nifi.holdBack(ids.slowId);
		await apply(id, 'B');
		// This write is held back too. By the next try, the first move is there.
		const undoing = apply(id, 'original');
		const sent = nifi.changes.length;

		await vi.waitFor(() => expect(nifi.changes.length).toBeGreaterThan(sent), { timeout: 5000, interval: 5 });
		await vi.waitFor(() => expect(nifi.deliverLate()).toContain('taken'), { timeout: 5000, interval: 5 });
		expect(await undoing).toMatchObject({ isError: true, text: expect.stringContaining('“Slow enrich”') });
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
	});

	it('takes no write of what was never in doubt', async () => {
		const { preview, apply, nifi, ids, moveByHand, placeOf } = await setUp();
		const before = placeOf(ids.slowId);
		const { id } = await preview();

		await apply(id, 'B');
		moveByHand(ids.slowId, before.x, before.y);
		const sent = nifi.changes.length;

		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(nifi.changes.slice(sent).filter(change => change.endsWith(ids.slowId))).toEqual([]);
	});
});

describe('at start', () => {
	const DAY = 24 * 60 * 60 * 1000;
	const MINUTE = 60_000;

	/** Two records that are too old, one of them half-written, one that is not yet, and a file of somebody else. */
	function fill(dir: string): void {
		const ages = { 'layout-undo-01d.json': DAY + MINUTE, 'layout-undo-01d.json.1234.tmp': DAY + MINUTE, 'layout-undo-5e7.json': DAY - MINUTE, 'other.json': DAY * 9 };

		for (const [name, age] of Object.entries(ages)) {
			const then = new Date(Date.now() - age);

			writeFileSync(join(dir, name), '{}', 'utf8');
			utimesSync(join(dir, name), then, then);
		}
	}

	const LEFT = ['layout-undo-5e7.json', 'other.json'];

	it('undo records that are too old go from the data folder, without an apply', () => {
		const config = testConfig(resources, { VLLM_URL: 'http://127.0.0.1:9/v1' });

		fill(config.dataDir);
		resources.defer(createServices(config, { servesPreviewPages: true }).close);
		expect(readdirSync(config.dataDir).filter(name => name.endsWith('.json') || name.endsWith('.tmp')).sort()).toEqual(LEFT);
	});

	it('they go from the folder of the user that the stdio program uses, too', () => {
		const state = resources.tempDir();
		const folder = join(state, 'nifi-mcp');

		mkdirSync(folder);
		fill(folder);
		lastingUndoFolder(resources.tempDir(), { LOCALAPPDATA: state, XDG_STATE_HOME: state });
		expect(readdirSync(folder).sort()).toEqual(LEFT);
	});

	it('no folder is made for that', () => {
		const state = resources.tempDir();

		lastingUndoFolder(resources.tempDir(), { LOCALAPPDATA: state, XDG_STATE_HOME: state });
		expect(readdirSync(state)).toEqual([]);
	});
});

describe('the undo of a layout', () => {
	it('leaves alone what somebody moved after an undo', async () => {
		const { preview, apply, nifi, ids, moveByHand, placeOf } = await setUp();
		const { id } = await preview();

		await apply(id, 'B');
		await apply(id, 'original');
		moveByHand(ids.slowId, 7777, 8888);
		const sent = nifi.changes.length;

		await apply(id, 'original');
		expect(placeOf(ids.slowId)).toEqual({ x: 7777, y: 8888 });
		expect(nifi.changes).toHaveLength(sent);
	});

	it('leaves alone what somebody moved after the apply, says so, and takes back the rest', async () => {
		const { preview, apply, ids, moveByHand, placeOf } = await setUp();
		const before = placeOf(ids.auditId);
		const { id } = await preview();

		await apply(id, 'B');
		expect(placeOf(ids.auditId)).not.toEqual(before);
		moveByHand(ids.slowId, 7777, 8888);
		const undone = await apply(id, 'original');

		expect(placeOf(ids.slowId)).toEqual({ x: 7777, y: 8888 });
		expect(placeOf(ids.auditId)).toEqual(before);
		expect(undone).toMatchObject({ isError: true, text: expect.stringMatching(/^- “Slow enrich”: .*changed.*7777, 8888/m) });
	});

	it('does not take back a later apply that put things into the same places', async () => {
		const { preview, apply, ids, placeOf } = await setUp();
		const first = await preview();

		await apply(first.id, 'B');
		await apply(first.id, 'original');
		const second = await preview();

		await apply(second.id, 'B');
		const applied = placeOf(ids.slowId);

		expect(await apply(first.id, 'original')).toMatchObject({ isError: false });
		expect(placeOf(ids.slowId)).toEqual(applied);
	});

	it('gives a connection the bends it had before', async () => {
		const { preview, apply, nifi, ids } = await setUp();
		const bends = [{ x: 11, y: 22 }, { x: 33, y: 44 }];

		nifi.setBends(ids.toSlowId, bends);
		const { id } = await preview();

		await apply(id, 'B');
		expect(nifi.bendsOf(ids.toSlowId)).not.toEqual(bends);
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(nifi.bendsOf(ids.toSlowId)).toEqual(bends);
	});
});

describe('a connection with more bends than an undo could give back', () => {
	const bends = Array.from({ length: 51 }, (_, i) => ({ x: 600 + i, y: i * 10 }));
	const WARNING = /^Keep their bends, because an undo could not give back more than 50: connection “.+” -> “Slow enrich” \(\S+\)\.$/m;

	async function setUpWithBends() {
		const tools = await setUp();

		tools.nifi.setBends(tools.ids.toSlowId, bends);
		const before = tools.everything();
		const { id, text, html } = await tools.preview();

		return {
			...tools, before, id, text, html,
			changesOf: (component: string) => tools.nifi.changes.filter(change => change.endsWith(component)),
			undo: () => tools.apply(id, 'original'),
		};
	}

	it('is named before the choice and stays, while an apply and its undo do everything else', async () => {
		const { id, text, html, apply, undo, nifi, ids, before, everything, changesOf, undoFile } = await setUpWithBends();

		expect(text).toMatch(WARNING);
		expect(html).toContain('because an undo could not give back more than 50');
		const applied = await apply(id, 'B');

		expect(applied).toMatchObject({ isError: false, text: expect.stringMatching(WARNING) });
		expect(everything().slow).not.toEqual(before.slow);
		expect(nifi.bendsOf(ids.toSlowId)).toEqual(bends);
		expect(await undo()).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
		expect(changesOf(ids.toSlowId)).toEqual([]);
		expect(entriesIn(undoFile(id))).toBe(0);
	});

	it('does not hold up the undo of an apply that NiFi stopped before the connections', async () => {
		const { id, apply, undo, nifi, ids, before, everything, changesOf } = await setUpWithBends();

		nifi.fail({ method: 'PUT', path: new RegExp(`/${ids.auditId}$`), status: 403, body: 'No.' });
		const stopped = await apply(id, 'B');

		expect(stopped).toMatchObject({ isError: true, text: expect.stringContaining('Stopped early at “Audit log”') });
		expect(stopped.text).toMatch(WARNING);
		expect(everything()).not.toEqual(before);
		nifi.recover();
		expect(await undo()).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
		expect(changesOf(ids.toSlowId)).toEqual([]);
	});

	it('does not hold up the undo when nothing is known about a run that ended before the connections, as after a crash', async () => {
		const { id, apply, undo, nifi, ids, before, everything, services, changesOf, undoFile } = await setUpWithBends();
		const { save } = services.undo;

		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(services.undo, 'save').mockImplementationOnce(save).mockImplementationOnce(() => { throw new Error('ENOSPC: no space left on device'); });
		nifi.fail({ method: 'PUT', path: new RegExp(`/${ids.auditId}$`), status: 403, body: 'No.' });
		expect(await apply(id, 'B')).toMatchObject({ isError: true });
		nifi.recover();
		// The record is still the one from before the first move, and every entry of it is in doubt.
		expect(readFileSync(undoFile(id), 'utf8')).not.toContain(ids.toSlowId);
		expect(await undo()).toMatchObject({ isError: false });
		expect(everything()).toEqual(before);
		expect(changesOf(ids.toSlowId)).toEqual([]);
		expect(entriesIn(undoFile(id))).toBe(0);
	});
});
