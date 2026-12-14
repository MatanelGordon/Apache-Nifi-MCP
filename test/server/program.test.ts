import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startProgram } from '../../nifi-analyzer/test/support/programs.js';
import { PROJECT_ROOT } from '../../src/config.js';

/** Starting a program takes half a second, and much longer while the machine is busy. */
vi.setConfig({ testTimeout: 60_000 });

const resources = useResources();
/** Lets the program find the source of the analyzer, as "pnpm dev" does. */
const FROM_SOURCE = { TSX_TSCONFIG_PATH: path.join(PROJECT_ROOT, 'tsconfig.json') };
const start = (env: Readonly<Record<string, string>>) => startProgram(resources, 'src/server/index.ts', { root: PROJECT_ROOT, env: { ...FROM_SOURCE, HOST: '127.0.0.1', DATA_DIR: resources.tempDir(), ...env } });

describe('the server program', () => {
	it('says where to go, and stops when asked to', async () => {
		const server = start({ PORT: '0', MCP_READ_ONLY: 'true' });
		await expect.poll(server.output, { timeout: 30_000 }).toContain('NiFi MCP');
		expect(server.output()).toContain('/mcp (read-only)');
		server.process.kill('SIGTERM');
		expect(await server.exit).toBe(0);
	});

	it('explains wrong settings instead of showing a stack trace', async () => {
		const wrong = start({ MCP_APPROVAL: 'sometimes' });
		expect(await wrong.exit).toBe(1);
		expect(wrong.errors()).toMatch(/^Invalid settings:\n {2}MCP_APPROVAL: /);
		expect(wrong.errors()).not.toContain('    at ');
	});
});
