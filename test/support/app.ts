import { run, type RunningApp } from '../../nifi-analyzer/test/support/app.js';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/server/app.js';

export type { Browser, RunningApp } from '../../nifi-analyzer/test/support/app.js';

/** The whole MCP server on a free port, set up from environment variables as in production. */
export async function startApp(resources: Resources, env: Readonly<Record<string, string>> = {}): Promise<RunningApp> {
	const dataDir = env.DATA_DIR ?? resources.tempDir();
	return { dataDir, ...await run(resources, createApp(loadConfig({ DATA_DIR: dataDir, ...env }))) };
}
