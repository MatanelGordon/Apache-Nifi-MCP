import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANALYSIS_PROGRESS_MS, WAIT_FOR_ANALYSIS_MS } from '../../src/tools/analysis.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { runTool, toolContextFor, toolNamed, type ToolContextOptions } from '../support/tool-context.js';

const resources = useResources();

afterEach(() => void vi.restoreAllMocks());

async function setUp(options: ToolContextOptions = {}) {
	const nifi = await resources.nifi();
	const ids = addSampleFlow(nifi);
	const context = await toolContextFor(resources, nifi, options);
	const call = (tool: string, input: Readonly<Record<string, unknown>> = {}): Promise<string> => runTool(toolNamed(tool), input, context);

	return { nifi, ids, context, call };
}

const idIn = (text: string): string => /analysis_id ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';

/** Makes the waits of the analysis tools short. */
function hurry(waitMs: number, progressMs = ANALYSIS_PROGRESS_MS): void {
	const [setTimer, setTicker] = [globalThis.setTimeout, globalThis.setInterval];

	vi.spyOn(globalThis, 'setTimeout').mockImplementation(((work: () => void, ms?: number, ...rest: []) => setTimer(work, ms === WAIT_FOR_ANALYSIS_MS ? waitMs : ms, ...rest)));
	vi.spyOn(globalThis, 'setInterval').mockImplementation(((work: () => void, ms?: number, ...rest: []) => setTicker(work, ms === ANALYSIS_PROGRESS_MS ? progressMs : ms, ...rest)));
}

describe('analysing for the model', () => {
	it('finds what is wrong under a group, in one call', async () => {
		const { call } = await setUp();
		const text = await call('analyze', { group: 'Deliver' });

		expect(text).toContain('# Analysis of Deliver');
		expect(text).toMatch(/1\. \[critical\] .*Slow enrich/);
		expect(text).toContain('## Busiest processors');
		expect(text).toContain('For more detail, query this analysis with the query tool.');
		expect(await call('analysis_result', { analysis_id: idIn(text) })).toBe(text);
	});

	it('then answers questions in SQL, about the latest analysis unless told otherwise', async () => {
		const { call } = await setUp();
		const first = idIn(await call('analyze', { group: 'Deliver' }));

		await call('analyze');
		const sql = 'SELECT count(*) AS n FROM processors_info';

		expect(await call('query', { sql })).toBe('| n |\n|---|\n| 7 |');
		expect(await call('query', { sql, analysis_id: first })).toBe('| n |\n|---|\n| 2 |');
		await expect(call('query', { sql: 'DELETE FROM processors_info' })).rejects.toThrow();
		await expect(call('query', { sql: 'SELECT x FROM processors_info' })).rejects.toThrow('no such column: x');
	});

	it('collects provenance only when asked to', async () => {
		const { nifi, ids, call } = await setUp();

		nifi.provenance.add({ componentId: ids.tagId, eventId: 1, time: Date.now() - 1000 });

		const events = async (input: object): Promise<string | undefined> => {
			await call('analyze', { group: 'Ingest', ...input });

			return (await call('query', { sql: 'SELECT count(*) AS n FROM provenance_events' })).split('\n').at(-1);
		};

		expect(await events({})).toBe('| 0 |');
		expect(await events({ provenance_events: 10, hours: 1 })).toBe('| 1 |');
	});

	it('does not flood the model with rows or long values', async () => {
		const { call } = await setUp();

		await call('analyze');
		const text = await call('query', { sql: "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) SELECT i, printf('%.*c', 5000, 'x') AS long FROM n" });

		expect(text).toContain('Only the first 200 rows are shown.');
		expect(text.length).toBeLessThan(200 * 600);
	});

	it('explains the tables in short or in full', async () => {
		const { call } = await setUp();

		await call('analyze');
		expect(await call('query_help')).toMatch(/^processors_info \(7 rows\): id, name, type/m);
		expect(await call('query_help', { full: true })).toBe('# The guide');
	});

	it('explains how to join the tables, with columns that exist', async () => {
		const { call } = await setUp();

		await call('analyze');
		const text = await call('query_help');

		expect(text).toContain('connections_info.source_id = connections_targets.id');
		const joins = [...text.matchAll(/^- (\w+)\.(\w+) = (\w+)\.(\w+)/gm)];

		expect(joins.length).toBeGreaterThan(5);

		for (const [, left, column, right, key] of joins) {
			await expect(call('query', { sql: `SELECT count(*) AS n FROM ${left} a JOIN ${right} b ON a.${column} = b.${key}` })).resolves.toContain('| n |');
		}
	});

	it('answers a query on unknown tables or columns with the ones there are', async () => {
		const { call } = await setUp();

		await call('analyze');

		for (const [sql, problem] of [['SELECT x FROM queues', 'no such table: queues'], ['SELECT x FROM processors_info', 'no such column: x']] as const) {
			const error = await call('query', { sql }).then(() => null, (error_: unknown) => error_ as Error);

			expect(error?.message.split('\n')[0]).toBe(problem);
			expect(error?.message).toMatch(/^connections_info \(\d+ rows\): .*queued_count/m);
		}

		await expect(call('query', { sql: 'SELECT count(* FROM processors_info' })).rejects.not.toThrow('queued_count');
	});

	it('says what to do when there is no analysis, or not this one', async () => {
		const { call } = await setUp();

		for (const tool of ['analysis_result', 'query_help']) await expect(call(tool)).rejects.toThrow('Call analyze first.');

		await expect(call('query', { sql: 'SELECT 1' })).rejects.toThrow('Call analyze first.');
		const analysis_id = '00000000-0000-4000-8000-00000000dead';

		await expect(call('query', { sql: 'SELECT 1', analysis_id })).rejects.toThrow('not available');
		await expect(call('analysis_result', { analysis_id })).rejects.toThrow('no analysis with this id');
	});

	it('passes on why an analysis failed or that it was cancelled', async () => {
		const { nifi, context, call } = await setUp();

		nifi.fail({ path: /flow\/about/, status: 403, body: 'Not for you.', times: 1 });
		await expect(call('analyze')).rejects.toThrow(/^The analysis failed: .*Not for you\./);
		nifi.recover();
		nifi.fail({ path: /bulletin/, delayMs: 60_000 });
		const answer = call('analyze');

		await expect.poll(() => context.jobs.list(context.owner)[0]?.state, { interval: 5 }).toBe('running');
		context.jobs.cancel(context.owner, context.jobs.list(context.owner)[0]?.id ?? '');
		expect(await answer).toBe('The analysis was cancelled.');
	});

	it('says how far it has got while it waits, and how to keep waiting when that takes too long', async () => {
		const { nifi, context, call } = await setUp();

		nifi.fail({ path: /bulletin/, delayMs: 600_000 });
		hurry(300, 20);
		const text = await call('analyze');

		expect(text).toMatch(/^Still running \(\w+.*\)\. Call analysis_result with analysis_id [0-9a-f-]{36} to keep waiting\.$/);
		expect(context.progressMessages.length).toBeGreaterThan(0);
		expect(context.progressMessages[0]).toMatch(/^Analysis: /);
		expect(await call('analysis_result')).toContain('Still running');
		// Its thread holds the database until it has ended, and Windows does not remove a folder with an open file.
		const id = context.jobs.list(context.owner)[0]?.id ?? '';

		context.jobs.cancel(context.owner, id);
		await context.jobs.whenDone(context.owner, id);
	});

	it('stops waiting when the call is cancelled, and leaves the analysis to run', async () => {
		const stop = new AbortController();
		const { nifi, context, call } = await setUp({ signal: stop.signal });

		nifi.fail({ path: /bulletin/, delayMs: 600_000 });
		const answer = call('analyze');

		await expect.poll(() => context.jobs.list(context.owner)[0]?.state, { interval: 5 }).toBe('running');
		stop.abort(new Error('Cancelled by the test'));
		await expect(answer).rejects.toThrow('Cancelled by the test');
		expect(context.jobs.list(context.owner)[0]?.state).toBe('running');
		await expect(call('analysis_result')).rejects.toThrow('Cancelled by the test');
	});
});
