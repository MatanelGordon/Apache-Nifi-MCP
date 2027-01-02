import { createJobManager, createLlmDoc, type JobManager } from 'nifi-analyzer';
import { createLlm, type Llm } from '../agent/llm.js';
import type { McpConfig } from '../config.js';
import { createUndoStore, removeExpiredUndo, type UndoFolder, type UndoStore } from '../layout/undo.js';
import { createConnectionCache, type ConnectionCache } from './connections.js';
import { createLayoutLocks, type LayoutLocks } from './layout-locks.js';
import { createPreviews, type Previews } from './layout-previews.js';
import { createPlans, type Plans } from './plans.js';

/** What every call of the `nifi` tool shares, over HTTP and over stdio alike. */
export interface Services {
	readonly config: McpConfig;
	readonly connections: ConnectionCache;
	readonly plans: Plans;
	readonly previews: Previews;
	/** Rendered HTML for layout preview pages, by preview id. Evicted when the preview expires. */
	readonly previewHtmlCache: Map<string, string>;
	/** Whether a web server shows those pages. The stdio program has none. */
	readonly servesPreviewPages: boolean;
	/** What undoes an applied layout. It outlives the previews. */
	readonly undo: UndoStore;
	/** Held by every apply and undo of a layout. */
	readonly layoutLocks: LayoutLocks;
	/** Analyses, kept apart by NiFi and user. */
	readonly jobs: JobManager;
	readonly schemaDoc: () => Promise<string>;
	readonly llm: Llm;
	close(): void;
}

export interface ServicesOptions extends Pick<Services, 'servesPreviewPages'> {
	/** Where the undo of a layout is kept. The data folder when left out, which then has to last. */
	readonly undoFolder?: () => UndoFolder;
}

export function createServices(config: McpConfig, { servesPreviewPages, undoFolder = () => ({ dir: config.dataDir, isLasting: true }) }: ServicesOptions): Services {
	// Those in a folder of its own are cleared by who gives that (see `undo-folder.ts`).
	removeExpiredUndo(config.dataDir);

	const connections = createConnectionCache(config.nifi);
	const plans = createPlans(config.mcp.planTtlMs, config.mcp.plansPerUser);
	const previewHtmlCache = new Map<string, string>();
	const previews = createPreviews(config.mcp.planTtlMs, id => { previewHtmlCache.delete(id); });
	const jobs = createJobManager({ dataDir: config.dataDir, ttlMs: config.analysisTtlMs, maxParallel: config.maxParallelAnalyses });

	return {
		config,
		connections,
		plans,
		previews,
		previewHtmlCache,
		servesPreviewPages,
		undo: createUndoStore(undoFolder),
		layoutLocks: createLayoutLocks(),
		jobs,
		// oxlint-disable-next-line typescript/unbound-method -- The analyzer read method closes over file paths and never reads this.
		schemaDoc: createLlmDoc(config.dataDir).read,
		llm: createLlm(config.vllm),
		close() {
			plans.close();
			previews.close();
			jobs.close();
			connections.close();
		},
	};
}
