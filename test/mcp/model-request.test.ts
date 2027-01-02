/**
 * The settings of ADR-0013 from the environment to the model server: the built server parts, a fake
 * NiFi and a local OpenAI-compatible endpoint, over HTTP and through the stdio program.
 */
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { PROJECT_ROOT } from '../../src/config.js';
import { startApp } from '../support/app.js';
import { startFakeVllm, type FakeVllm, type Turn } from '../support/fake-vllm.js';
import { connectTo, connectWith } from '../support/mcp.js';
import { startProgram, TSX_LOADER } from '../support/programs.js';

vi.setConfig({ testTimeout: 60_000 });

const resources = useResources();
const ENV = {
	VLLM_EXTRA_HEADERS: '{"x-tenant":"tenant-value-7f3a","x-route":"blue"}',
	VLLM_EXTRA_BODY: '{"chat_template_kwargs":{"enable_thinking":false},"user":"body-value-55d2"}',
};
const STOP: Turn = { calls: [{ name: 'set_state', arguments: { component: 'Slow enrich', action: 'stop' } }] };

function expectAdditions(vllm: FakeVllm): void {
	for (const call of vllm.calls) expect(call.headers).toMatchObject({ 'x-tenant': 'tenant-value-7f3a', 'x-route': 'blue' });

	for (const request of vllm.requests) expect(request).toMatchObject({ chat_template_kwargs: { enable_thinking: false }, user: 'body-value-55d2' });
}

async function setUpNiFi() {
	const nifi = await resources.nifi({ login: LOGIN });

	addSampleFlow(nifi);

	return { nifi: nifi.url, user: LOGIN.username, password: LOGIN.password };
}

describe('the additions of the operator, from the environment to the model server', () => {
	it('are on the question at start, the agent requests and the decision, over HTTP', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const vllm = await startFakeVllm(resources, { turns: [{ text: 'Y' }] });
		const { url } = await startApp(resources, { ...ENV, VLLM_URL: vllm.url, MCP_DECISION_LAYER: 'on' });

		// The question at start, which takes the first turn.
		await expect.poll(() => vllm.requests.length).toBe(1);
		vllm.script(STOP, { text: 'Y' }, { text: 'It is stopped.' });
		const ai = await connectTo(resources, url);
		const answer = await ai.ask({ ...await setUpNiFi(), request: 'Stop the processor Slow enrich', allow_changes: true });

		expect(answer).toMatchObject({ isError: false, text: expect.stringContaining('It is stopped.') });
		expect(vllm.calls.map(call => call.path)).toEqual(['/models', '/chat/completions', '/chat/completions', '/chat/completions', '/chat/completions']);
		expectAdditions(vllm);
	});

	it('are merged into the objects of the requests, on the wire of agent turns and decisions, and leave the model list alone', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const vllm = await startFakeVllm(resources, { turns: [{ text: 'Y' }] });
		const { url } = await startApp(resources, {
			VLLM_URL: vllm.url,
			MCP_DECISION_LAYER: 'on',
			VLLM_EXTRA_BODY: '{"chat_template_kwargs":{"tag":"extra","shared":"extra"},"provider":{"order":["a","b"],"allow_fallbacks":false}}',
			MCP_DECISION_REQUEST_BODY: '{"chat_template_kwargs":{"shared":"decision"},"provider":{"order":["c"]}}',
		});
		const decision = {
			chat_template_kwargs: { enable_thinking: false, tag: 'extra', shared: 'decision' },
			provider: { order: ['c'], allow_fallbacks: false },
			temperature: 0, reasoning_effort: 'none', max_tokens: 16,
		};

		// The question at start, which takes the first turn.
		await expect.poll(() => vllm.requests.length).toBe(1);
		vllm.script(STOP, { text: 'Y' }, { text: 'It is stopped.' });
		const ai = await connectTo(resources, url);

		expect(await ai.ask({ ...await setUpNiFi(), request: 'Stop the processor Slow enrich', allow_changes: true })).toMatchObject({ isError: false });
		expect(vllm.calls[0]).toMatchObject({ method: 'GET', path: '/models', text: '' });

		const bodies = vllm.calls.slice(1).map(call => JSON.parse(call.text) as Record<string, unknown>);
		const withoutQuestion = ({ model: _model, messages: _messages, ...rest }: Record<string, unknown>) => rest;
		const [atStart, firstTurn, check, lastTurn] = bodies;

		expect(bodies).toHaveLength(4);
		expect([atStart, check].map(body => withoutQuestion(body ?? {}))).toEqual([decision, decision]);

		for (const turn of [firstTurn, lastTurn]) {
			const { tools, ...rest } = withoutQuestion(turn ?? {});

			expect(tools).toEqual(expect.any(Array));
			// No default of the decision layer and none of its fields.
			expect(rest).toEqual({ chat_template_kwargs: { tag: 'extra', shared: 'extra' }, provider: { order: ['a', 'b'], allow_fallbacks: false }, temperature: 0, tool_choice: 'auto' });
		}
	});

	it('are not told to the AI client when the model server repeats them in a refusal', async () => {
		const vllm = await startFakeVllm(resources);
		const { url } = await startApp(resources, { ...ENV, VLLM_URL: vllm.url });
		const ai = await connectTo(resources, url);

		vllm.fail({ status: 400, body: { error: { message: 'No tenant tenant-value-7f3a for body-value-55d2' } } });
		const answer = await ai.ask({ ...await setUpNiFi(), request: 'What is in the flow?' });

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain('refused the request (HTTP 400)');
		expect(answer.text).not.toMatch(/tenant-value-7f3a|body-value-55d2/);
	});

	it.each([
		['VLLM_EXTRA_HEADERS', '{"content-encoding":"value-not-to-print"}'],
		['VLLM_EXTRA_HEADERS', '{"x-tenant":"value-not-to-print","x-tenant":"value-not-to-print-2"}'],
		['VLLM_EXTRA_BODY', '{"response_format":{"type":"value-not-to-print"}}'],
		['VLLM_EXTRA_BODY', '{"user":"value-not-to-print","user":"value-not-to-print-2"}'],
		['VLLM_EXTRA_BODY', '{"user":"value-not-to-print","seed":12345678901234567890}'],
	])('stop the stdio program at start when %s is wrong, without printing a value (%s)', async (name, value) => {
		const program = startProgram(resources, 'src/mcp/stdio.ts', { TSX_TSCONFIG_PATH: path.join(PROJECT_ROOT, 'tsconfig.json'), VLLM_URL: 'http://127.0.0.1:9/v1', [name]: value });

		expect(await program.exit).toBe(1);
		expect(program.errors()).toContain(`${name}: `);
		expect(program.errors()).not.toMatch(/value-not-to-print|1234567890/);
		expect(program.output()).toBe('');
	});

	it('are on the requests of the stdio program', async () => {
		const vllm = await startFakeVllm(resources, { turns: [{ text: 'A flow.' }] });
		const ai = await connectWith(resources, new StdioClientTransport({
			command: process.execPath,
			args: ['--import', TSX_LOADER, path.join(PROJECT_ROOT, 'src/mcp/stdio.ts')],
			env: { ...ENV, TSX_TSCONFIG_PATH: path.join(PROJECT_ROOT, 'tsconfig.json'), VLLM_URL: vllm.url, DATA_DIR: resources.tempDir() },
			stderr: 'pipe',
		}));

		expect(await ai.ask({ ...await setUpNiFi(), request: 'What is in the flow?' })).toMatchObject({ isError: false });
		expect(vllm.requests).toHaveLength(1);
		expectAdditions(vllm);
	});
});
