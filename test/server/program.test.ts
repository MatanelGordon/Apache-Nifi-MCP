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

	const login = { url: 'https://private.example.com', username: 'operator', passwordEnv: 'TEST_PASSWORD' };

	function withProfiles() {
		const NIFI_PROFILES_FILE = path.join(resources.tempDir(), 'profiles.json');

		writeFileSync(NIFI_PROFILES_FILE, JSON.stringify({ profiles: { prod: login, test: login } }));

		return { PORT: '0', VLLM_URL: 'http://vllm.internal:8000/v1', NIFI_PROFILES_FILE, TEST_PASSWORD: 'only-for-the-test' };
	}

	it.each(['127.0.0.1', '0.0.0.0'])('refuses profiles without a token on %s unless explicitly allowed', async host => {
		const server = start({ ...withProfiles(), HOST: host });

		expect(await server.exit).toBe(1);
		expect(server.errors()).toContain('Invalid settings:');
		expect(server.errors()).toContain('MCP_AUTH_TOKEN');
		expect(server.errors()).toContain('MCP_ALLOW_PROFILES_WITHOUT_TOKEN=true');
		expect(server.errors()).not.toContain('    at ');
		expect(server.output()).toBe('');
	});

	it('still starts without a token when there are no profiles', async () => {
		const server = start({ PORT: '0', VLLM_URL: 'http://vllm.internal:8000/v1' });

		await expect.poll(server.output, { timeout: 30_000 }).toContain('The model is reached at');
		expect(server.errors()).not.toContain('Warning:');
	});

	it.each([false, true])('names the profiles and warns only when the operator opts out of a token (token: %s)', async token => {
		const server = start({
			...withProfiles(),
			...(token ? { MCP_AUTH_TOKEN: 'a-test-token-of-length' } : { MCP_ALLOW_PROFILES_WITHOUT_TOKEN: 'true' }),
		});

		await expect.poll(server.output, { timeout: 30_000 }).toContain('The model is reached at');

		expect(server.errors().includes('Warning:')).toBe(!token);
		expect(/Warning: .*without MCP_AUTH_TOKEN.*anyone.*prod, test/i.test(server.errors())).toBe(!token);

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
