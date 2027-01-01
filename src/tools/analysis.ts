import { z } from 'zod';
import { type AnalysisDetails, type AnalysisInfo, MAX_PROVENANCE_EVENTS, runQuery, SqlError, type TableInfo } from 'nifi-analyzer';
import { defineTool, type AgentTool, type ToolContext } from '../agent/tool.js';
import { findComponent } from '../changes/resolve.js';
import { componentReference } from '../changes/steps.js';
import { report, sqlTable } from './format.js';

/** An analysis of a large flow takes minutes. Longer than this, and the model is told how to keep waiting. */
export const WAIT_FOR_ANALYSIS_MS = 5 * 60_000;
/** How often the caller hears that the analysis is still at work, which keeps many AI clients from giving up. */
export const ANALYSIS_PROGRESS_MS = 5000;
const MAX_ROWS_FOR_MODEL = 200;
const MAX_CELL_FOR_MODEL = 500;
/** Models guess these wrong. The ends of a connection look like processors, but may be ports or funnels. */
const JOINS = `How the tables belong together:
- processors_info.pg_id = process_groups.id, where path is the full path
- processors_properties.processor_id = processors_info.id
- processors_status_history.processor_id = processors_info.id
- connections_info.source_id = connections_targets.id, and the same for destination_id. They can be ports, so do not use processors_info
- connections_info.pg_id = process_groups.id
- provenance_events.processor_id = processors_info.id
- provenance_events_attributes.event_id = provenance_events.id`;
const UNKNOWN_NAME = /^no such (table|column)/;

const analysisId = z.uuid().optional().describe('The latest completed analysis when left out.');

export const analysisTools: readonly AgentTool[] = [
	defineTool({
		name: 'analyze',
		description: 'Looks for problems under a process group at every level: blocked queues and what causes them, overloaded processors, errors, invalid settings, uneven nodes. Start here for "why is it slow" or "what is wrong". Waits for the result, which can take minutes on a large flow.',
		input: {
			group: componentReference.default('root'),
			provenance_events: z.number().int().min(0).max(MAX_PROVENANCE_EVENTS).default(0).describe('Also collect this many provenance events per processor, to look at them with query. Slow on large flows, so only when needed.'),
			hours: z.number().positive().max(24 * 365).optional().describe('Only collect provenance from the last hours.'),
		},
		changesNiFi: false,
		async run(input, context) {
			const group = await findComponent(context.client, input.group, ['PROCESS_GROUP']);
			const { id } = context.jobs.start(context.owner, context.client, {
				groupId: group.id, provenanceEvents: input.provenance_events, provenanceHours: input.hours,
			});

			return waitForAnalysis(context, id);
		},
	}),

	defineTool({
		name: 'analysis_result',
		description: 'The findings of an analysis that was still running, or how far it has got.',
		input: { analysis_id: analysisId },
		changesNiFi: false,
		run: async ({ analysis_id }, context) => waitForAnalysis(context, analysis_id ?? latest(context).id),
	}),

	defineTool({
		name: 'query',
		description: 'Runs one read-only SQLite SELECT on the data of an analysis. Call query_help first to see the tables. Times are Unix milliseconds. In processors_status_history use node_id = \'TOTAL\' for the whole cluster.',
		input: { sql: z.string().min(1).max(20_000), analysis_id: analysisId },
		changesNiFi: false,
		async run({ sql, analysis_id }, context) {
			try {
				return sqlTable(await runQuery(databaseOf(context, analysis_id), sql, { maxRows: MAX_ROWS_FOR_MODEL, maxCellLength: MAX_CELL_FOR_MODEL }));
			} catch (error) {
				if (!(error instanceof SqlError) || !UNKNOWN_NAME.test(error.message)) throw error;

				throw new SqlError(`${error.message}\n\n${tablesInShort(context, analysis_id)}`);
			}
		},
	}),

	defineTool({
		name: 'query_help',
		description: 'Tables and columns of an analysis with their row counts, and how to join them. Enough for most questions. Set full to true for the meaning of each column and example queries, which is long.',
		input: { full: z.boolean().default(false), analysis_id: analysisId },
		changesNiFi: false,
		run: async ({ full, analysis_id }, context) => full ? context.schemaDoc() : tablesInShort(context, analysis_id),
	}),
];

const tablesInShort = (context: ToolContext, id: string | undefined): string =>
	`${tablesOf(context, id).map(t => `${t.name} (${t.rows} rows): ${t.columns.map(c => c.name).join(', ')}`).join('\n')}\n\n${JOINS}`;

async function waitForAnalysis(context: ToolContext, id: string): Promise<string> {
	const { jobs, owner } = context;

	await untilDone(context, id);
	const job = jobs.get(owner, id);

	if (!job) throw new SqlError('There is no analysis with this id. It may have expired.');

	const result = jobs.report(owner, id);

	if (result) return report(id, result);

	if (job.state === 'failed') {
		// The worker signs in separately. Its error can echo a password from a different call.
		if (context.profilesConfigured) {
			const step = job.step ? ` at step “${job.step}”` : '';

			throw new SqlError(`The analysis failed${step}. Check the NiFi login and permissions before running analyze again.`);
		}

		throw new SqlError(`The analysis failed: ${job.error}`);
	}

	if (job.state === 'cancelled') return 'The analysis was cancelled.';

	return `Still running (${stepOf(job)}). Call analysis_result with analysis_id ${id} to keep waiting.`;
}

/** Until the analysis ends, the wait is over, or the call is cancelled. Says how far it has got meanwhile. */
async function untilDone({ jobs, owner, signal, progress }: ToolContext, id: string): Promise<void> {
	signal.throwIfAborted();
	const { promise: cancelled, reject } = Promise.withResolvers<never>();
	const stop = (): void => reject(signal.reason);

	signal.addEventListener('abort', stop, { once: true });
	const ticker = setInterval(() => {
		const job = jobs.get(owner, id);

		if (job) progress(`Analysis: ${stepOf(job)}`);
	}, ANALYSIS_PROGRESS_MS);
	const { promise: waited, resolve } = Promise.withResolvers<void>();
	const timer = setTimeout(resolve, WAIT_FOR_ANALYSIS_MS);

	try {
		await Promise.race([jobs.whenDone(owner, id), waited, cancelled]);
	} finally {
		clearInterval(ticker);
		clearTimeout(timer);
		signal.removeEventListener('abort', stop);
	}
}

const stepOf = (job: AnalysisInfo | AnalysisDetails): string =>
	`${job.step ?? 'waiting for its turn'}${job.total ? `, ${job.done} of ${job.total}` : ''}`;

function latest({ jobs, owner }: ToolContext): AnalysisInfo {
	const job = jobs.list(owner).find(info => info.state === 'completed') ?? jobs.list(owner)[0];

	if (!job) throw new SqlError('There is no analysis yet. Call analyze first.');

	return job;
}

const databaseOf = (context: ToolContext, id: string | undefined): string =>
	available(context.jobs.filePath(context.owner, id ?? latest(context).id));

const tablesOf = (context: ToolContext, id: string | undefined): readonly TableInfo[] =>
	available(context.jobs.tables(context.owner, id ?? latest(context).id));

function available<T>(found: T | null): T {
	if (found === null) throw new SqlError('This analysis is not available. Call analyze first.');

	return found;
}
