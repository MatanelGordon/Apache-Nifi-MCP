import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { startProgram } from '../../nifi-analyzer/test/support/programs.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { PROJECT_ROOT } from '../../src/config.js';
import { startFakeVllm } from '../support/fake-vllm.js';
import { connectWith } from '../support/mcp.js';

/** Starting a program takes half a second, and much longer while the machine is busy. */
vi.setConfig({ testTimeout: 60_000 });

const resources = useResources();
const PROGRAM = 'src/mcp/stdio.ts';
/** Lets the program find the source of the analyzer, as "pnpm dev" does. */
const FROM_SOURCE = { TSX_TSCONFIG_PATH: path.join(PROJECT_ROOT, 'tsconfig.json') };
const INITIALIZE = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } };

describe('the program for AI clients that start one', () => {
	it('is the same server, in its own process', async () => {
		const nifi = await resources.nifi({ login: LOGIN });

		addSampleFlow(nifi);
		const vllm = await startFakeVllm(resources, { turns: [{ calls: [{ name: 'overview' }] }, { text: 'A flow.' }] });
		const tsx = createRequire(import.meta.url).resolve('tsx');
		const ai = await connectWith(resources, new StdioClientTransport({
			command: process.execPath,
			args: ['--import', tsx, path.join(PROJECT_ROOT, PROGRAM)],
			env: { ...FROM_SOURCE, VLLM_URL: vllm.url, DATA_DIR: resources.tempDir() },
			stderr: 'pipe',
		}));

		expect(ai.client.getServerVersion()?.name).toBe('nifi-mcp');
		expect((await ai.client.listTools()).tools.map(tool => tool.name)).toEqual(['nifi']);
		expect(await ai.ask({ nifi: nifi.url, ...{ user: LOGIN.username, password: LOGIN.password }, request: 'What is in the flow?' }))
			.toEqual({ isError: false, text: 'A flow.\n\nNothing was changed in NiFi.' });
		expect(vllm.calls.some(call => call.text.includes(LOGIN.password))).toBe(false);
	});

	it('starts with profiles without an HTTP token or a warning', async () => {
		const NIFI_PROFILES_FILE = path.join(resources.tempDir(), 'profiles.json');
		const prod = { url: 'https://nifi:8443', username: 'operator', passwordEnv: 'TEST_PASSWORD' };

		writeFileSync(NIFI_PROFILES_FILE, JSON.stringify({ profiles: { prod } }));
		const env = { ...FROM_SOURCE, VLLM_URL: 'http://127.0.0.1:9/v1', NIFI_PROFILES_FILE, TEST_PASSWORD: 'only-for-the-test' };
		const program = startProgram(resources, PROGRAM, { root: PROJECT_ROOT, env });

		program.process.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
		await expect.poll(program.output, { timeout: 30_000 }).toContain('"serverInfo"');
		program.process.stdin.end();
		expect(await program.exit).toBe(0);
		expect(program.errors()).not.toContain('Warning:');
	});

	it('explains what is missing instead of starting', async () => {
		const program = startProgram(resources, PROGRAM, { root: PROJECT_ROOT, env: FROM_SOURCE });

		expect(await program.exit).toBe(1);
		expect(program.errors()).toContain('VLLM_URL: is required');
		expect(program.output()).toBe('');
	});

	it('keeps analyses in a private data folder of each process, and removes it at the end', async () => {
		const temp = resources.tempDir();
		const given = resources.tempDir();
		const env = { ...FROM_SOURCE, VLLM_URL: 'http://127.0.0.1:9/v1', TMPDIR: temp };
		const programs = [env, env, { ...env, DATA_DIR: given }].map(settings => startProgram(resources, PROGRAM, { root: PROJECT_ROOT, env: settings }));

		for (const program of programs) program.process.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);

		for (const program of programs) await expect.poll(program.output, { timeout: 30_000 }).toContain('"serverInfo"');

		// tsx keeps a cache there as well.
		const ours = (): readonly string[] => readdirSync(temp).filter(name => name.startsWith('nifi-mcp'));
		const folders = ours();

		expect(folders).toEqual([expect.stringMatching(/^nifi-mcp-\w+$/), expect.stringMatching(/^nifi-mcp-\w+$/)]);

		for (const folder of folders) expect(statSync(path.join(temp, folder)).mode & 0o777).toBe(0o700);

		// Ended by the AI client, or stopped with a signal.
		const [first, second, third] = programs;

		first?.process.stdin.end();
		second?.process.kill('SIGTERM');
		third?.process.stdin.end();
		expect(await Promise.all(programs.map(program => program.exit))).toEqual([0, 0, 0]);
		expect(ours()).toEqual([]);
		expect(existsSync(given)).toBe(true);
	});

	it('writes only the protocol to its output, and ends with the AI client that started it', async () => {
		const program = startProgram(resources, PROGRAM, { root: PROJECT_ROOT, env: { ...FROM_SOURCE, VLLM_URL: 'http://127.0.0.1:9/v1' } });

		program.process.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
		await expect.poll(program.output, { timeout: 30_000 }).toContain('"serverInfo"');

		for (const line of program.output().trim().split('\n')) expect(() => JSON.parse(line) as unknown).not.toThrow();

		program.process.stdin.end();
		expect(await program.exit).toBe(0);
	});
});
