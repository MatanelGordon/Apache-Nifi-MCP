import { describe, expect, it } from 'vitest';
import { ContextLengthError, createLlm, LlmError, type LlmOptions } from '../../src/agent/llm.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startFakeVllm } from '../support/fake-vllm.js';

const resources = useResources();
const TOKEN = 'secret-vllm-token-123';
const NEVER = new AbortController().signal;
const HELLO = [{ role: 'user', content: 'Hello' }] as const;
const TOOL = { type: 'function', function: { name: 'overview', description: 'An overview.', parameters: { type: 'object', properties: {} } } } as const;

async function setUp(options: Partial<LlmOptions> = {}, models?: readonly string[]) {
	const vllm = await startFakeVllm(resources, { ...(models && { models }) });
	const llm = createLlm({ url: vllm.url, retryDelaysMs: [1, 1], ...options });

	return { vllm, llm };
}

const failureOf = async (work: Promise<unknown>): Promise<LlmError> => {
	const error = await work.then(() => null, (error_: unknown) => error_);

	if (!(error instanceof LlmError)) throw new Error(`Expected an LlmError, got ${String(error)}`);

	return error;
};

describe('the model server', () => {
	it('is asked with the first model it lists, the tools, no randomness and the token', async () => {
		const { vllm, llm } = await setUp({ token: TOKEN }, ['first-model', 'second-model']);

		vllm.script({ calls: [{ name: 'overview' }] }, { text: 'Done.' });
		expect(await llm.chat(HELLO, [TOOL], NEVER)).toEqual({ content: null, toolCalls: [{ id: 'call-1-1', type: 'function', function: { name: 'overview', arguments: '{}' } }] });
		expect(await llm.chat(HELLO, [], NEVER)).toEqual({ content: 'Done.', toolCalls: [] });
		expect(vllm.calls.map(call => `${call.method} ${call.path}`)).toEqual(['GET /models', 'POST /chat/completions', 'POST /chat/completions']);
		expect(vllm.calls.every(call => call.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
		const [withTools, without] = vllm.requests;

		expect(withTools).toMatchObject({ model: 'first-model', temperature: 0, tool_choice: 'auto', tools: [TOOL], messages: HELLO });
		expect(without).not.toHaveProperty('tools');
		expect(without).not.toHaveProperty('tool_choice');
	});

	it('is asked for the model that the settings name, and without a token when there is none', async () => {
		const { vllm, llm } = await setUp({ model: 'chosen' });

		await llm.chat(HELLO, [], NEVER);
		expect(vllm.calls.map(call => call.path)).toEqual(['/chat/completions']);
		expect(vllm.requests[0]?.model).toBe('chosen');
		expect(vllm.calls[0]?.headers.authorization).toBeUndefined();
	});

	it('tries again after a failure that may pass, and only twice', async () => {
		const { vllm, llm } = await setUp({ model: 'm' });

		vllm.fail({ status: 500, times: 1 }, { status: 429, times: 1, headers: { 'retry-after': '0' } });
		expect((await llm.chat(HELLO, [], NEVER)).content).toBe('The script has ended.');
		vllm.fail({ status: 503, body: { error: { message: 'Overloaded' } } });
		const error = await failureOf(llm.chat(HELLO, [], NEVER));

		expect(error.message).toBe(`The model server at ${vllm.url} answered HTTP 503: Overloaded.`);
		expect(vllm.requests).toHaveLength(3 + 3);
	});

	it('tries again when it cannot be reached at first', async () => {
		const { vllm, llm } = await setUp({ model: 'm' });

		vllm.fail({ reset: true, times: 2 });
		expect((await llm.chat(HELLO, [], NEVER)).content).toBe('The script has ended.');
	});

	it('waits as long as it asks to, within limits', async () => {
		const { vllm, llm } = await setUp({ model: 'm' });

		vllm.fail({ status: 429, times: 1, headers: { 'retry-after': '0.2' } });
		const started = Date.now();

		await llm.chat(HELLO, [], NEVER);
		expect(Date.now() - started).toBeGreaterThanOrEqual(150);
		vllm.fail(
			{ status: 503, times: 1, headers: { 'retry-after': new Date(0).toUTCString() } },
			{ status: 503, times: 1, headers: { 'retry-after': 'soon' } },
		);
		const again = await llm.chat(HELLO, [], NEVER);

		expect(again.content).toBe('The script has ended.');
		expect(vllm.requests).toHaveLength(2 + 3);
	});

	it.each([
		[401, {}, 'refused access (HTTP 401). Check VLLM_TOKEN.'],
		[403, {}, 'refused access (HTTP 403). Check VLLM_TOKEN.'],
		[404, { message: 'Not Found' }, 'has no /chat/completions (HTTP 404): Not Found. VLLM_URL usually ends in /v1, such as http://vllm:8000/v1.'],
		[400, { error: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set' }, 'refused the request (HTTP 400): "auto" tool choice requires --enable-auto-tool-choice'],
	])('is not asked again after HTTP %i, and the reason is said in plain words', async (status, body, message) => {
		const { vllm, llm } = await setUp({ model: 'm', token: TOKEN });

		vllm.fail({ status, body });
		const error = await failureOf(llm.chat(HELLO, [], NEVER));

		expect(error.message).toContain(`The model server at ${vllm.url} ${message}`);
		expect(vllm.requests).toHaveLength(1);
	});

	// The quoted reason is cut at 300 characters. A token that crosses the cut must be masked before.
	it.each([400, 404, 500])('shows no part of a token that the server repeats where the reason of HTTP %i is cut', async status => {
		const { vllm, llm } = await setUp({ model: 'm', token: TOKEN, retryDelaysMs: [] });

		for (const body of [{ error: { message: `${'x'.repeat(290)}${TOKEN} and more` } }, `${'x'.repeat(290)}${TOKEN} and more`]) {
			vllm.fail({ status, body, times: 1 });
			const { message } = await failureOf(llm.chat(HELLO, [], NEVER));

			expect(message).toContain(`: ${'x'.repeat(290)}***`);
			expect(message).not.toContain(TOKEN.slice(0, 6));
		}
	});

	it('distinguishes an oversized prompt from a bad setting that mentions the model length', async () => {
		const { vllm, llm } = await setUp({ model: 'm' });

		vllm.fail(
			{ status: 400, body: { error: { message: 'Unknown parameter max_model_len' } }, times: 1 },
			{ status: 400, body: { error: { message: 'The prompt is longer than the maximum model length of 32768 tokens.' } } },
		);
		expect(await failureOf(llm.chat(HELLO, [], NEVER))).not.toBeInstanceOf(ContextLengthError);
		expect(await failureOf(llm.chat(HELLO, [], NEVER))).toBeInstanceOf(ContextLengthError);
	});

	it('never names the token, also not when the server repeats it, nor a login in the address', async () => {
		const { vllm } = await setUp();
		const llm = createLlm({ url: vllm.url.replace('http://', 'http://user:pass@'), token: TOKEN, retryDelaysMs: [], model: 'm' });

		expect(llm.address).toBe(vllm.url);
		vllm.fail({ status: 500, body: `Bad token ${TOKEN}`.repeat(50) });
		const error = await failureOf(llm.chat(HELLO, [], NEVER));

		expect(error.message).not.toContain(TOKEN);
		expect(error.message).not.toContain('pass');
		expect(error.message).toContain(`at ${vllm.url} answered HTTP 500: Bad token ***`);
		expect(error.message.length).toBeLessThan(500);
		expect(vllm.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
	});

	it('says so when it cannot be reached at all', async () => {
		const { vllm } = await setUp();
		const gone = createLlm({ url: 'http://127.0.0.1:9/v1', model: 'm', retryDelaysMs: [1] });

		expect((await failureOf(gone.chat(HELLO, [], NEVER))).message).toMatch(/^Could not reach the model server at http:\/\/127\.0\.0\.1:9\/v1: /);
		expect(vllm.calls).toEqual([]);
	});

	it('says what is wrong with an address that is none', async () => {
		const wrong = createLlm({ url: 'vllm without scheme', model: 'm', retryDelaysMs: [] });

		expect(wrong.address).toBe('vllm without scheme');
		expect((await failureOf(wrong.chat(HELLO, [], NEVER))).message).toMatch(/^Could not reach the model server at vllm without scheme: .+\.$/);
	});

	it('gives up on an answer that takes too long', async () => {
		const { vllm, llm } = await setUp({ model: 'm', timeoutMs: 100 });

		vllm.script(() => new Promise(resolve => { setTimeout(() => resolve({ text: 'late' }), 1000); }));
		expect((await failureOf(llm.chat(HELLO, [], NEVER))).message).toBe(`The model server at ${vllm.url} did not answer within 1 second.`);
	});

	it('stops at once when the call is cancelled', async () => {
		const { vllm, llm } = await setUp({ model: 'm' });

		vllm.script(() => new Promise(resolve => { setTimeout(() => resolve({ text: 'late' }), 5000); }));
		const stop = new AbortController();
		const answer = llm.chat(HELLO, [], stop.signal);

		setTimeout(() => stop.abort(new Error('Cancelled')), 50);
		await expect(answer).rejects.toThrow('Cancelled');
	});

	it('stops waiting for the list of models when the call is cancelled, and lets other calls use it', async () => {
		const { vllm, llm } = await setUp({}, ['listed']);

		vllm.fail({ path: '/models', status: 200, body: { object: 'list', data: [{ id: 'listed' }] }, delayMs: 1000, times: 1 });
		const stop = new AbortController();
		const started = Date.now();
		const cancelled = llm.chat(HELLO, [], stop.signal);
		const other = llm.chat(HELLO, [], NEVER);

		setTimeout(() => stop.abort(new Error('Cancelled')), 50);
		await expect(cancelled).rejects.toThrow('Cancelled');
		expect(Date.now() - started).toBeLessThan(800);
		expect((await other).content).toBe('The script has ended.');
		expect(vllm.calls.filter(call => call.path === '/models')).toHaveLength(1);
		expect(vllm.requests.map(request => request.model)).toEqual(['listed']);
	});

	it.each([
		['text that is not JSON', 'not json', 'answered with something that is not JSON.'],
		['JSON that is no chat completion', { choices: [] }, 'answered with something that is not a chat completion.'],
	])('refuses %s', async (_, raw, message) => {
		const { vllm, llm } = await setUp({ model: 'm' });

		if (typeof raw === 'string') vllm.fail({ status: 200, body: raw });
		else vllm.script({ raw });

		expect((await failureOf(llm.chat(HELLO, [], NEVER))).message).toBe(`The model server at ${vllm.url} ${message}`);
	});

	it('takes tool calls in the shapes that servers send', async () => {
		const { vllm, llm } = await setUp({ model: 'm' });

		vllm.script({ raw: { choices: [{ message: { content: 'Let me look.', tool_calls: [
			{ function: { name: 'find', arguments: { text: 'x' } } },
			{ id: null, function: { name: 'overview', arguments: null } },
		] } }] } });
		const { content, toolCalls } = await llm.chat(HELLO, [], NEVER);

		expect(content).toBe('Let me look.');
		expect(toolCalls.map(call => call.function)).toEqual([{ name: 'find', arguments: '{"text":"x"}' }, { name: 'overview', arguments: '{}' }]);
		expect(new Set(toolCalls.map(call => call.id)).size).toBe(2);
	});

	it('says what is wrong with the list of models, and looks again next time', async () => {
		const { vllm, llm } = await setUp({}, []);

		expect((await failureOf(llm.chat(HELLO, [], NEVER))).message).toBe(`The model server at ${vllm.url} serves no model.`);
		vllm.fail({ path: '/models', status: 200, body: { models: 'wrong' }, times: 1 });
		expect((await failureOf(llm.chat(HELLO, [], NEVER))).message).toBe(`The model server at ${vllm.url} did not list its models. Set VLLM_MODEL.`);
		expect(vllm.calls.filter(call => call.path === '/models')).toHaveLength(2);
	});
});
