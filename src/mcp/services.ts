import { createJobManager, createLlmDoc, type JobManager } from 'nifi-analyzer';
import { createLlm, type Llm } from '../agent/llm.js';
import type { McpConfig } from '../config.js';
import { createConnectionCache, type ConnectionCache } from './connections.js';
import { createPlans, type Plans } from './plans.js';

/** What every call of the `nifi` tool shares, over HTTP and over stdio alike. */
export interface Services {
	readonly config: McpConfig;
	readonly connections: ConnectionCache;
	readonly plans: Plans;
	/** Analyses, kept apart by NiFi and user. */
	readonly jobs: JobManager;
	readonly schemaDoc: () => Promise<string>;
	readonly llm: Llm;
	close(): void;
}

export function createServices(config: McpConfig): Services {
	const connections = createConnectionCache(config.nifi);
	const plans = createPlans(config.mcp.planTtlMs, config.mcp.plansPerUser);
	const jobs = createJobManager({ dataDir: config.dataDir, ttlMs: config.analysisTtlMs, maxParallel: config.maxParallelAnalyses });

	return {
		config,
		connections,
		plans,
		jobs,
		// oxlint-disable-next-line typescript/unbound-method -- The analyzer read method closes over file paths and never reads this.
		schemaDoc: createLlmDoc(config.dataDir).read,
		llm: createLlm({ url: config.vllm.url, token: config.vllm.token, model: config.vllm.model }),
		close() {
			plans.close();
			jobs.close();
			connections.close();
		},
	};
}
