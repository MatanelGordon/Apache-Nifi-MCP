import { run, type RunningApp } from '../../nifi-analyzer/test/support/app.js';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { loadHttpConfig } from '../../src/config.js';
import { createApp } from '../../src/server/app.js';

/** The whole MCP server on a free port, set up from environment variables as in production. */
export async function startApp(resources: Resources, env: Readonly<Record<string, string>>): Promise<Pick<RunningApp, 'url' | 'dataDir'>> {
	const config = loadHttpConfig({ DATA_DIR: resources.tempDir(), ...env });
	const { url } = await run(resources, createApp(config));

	return { url, dataDir: config.dataDir };
}
