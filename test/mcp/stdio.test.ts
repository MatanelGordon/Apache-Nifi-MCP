import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { PROJECT_ROOT } from '../../src/config.js';
import { startFakeBuildingNiFi } from '../support/fake-building.js';
import { startFakeVllm } from '../support/fake-vllm.js';
import { connectWith } from '../support/mcp.js';
import { isPrivate } from '../support/private-folder.js';
import { startProgram, TSX_LOADER } from '../support/programs.js';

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
		const ai = await connectWith(resources, new StdioClientTransport({
			command: process.execPath,
			args: ['--import', TSX_LOADER, path.join(PROJECT_ROOT, PROGRAM)],
			env: { ...FROM_SOURCE, VLLM_URL: vllm.url, DATA_DIR: resources.tempDir() },
			stderr: 'pipe',
		}));

		expect(ai.client.getServerVersion()?.name).toBe('nifi-mcp');
		expect((await ai.client.listTools()).tools.map(tool => tool.name)).toEqual(['nifi', 'nifi_layout_preview', 'nifi_layout_apply']);
		expect(await ai.ask({ nifi: nifi.url, ...{ user: LOGIN.username, password: LOGIN.password }, request: 'What is in the flow?' }))
			.toEqual({ isError: false, text: 'A flow.\n\nNothing was changed in NiFi.' });
		expect(vllm.calls.some(call => call.text.includes(LOGIN.password))).toBe(false);
	});

	it('lays out a canvas without naming a preview page, because this program serves none', async () => {
		const nifi = await startFakeBuildingNiFi(resources);
		const { deliverId } = addSampleFlow(nifi);

		nifi.addLabel({ text: 'Orders', groupId: deliverId, x: 500, y: 0, width: 200, height: 80 });
		const vllm = await startFakeVllm(resources, { turns: [{ text: JSON.stringify({ kind: 'uncertain', relatedNodeIds: [], placement: 'none', reason: 'Only a name.' }) }] });
		const { client } = await connectWith(resources, new StdioClientTransport({
			command: process.execPath,
			args: ['--import', TSX_LOADER, path.join(PROJECT_ROOT, PROGRAM)],
			env: { ...FROM_SOURCE, VLLM_URL: vllm.url, VLLM_MODEL: 'test-model', DATA_DIR: resources.tempDir() },
			stderr: 'pipe',
		}));
		const call = async (name: string, input: object) => {
			const { content, isError = false } = await client.callTool({ name, arguments: { nifi: nifi.url, ...input } });

			return { text: (content as readonly { readonly text: string }[])[0]!.text, isError };
		};
		const { text, isError } = await call('nifi_layout_preview', { group: 'Deliver' });

		expect(isError).toBe(false);
		expect(text).not.toMatch(/https?:|\/preview\//);
		expect(text).toContain('No preview page: only the HTTP server of NiFi MCP has one.');
		expect(text).toContain('Notes, as the model sees them: 1 uncertain.');
		expect(text).not.toContain('The preview page lists them');
		// The choice is still up to the user, and works as it does over HTTP.
		expect(text).toMatch(/^B Flow down: /m);
		expect(text).toContain('Ask the user to choose an option letter. Nothing has moved.');
		expect(nifi.changes).toEqual([]);
		const described = (await client.listTools()).tools.find(({ name }) => name === 'nifi_layout_preview')?.description;

		expect(described).not.toMatch(/page|URL/);
		const preview_id = /^preview_id: (\S+)$/m.exec(text)?.[1];

		expect(await call('nifi_layout_apply', { preview_id, option: 'B' })).toMatchObject({ isError: false });
		expect(await call('nifi_layout_apply', { preview_id, option: 'original' })).toMatchObject({ isError: false });
	});

	describe('the undo of a layout', () => {
		/** Starts the program without DATA_DIR, as most AI clients do. `state` stands for the folder of this user that lasts. */
		async function setUpLayout() {
			const nifi = await startFakeBuildingNiFi(resources);
			const ids = addSampleFlow(nifi);
			const [temp, state] = [resources.tempDir(), resources.tempDir()];
			const start = async (env: Readonly<Record<string, string>> = {}) => {
				const transport = new StdioClientTransport({
					command: process.execPath,
					args: ['--import', TSX_LOADER, path.join(PROJECT_ROOT, PROGRAM)],
					env: { ...FROM_SOURCE, VLLM_URL: 'http://127.0.0.1:9/v1', TMPDIR: temp, TEMP: temp, LOCALAPPDATA: state, XDG_STATE_HOME: state, ...env },
					stderr: 'pipe',
				});
				const { client } = await connectWith(resources, transport);
				const call = async (name: string, input: object) => {
					const { content, isError = false } = await client.callTool({ name, arguments: { nifi: nifi.url, ...input } });

					return { text: (content as readonly { readonly text: string }[])[0]!.text, isError };
				};

				return {
					kill: () => process.kill(transport.pid!, 'SIGKILL'), close: () => client.close(),
					preview: async () => /^preview_id: (\S+)$/m.exec((await call('nifi_layout_preview', { group: 'Deliver', classify_notes: false })).text)?.[1] ?? '',
					apply: (preview_id: string, option: string) => call('nifi_layout_apply', { preview_id, option }),
				};
			};
			const places = () => [ids.slowId, ids.auditId].map(id => nifi.flow.processors.get(id)!).map(({ x, y }) => ({ x, y }));

			return { nifi, ids, start, places, state };
		}

		it('still works after the program ended and started again', async () => {
			const { start, places, state } = await setUpLayout();
			const before = places();
			const first = await start();
			const id = await first.preview();
			const applied = await first.apply(id, 'B');

			expect(applied).toMatchObject({ isError: false, text: expect.stringContaining('To undo within 24 hours: ') });
			expect(places()).not.toEqual(before);
			await first.close();
			const second = await start();

			expect(await second.apply(id, 'original')).toMatchObject({ isError: false });
			expect(places()).toEqual(before);

			expect(isPrivate(path.join(state, 'nifi-mcp'))).toBe(true);
		});

		it('takes back a run that a kill of the program cut short', async () => {
			const { nifi, start, places } = await setUpLayout();
			const before = places();
			const first = await start();
			const id = await first.preview();

			nifi.fail({ method: 'PUT', path: /./, delayMs: 200 });
			const answer = first.apply(id, 'B').catch((error: unknown) => error);

			await vi.waitFor(() => expect(nifi.changes).toHaveLength(3), { timeout: 20_000 });
			first.kill();
			await answer;
			nifi.recover();
			// The last request may still be on its way in NiFi.
			await new Promise(resolve => { setTimeout(resolve, 500); });
			expect(nifi.changes.length).toBeLessThan(5);
			expect(places()).not.toEqual(before);
			const second = await start();

			expect(await second.apply(id, 'original')).toMatchObject({ isError: false });
			expect(places()).toEqual(before);
		});

		it('a move that was under way when the program was killed cannot arrive after the undo', async () => {
			const { nifi, start, places, ids } = await setUpLayout();
			const before = places();
			const first = await start();
			const id = await first.preview();

			nifi.holdBack(ids.slowId);
			const answer = first.apply(id, 'B').catch((error: unknown) => error);

			await vi.waitFor(() => expect(nifi.changes.some(change => change.endsWith(ids.slowId))).toBe(true), { timeout: 20_000, interval: 5 });
			first.kill();
			await answer;
			nifi.holdBack(ids.slowId, 0);
			const second = await start();

			expect(await second.apply(id, 'original')).toMatchObject({ isError: false });
			expect(new Set(nifi.deliverLate())).toEqual(new Set(['refused']));
			expect(places()).toEqual(before);
		});

		it('ends with the program when nothing of this user can be written, and the answer says so', async () => {
			const { start, state } = await setUpLayout();
			const file = path.join(state, 'a-file');

			writeFileSync(file, '');
			const program = await start({ LOCALAPPDATA: file, XDG_STATE_HOME: file });
			const id = await program.preview();
			const applied = await program.apply(id, 'B');

			expect(applied).toMatchObject({ isError: false, text: expect.stringMatching(/only until NiFi MCP ends.*DATA_DIR/) });
			expect(applied.text).not.toContain('undo within 24 hours');
			expect(await program.apply(id, 'original')).toMatchObject({ isError: false });
		});
	});

	it('starts with profiles without an HTTP token or a warning', async () => {
		const NIFI_PROFILES_FILE = path.join(resources.tempDir(), 'profiles.json');
		const prod = { url: 'https://nifi:8443', username: 'operator', passwordEnv: 'TEST_PASSWORD' };

		writeFileSync(NIFI_PROFILES_FILE, JSON.stringify({ profiles: { prod } }));
		const env = { ...FROM_SOURCE, VLLM_URL: 'http://127.0.0.1:9/v1', NIFI_PROFILES_FILE, TEST_PASSWORD: 'only-for-the-test' };
		const program = startProgram(resources, PROGRAM, env);

		program.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
		await expect.poll(program.output, { timeout: 30_000 }).toContain('"serverInfo"');
		program.stdin.end();
		expect(await program.exit).toBe(0);
		expect(program.errors()).not.toContain('Warning:');
	});

	it('explains what is missing instead of starting', async () => {
		const program = startProgram(resources, PROGRAM, FROM_SOURCE);

		expect(await program.exit).toBe(1);
		expect(program.errors()).toContain('VLLM_URL: is required');
		expect(program.output()).toBe('');
	});

	it('keeps analyses in a private data folder of each process, and removes it at the end', async () => {
		const temp = resources.tempDir();
		const given = resources.tempDir();
		const env = { ...FROM_SOURCE, VLLM_URL: 'http://127.0.0.1:9/v1', TMPDIR: temp, TEMP: temp };
		const programs = [env, env, { ...env, DATA_DIR: given }].map(settings => startProgram(resources, PROGRAM, settings));

		for (const program of programs) program.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);

		for (const program of programs) await expect.poll(program.output, { timeout: 30_000 }).toContain('"serverInfo"');

		// tsx keeps a cache there as well.
		const ours = (): readonly string[] => readdirSync(temp).filter(name => name.startsWith('nifi-mcp'));
		const folders = ours();

		expect(folders).toEqual([expect.stringMatching(/^nifi-mcp-\w+$/), expect.stringMatching(/^nifi-mcp-\w+$/)]);

		for (const folder of folders) expect(isPrivate(path.join(temp, folder))).toBe(true);

		// Ended by the AI client, or stopped with a signal.
		const [first, second, third] = programs;

		first?.stdin.end();
		second?.stop();
		third?.stdin.end();
		expect(await Promise.all(programs.map(program => program.exit))).toEqual([0, 0, 0]);
		expect(ours()).toEqual([]);
		expect(existsSync(given)).toBe(true);
	});

	it('writes only the protocol to its output, and ends with the AI client that started it', async () => {
		const program = startProgram(resources, PROGRAM, { ...FROM_SOURCE, VLLM_URL: 'http://127.0.0.1:9/v1' });

		program.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
		await expect.poll(program.output, { timeout: 30_000 }).toContain('"serverInfo"');

		for (const line of program.output().trim().split('\n')) expect(() => JSON.parse(line) as unknown).not.toThrow();

		program.stdin.end();
		expect(await program.exit).toBe(0);
	});
});
