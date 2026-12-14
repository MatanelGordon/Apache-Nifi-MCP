import { findProjectRoot, flag, loadConfig as loadAnalyzerConfig, readSettings, type AppConfig } from 'nifi-analyzer';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const PROJECT_ROOT = findProjectRoot(import.meta.dirname);
export const APP_VERSION: string = JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version;

/** Next to the analyzer, which uses 3000. */
const DEFAULT_PORT = '3001';
const MIN_TOKEN_LENGTH = 16;

const environment = z.object({
	MCP_TOKEN: z.string().trim().min(MIN_TOKEN_LENGTH, `must have at least ${MIN_TOKEN_LENGTH} characters`).optional(),
	MCP_READ_ONLY: flag.default(false),
	MCP_APPROVAL: z.enum(['web', 'auto']).default('web'),
});

export interface McpConfig extends AppConfig {
	readonly mcp: { readonly token: string | undefined; readonly readOnly: boolean; readonly approval: 'web' | 'auto' };
}

/** The settings of the analyzer, such as NIFI_URL and DATA_DIR, and those of this server. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
	const base = loadAnalyzerConfig({ ...env, PORT: env.PORT?.trim() || DEFAULT_PORT });
	const { MCP_TOKEN: token, MCP_READ_ONLY: readOnly, MCP_APPROVAL: approval } = readSettings(environment, env);
	if (token && !base.nifi.url) throw new Error('Invalid settings:\n  MCP_TOKEN: also needs NIFI_URL, NIFI_USERNAME and NIFI_PASSWORD');
	return { ...base, mcp: { token, readOnly, approval } };
}
