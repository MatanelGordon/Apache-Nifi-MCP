import { writeFileSync } from 'node:fs';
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
const start = (env: Readonly<Record<string, string>>) => startProgram(resources, 'src/server/index.ts', { root: PROJECT_ROOT, env: { ...FROM_SOURCE, DATA_DIR: resources.tempDir(), ...env } });

describe('the server program', () => {
	it('says where AI clients and the model are, and stops when asked to', async () => {
		const server = start({ PORT: '0', VLLM_URL: 'http://vllm.internal:8000/v1', MCP_READ_ONLY: 'true', MCP_AUTH_TOKEN: 'a-test-token-of-length' });
		await expect.poll(server.output, { timeout: 30_000 }).toContain('The model is reached at');
		expect(server.output()).toMatch(/NiFi MCP \d+\.\d+\.\d+ is ready\.\nAI clients connect to http:\/\/\S+\/mcp \(read-only\) with the token of MCP_AUTH_TOKEN\nThe model is reached at vllm\.internal:8000/);
		expect(server.output()).not.toContain('a-test-token-of-length');
		server.process.kill('SIGTERM');
		expect(await server.exit).toBe(0);
	});

	it.each([false, true])('names the profiles and warns even on localhost unless a token is set (token: %s)', async token => {
		const NIFI_PROFILES_FILE = path.join(resources.tempDir(), 'profiles.json');
		const login = { url: 'https://private.example.com', username: 'operator', passwordEnv: 'TEST_PASSWORD' };
		writeFileSync(NIFI_PROFILES_FILE, JSON.stringify({ profiles: { prod: login, test: login } }));
		const server = start({
			PORT: '0', VLLM_URL: 'http://vllm.internal:8000/v1', NIFI_PROFILES_FILE, TEST_PASSWORD: 'only-for-the-test',
			MCP_AUTH_TOKEN: token ? 'a-test-token-of-length' : '',
		});
		await expect.poll(server.output, { timeout: 30_000 }).toContain('The model is reached at');
		if (token) expect(server.errors()).not.toContain('Warning:');
		else expect(server.errors()).toMatch(/Warning: .*without MCP_AUTH_TOKEN.*anyone.*prod, test/i);
		expect(server.output()).toContain('NiFi profiles: prod, test');
		for (const value of [login.url, login.username, login.passwordEnv, 'only-for-the-test', 'a-test-token-of-length']) {
			expect(server.output() + server.errors()).not.toContain(value);
		}
	});

	it('explains wrong settings instead of showing a stack trace', async () => {
		const wrong = start({ VLLM_URL: 'http://vllm:8000/v1', AGENT_MAX_STEPS: 'many' });
		expect(await wrong.exit).toBe(1);
		expect(wrong.errors()).toMatch(/^Invalid settings:\n {2}AGENT_MAX_STEPS: /);
		expect(wrong.errors()).not.toContain('    at ');
	});
});
