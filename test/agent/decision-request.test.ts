import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { createLlm, type LlmOptions } from '../../src/agent/llm.js';
import { startFakeVllm, type ChatBody, type Turn } from '../support/fake-vllm.js';
import { lmStudio, ollama, openAi, strict, stubborn, vllmWithoutParser, vllmWithParser } from '../support/model-servers.js';

const resources = useResources();
const NEVER = new AbortController().signal;
const PROMPT = 'Is the call right? Answer Y or N.';
const THINKS = /The model thinks and the server cannot switch it off: set MCP_DECISION_REQUEST_BODY/;

let log = vi.spyOn(console, 'error');

beforeEach(() => { log = vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => void vi.restoreAllMocks());

async function setUp(server: Turn, options: Partial<LlmOptions> = {}) {
	const vllm = await startFakeVllm(resources, { otherwise: server });
	const llm = createLlm({ url: vllm.url, model: 'test-model', retryDelaysMs: [], ...options });

	return { vllm, decide: () => llm.decide(PROMPT, NEVER) };
}

/** What was sent besides the model and the question, such as `max_tokens=16 temperature`. */
const sent = (requests: readonly ChatBody[]): readonly string[] => requests.map(request =>
	Object.entries(request).filter(([name]) => name !== 'model' && name !== 'messages')
		.map(([name, value]) => name.startsWith('max_') ? `${name}=${JSON.stringify(value)}` : name).join(' '));
const ALL = 'temperature reasoning_effort chat_template_kwargs';

describe('a decision of a model that thinks', () => {
	it.each<[string, Turn]>([
		['vLLM with a reasoning parser', vllmWithParser({ answer: 'N' })],
		['LM Studio', lmStudio({ answer: 'N' })],
		['Ollama', ollama({ answer: 'N' }, { canStop: true })],
	])('needs one short request on %s, which is told not to think', async (_name, server) => {
		const { vllm, decide } = await setUp(server);

		expect(await decide()).toEqual({ yes: false, answer: 'N', tries: 1, tokens: 1, fields: ['max_tokens', ...ALL.split(' ')] });
		expect(sent(vllm.requests)).toEqual([`max_tokens=16 ${ALL}`]);
	});

	it.each<[string, Turn, string]>([
		['vLLM without a parser', vllmWithoutParser({ answer: 'N' }, { opened: false }), '</think>\n\nN'],
		['vLLM with a template that opens the thoughts', vllmWithoutParser({ answer: 'N' }, { opened: true }), '</think>\n\nN'],
		['Ollama with a model that always thinks', ollama({ answer: 'N' }, { canStop: false }), 'N'],
		['a server that ignores every switch', stubborn({ answer: 'N' }), 'N'],
	])('gets more room on %s, and its thoughts are never the answer', async (_name, server, ending) => {
		const { vllm, decide } = await setUp(server);
		const decision = await decide();

		expect(decision).toMatchObject({ yes: false, tries: 3, tokens: 16 + 64 + 301 });
		expect(decision.answer.endsWith(ending)).toBe(true);
		expect(sent(vllm.requests)).toEqual([16, 64, 1024].map(tokens => `max_tokens=${tokens} ${ALL}`));
	});

	it.each<[string, Turn]>([
		['in a field of their own', stubborn({ answer: 'Y', thinks: 5000 })],
		['in the text', vllmWithoutParser({ answer: 'Y', thinks: 5000 }, { opened: false })],
		['in the text without their beginning', vllmWithoutParser({ answer: 'Y', thinks: 5000 }, { opened: true })],
	])('cannot be made when the thoughts never end, %s', async (_name, server) => {
		const { vllm, decide } = await setUp(server);

		await expect(decide()).rejects.toThrow(THINKS);
		expect(vllm.requests).toHaveLength(3);
	});
});

describe('a server that refuses a field', () => {
	it('loses exactly that field, as OpenAI names one after the other', async () => {
		const { vllm, decide } = await setUp(openAi({ answer: 'Y', thinks: 40 }));

		expect(await decide()).toMatchObject({ yes: true, tries: 2, fields: ['max_completion_tokens'] });
		expect(sent(vllm.requests)).toEqual([
			`max_tokens=16 ${ALL}`, 'max_tokens=16 temperature reasoning_effort', 'max_completion_tokens=16 temperature reasoning_effort',
			'max_completion_tokens=16 reasoning_effort',
			// The fifth is refused because the thoughts need more room, which is no reason to change a field.
			'max_completion_tokens=16', 'max_completion_tokens=64',
		]);
	});

	it.each([
		['names the field', { status: 400, names: true }], ['names the field with HTTP 422', { status: 422, names: true }], ['does not name it', { status: 400, names: false }],
	])('is remembered, and logged once, when it %s', async (_name, how) => {
		const { vllm, decide } = await setUp(strict({ answer: 'Y' }, how));

		expect(await decide()).toMatchObject({ yes: true, tries: 1, fields: ['max_tokens', 'temperature'] });
		expect(vllm.requests).toHaveLength(3);
		await decide();
		await decide();
		expect(sent(vllm.requests).slice(3)).toEqual(['max_tokens=16 temperature', 'max_tokens=16 temperature']);
		expect(log.mock.calls).toEqual([['The decision layer asks the model with max_tokens, temperature.']]);
	});

	it.each([
		['max_tokens', "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", `max_completion_tokens=16 ${ALL}`],
		['temperature', "'temperature' is not supported with reasoning models.", 'max_tokens=16 reasoning_effort chat_template_kwargs'],
		['the reasoning, in the words of Ollama', 'invalid reasoning value: "none" (must be "minimal", "low", "medium" or "high")', 'max_tokens=16 temperature chat_template_kwargs'],
		['the template', 'enable_thinking is not supported by this chat template', 'max_tokens=16 temperature reasoning_effort'],
	])('is understood from the words alone: %s', async (_name, message, after) => {
		const { vllm, decide } = await setUp({ text: 'Y' });

		vllm.fail({ status: 400, times: 1, body: { error: { message } } });
		await decide();
		expect(sent(vllm.requests)[1]).toBe(after);
	});

	it('is asked five times at most, and nothing is learned when it refuses the question itself', async () => {
		const { vllm, decide } = await setUp({ text: 'Y' });

		vllm.fail({ status: 400, times: 5, body: { error: { message: 'The prompt is too long.' } } });
		await expect(decide()).rejects.toThrow('refused the request (HTTP 400): The prompt is too long.');
		expect(vllm.requests).toHaveLength(5);
		await decide();
		expect(sent(vllm.requests)[5]).toBe(`max_tokens=16 ${ALL}`);
	});

	it('is not one that fails in another way', async () => {
		const { vllm, decide } = await setUp({ text: 'Y' });

		vllm.fail({ status: 401 });
		await expect(decide()).rejects.toThrow('refused access (HTTP 401)');
		expect(vllm.requests).toHaveLength(1);
	});
});

describe('the fields of the operator', () => {
	it('are sent with every decision, in place of ours, and nothing takes them away', async () => {
		const { vllm, decide } = await setUp(openAi({ answer: 'Y', thinks: 5 }), { decisions: { maxTokens: 1024, body: { reasoning_effort: 'low', think: false } } });

		expect(await decide()).toMatchObject({ yes: true, tries: 1 });
		expect(vllm.requests.every(request => 'think' in request && (request as { reasoning_effort?: unknown }).reasoning_effort === 'low')).toBe(true);
		expect(sent(vllm.requests).at(-1)).toBe('max_completion_tokens=16 reasoning_effort think');
	});

	/** Takes no `enable_thinking`, and says so. */
	const noSwitch: Turn = request => (request as ChatBody & { chat_template_kwargs?: object }).chat_template_kwargs && 'enable_thinking' in (request as unknown as { chat_template_kwargs: object }).chat_template_kwargs
		? { status: 400, raw: { error: { message: 'Unknown parameter: chat_template_kwargs.enable_thinking' } } }
		: { text: 'Y' };
	const kwargs = (requests: readonly ChatBody[]) => requests.map(request => (request as ChatBody & { chat_template_kwargs?: unknown }).chat_template_kwargs);

	it.each([
		['a leaf of theirs', { tag: 'x' }],
		['an empty object', {}],
	])('stay when a default beside them in the same object is refused, %s', async (_name, mine) => {
		const { vllm, decide } = await setUp(noSwitch, { decisions: { maxTokens: 16, body: { chat_template_kwargs: mine } } });

		expect((await decide()).yes).toBe(true);
		expect(kwargs(vllm.requests)).toEqual([{ enable_thinking: false, ...mine }, mine]);
		// Learned, so the next question goes without it at once.
		await decide();
		expect(kwargs(vllm.requests).slice(2)).toEqual([mine]);
	});

	it('are not asked again without a default that they replaced', async () => {
		const { vllm, decide } = await setUp(strict({ answer: 'Y' }, { status: 400, names: true }), { decisions: { maxTokens: 16, body: { chat_template_kwargs: { enable_thinking: false } } } });

		await expect(decide()).rejects.toThrow('refused the request (HTTP 400)');

		for (const request of kwargs(vllm.requests)) expect(request).toEqual({ enable_thinking: false });

		// With all of ours, without `reasoning_effort`, without `temperature`, with `max_completion_tokens`. Never the same again.
		expect(vllm.requests).toHaveLength(4);
	});

	it('do not reach the other requests', async () => {
		const vllm = await startFakeVllm(resources);

		await createLlm({ url: vllm.url, decisions: { maxTokens: 64, body: { think: false } } }).chat([{ role: 'user', content: 'Hello' }], [], NEVER);
		expect(vllm.requests[0]).not.toHaveProperty('think');
	});
});

it('never streams a decision, and never sends tools with it', async () => {
	const { vllm, decide } = await setUp(openAi({ answer: 'Y' }));

	await decide();

	for (const request of vllm.requests) for (const field of ['stream', 'tools', 'tool_choice', 'logprobs']) expect(request).not.toHaveProperty(field);
});
