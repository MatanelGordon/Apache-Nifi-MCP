/** What the operator adds to requests to the model server (ADR-0013), against a local endpoint. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { ContextLengthError, createLlm, LlmError, type LlmOptions } from '../../src/agent/llm.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startFakeVllm, type VllmCall } from '../support/fake-vllm.js';

const resources = useResources();
const NEVER = new AbortController().signal;
const HELLO = [{ role: 'user', content: 'Hello' }] as const;
const TOOL = { type: 'function', function: { name: 'overview', description: 'An overview.', parameters: { type: 'object', properties: {} } } } as const;
const TOKEN = 'secret-vllm-token-123';
const HEADERS = { 'X-Tenant': 'tenant-value-7f3a', 'x-route-to': 'route value 9b1c' };
const BODY = { chat_template_kwargs: { enable_thinking: false, tag: 'body-value-55d2' }, provider: { order: ['inside'] } };
const VALUES = ['tenant-value-7f3a', 'route value 9b1c', 'body-value-55d2', TOKEN];

async function setUp(options: Partial<LlmOptions> = {}) {
	const vllm = await startFakeVllm(resources);
	const llm = createLlm({ url: vllm.url, retryDelaysMs: [], ...options });

	return { vllm, llm };
}

const sent = (call: VllmCall | undefined) => JSON.parse(call?.text ?? '') as Record<string, unknown>;

const failureOf = async (work: Promise<unknown>): Promise<LlmError> => {
	const error = await work.then(() => null, (error_: unknown) => error_);

	if (!(error instanceof LlmError)) throw new Error(`Expected an LlmError, got ${String(error)}`);

	return error;
};

describe('additions of the operator', () => {
	it('go with the list of models and with every chat request, beside what the server sends', async () => {
		const { vllm, llm } = await setUp({ token: TOKEN, extraHeaders: HEADERS, extraBody: BODY });

		await llm.chat(HELLO, [TOOL], NEVER);
		await llm.chat(HELLO, [], NEVER);
		expect(vllm.calls.map(call => `${call.method} ${call.path}`)).toEqual(['GET /models', 'POST /chat/completions', 'POST /chat/completions']);

		for (const call of vllm.calls) {
			expect(call.headers).toMatchObject({ 'x-tenant': 'tenant-value-7f3a', 'x-route-to': 'route value 9b1c', authorization: `Bearer ${TOKEN}`, accept: 'application/json', 'content-type': 'application/json' });
		}

		expect(vllm.calls[0]?.text).toBe('');
		expect(sent(vllm.calls[1])).toEqual({ ...BODY, model: 'test-model', messages: HELLO, temperature: 0, tools: [TOOL], tool_choice: 'auto' });
		expect(sent(vllm.calls[2])).toEqual({ ...BODY, model: 'test-model', messages: HELLO, temperature: 0 });
	});

	it('never take the place of what the server sends itself', async () => {
		// The settings refuse these. Even if one got through, the server's own value is sent.
		const { vllm, llm } = await setUp({ model: 'm', token: TOKEN, extraHeaders: { authorization: 'Bearer other' }, extraBody: { model: 'other', messages: [], temperature: 2 } });

		await llm.chat(HELLO, [], NEVER);
		expect(vllm.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(sent(vllm.calls[0])).toMatchObject({ model: 'm', messages: HELLO, temperature: 0 });
	});

	it('leave the requests as they were when there are none', async () => {
		const plain = await setUp({ model: 'm' });
		const empty = await setUp({ model: 'm', extraHeaders: {}, extraBody: {} });

		for (const { vllm, llm } of [plain, empty]) {
			await llm.chat(HELLO, [], NEVER);
			expect(vllm.calls[0]?.text).toBe(JSON.stringify({ model: 'm', messages: HELLO, temperature: 0 }));
		}

		const names = ({ vllm }: typeof plain) => Object.keys(vllm.calls[0]?.headers ?? {}).toSorted();

		expect(names(empty)).toEqual(names(plain));
		expect(names(plain)).not.toContain('authorization');

		empty.vllm.fail({ status: 400, body: { error: { message: 'Unknown field' } } });
		expect((await failureOf(empty.llm.chat(HELLO, [], NEVER))).message).toBe(`The model server at ${empty.vllm.url} refused the request (HTTP 400): Unknown field.`);
	});

	it('go with the questions of the decision layer, in place of its own defaults', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { vllm, llm } = await setUp({
			model: 'm', extraHeaders: HEADERS,
			extraBody: { ...BODY, reasoning_effort: 'low', seed: 1 },
			decisions: { maxTokens: 16, body: { seed: 2 } },
		});

		vllm.script({ text: 'Y' });
		expect((await llm.decide('Is it?', NEVER)).yes).toBe(true);
		expect(vllm.calls[0]?.headers['x-tenant']).toBe('tenant-value-7f3a');
		// The fields of the decision layer replace those for every request.
		expect(sent(vllm.calls[0])).toEqual({ ...BODY, reasoning_effort: 'low', seed: 2, model: 'm', messages: [{ role: 'user', content: 'Is it?' }], max_tokens: 16, temperature: 0 });
	});

	it('keep what a body already has inside an object', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { vllm, llm } = await setUp({ model: 'm', extraBody: { a: { c: 2 } }, decisions: { maxTokens: 16, body: { a: { b: 1 } } } });

		vllm.script({ text: 'Y' });
		await llm.decide('Is it?', NEVER);
		expect(sent(vllm.calls[0])).toMatchObject({ a: { b: 1, c: 2 } });
	});

	it('have MCP_DECISION_REQUEST_BODY over VLLM_EXTRA_BODY over the defaults of the decision layer, at each leaf', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { vllm, llm } = await setUp({
			model: 'm',
			extraBody: { chat_template_kwargs: { extra: 1, both: 'extra' }, reasoning: { effort: 'low', limits: { tokens: 5 } }, stop: ['one', 'two'] },
			decisions: { maxTokens: 16, body: { chat_template_kwargs: { both: 'decision' }, reasoning: { limits: { seconds: 2 } }, stop: ['three'] } },
		});

		vllm.script({ text: 'Y' });
		await llm.decide('Is it?', NEVER);
		expect(sent(vllm.calls[0])).toEqual({
			model: 'm', messages: [{ role: 'user', content: 'Is it?' }], max_tokens: 16, temperature: 0, reasoning_effort: 'none',
			chat_template_kwargs: { enable_thinking: false, extra: 1, both: 'decision' },
			reasoning: { effort: 'low', limits: { tokens: 5, seconds: 2 } },
			stop: ['three'],
		});
	});

	it.each<[string, Record<string, unknown>, unknown]>([
		['one of its leaves', { enable_thinking: true }, { enable_thinking: true }],
		['nothing with an empty object', {}, { enable_thinking: false }],
	])('replace of a default of the decision layer %s', async (_name, chatTemplateKwargs, expected) => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { vllm, llm } = await setUp({ model: 'm', extraBody: { chat_template_kwargs: chatTemplateKwargs } });

		vllm.script({ text: 'Y' });
		await llm.decide('Is it?', NEVER);
		expect(sent(vllm.calls[0]).chat_template_kwargs).toEqual(expected);
	});

	it.each<[string, unknown]>([['null', null], ['an array', ['a']], ['a text', 'text']])('replace a default of the decision layer as a whole with %s', async (_name, value) => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { vllm, llm } = await setUp({ model: 'm', extraBody: { chat_template_kwargs: value } });

		vllm.script({ text: 'Y' });
		await llm.decide('Is it?', NEVER);
		expect(sent(vllm.calls[0]).chat_template_kwargs).toEqual(value);
	});

	const OBJECT_OF_DECISIONS = { chat_template_kwargs: { thinking: false }, provider: { limits: { seconds: 2 } } };

	it.each<[string, unknown]>([['null', null], ['an empty array', []], ['a text', 'off'], ['false', false], ['zero', 0]])(
		'do not bring back a default that VLLM_EXTRA_BODY replaced with %s, under an object of MCP_DECISION_REQUEST_BODY', async (_name, value) => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const { vllm, llm } = await setUp({
				model: 'm',
				extraBody: { chat_template_kwargs: value, provider: { limits: { tokens: 5 } } },
				decisions: { maxTokens: 16, body: OBJECT_OF_DECISIONS },
			});

			vllm.script({ text: 'Y' });
			await llm.decide('Is it?', NEVER);
			expect(sent(vllm.calls[0]).chat_template_kwargs).toEqual({ thinking: false });
			expect(sent(vllm.calls[0]).provider).toEqual({ limits: { tokens: 5, seconds: 2 } });
		},
	);

	it('give up the other defaults, and not one that is already replaced, when the server refuses such a question', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { vllm, llm } = await setUp({ model: 'm', extraBody: { chat_template_kwargs: null }, decisions: { maxTokens: 16, body: OBJECT_OF_DECISIONS } });

		vllm.fail({ status: 400, body: { error: { message: 'Unknown field chat_template_kwargs' } }, times: 2 });
		vllm.script({ text: 'N' });
		expect((await llm.decide('Is it?', NEVER)).yes).toBe(false);

		const bodies = vllm.calls.map(call => sent(call));

		expect(bodies.map(body => body.chat_template_kwargs)).toEqual([{ thinking: false }, { thinking: false }, { thinking: false }]);
		expect(bodies.map(body => [Object.hasOwn(body, 'reasoning_effort'), Object.hasOwn(body, 'temperature')])).toEqual([[true, true], [false, true], [false, false]]);
	});

	it('carry nothing from one request to the next', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const extraBody = { chat_template_kwargs: { tag: 'x' }, list: [{ n: 1 }] };
		const decisionBody = { chat_template_kwargs: { other: 'y' } };
		const { vllm, llm } = await setUp({ model: 'm', extraBody, decisions: { maxTokens: 16, body: decisionBody } });

		await llm.chat(HELLO, [], NEVER);
		vllm.script({ text: 'Y' });
		await llm.decide('Is it?', NEVER);
		await llm.chat(HELLO, [], NEVER);
		vllm.script({ text: 'Y' });
		await llm.decide('Is it?', NEVER);

		const [before, first, after, second] = vllm.calls.map(call => sent(call));

		// The defaults and the fields for decisions stay out of the other requests.
		expect(before?.chat_template_kwargs).toEqual({ tag: 'x' });
		expect(after).toEqual(before);
		expect(first?.chat_template_kwargs).toEqual({ enable_thinking: false, tag: 'x', other: 'y' });
		expect(second).toEqual(first);
		expect(extraBody).toEqual({ chat_template_kwargs: { tag: 'x' }, list: [{ n: 1 }] });
		expect(decisionBody).toEqual({ chat_template_kwargs: { other: 'y' } });
	});

	it('do not merge into the messages and tools that the server sends', async () => {
		// Arrays, so each is sent as the server made it. The settings refuse these names anyway.
		const { vllm, llm } = await setUp({ model: 'm', extraBody: { messages: [{ role: 'user', name: 'other' }], tools: [{ function: { strict: true } }], tool_choice: { type: 'function' } } });

		await llm.chat(HELLO, [TOOL], NEVER);
		expect(sent(vllm.calls[0])).toEqual({ model: 'm', messages: HELLO, temperature: 0, tools: [TOOL], tool_choice: 'auto' });
	});

	it('are never given up when the server refuses a decision question', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { vllm, llm } = await setUp({ model: 'm', extraBody: BODY, decisions: { maxTokens: 16, body: {} } });

		vllm.fail({ status: 400, body: { error: { message: 'Unknown field' } }, times: 2 });
		vllm.script({ text: 'N' });
		expect((await llm.decide('Is it?', NEVER)).yes).toBe(false);
		expect(vllm.requests).toHaveLength(3);

		for (const call of vllm.calls) expect(sent(call)).toMatchObject(BODY);

		expect(sent(vllm.calls[2])).not.toHaveProperty('reasoning_effort');
	});

	/** A server or a proxy that repeats what it was sent, in its own spelling and cut anywhere. */
	const echo = { error: { message: `bad tenant-value-7f3a ROUTE%20VALUE route value 9b1c body-value-55d2 ${TOKEN}`, param: 'tenant-value-7f3a' } };

	it.each([
		[400, 'refused the request (HTTP 400).'],
		[401, 'refused access (HTTP 401). Check VLLM_TOKEN.'],
		[404, 'has no /chat/completions (HTTP 404).'],
		[422, 'refused the request (HTTP 422).'],
		[429, 'answered HTTP 429.'],
		[503, 'answered HTTP 503.'],
	])('leave no trace in the error after HTTP %i, because the words of the server are left out', async (status, message) => {
		for (const extras of [{ extraHeaders: HEADERS }, { extraBody: BODY }]) {
			const { vllm, llm } = await setUp({ model: 'm', token: TOKEN, ...extras });

			vllm.fail({ status, body: echo });
			const error = await failureOf(llm.chat(HELLO, [], NEVER));
			const shown = `${error.message}\n${inspect(error, { depth: 10, showHidden: false })}`;

			expect(error.message).toContain(`The model server at ${vllm.url} ${message}`);

			for (const value of [...VALUES, 'ROUTE%20VALUE', 'bad ']) expect(shown).not.toContain(value);
		}
	});

	it('leave no trace when the answer is no JSON, or when there is none', async () => {
		const { vllm, llm } = await setUp({ model: 'm', extraHeaders: HEADERS, extraBody: BODY });

		vllm.fail({ status: 200, body: 'tenant-value-7f3a body-value-55d2' });
		const unreadable = await failureOf(llm.chat(HELLO, [], NEVER));
		const gone = await failureOf(createLlm({ url: 'http://127.0.0.1:9/v1', model: 'm', extraHeaders: HEADERS, extraBody: BODY, retryDelaysMs: [] }).chat(HELLO, [], NEVER));

		for (const value of VALUES) expect(inspect([unreadable, gone], { depth: 10 })).not.toContain(value);
	});

	it('say why the words of the server are missing', async () => {
		const { vllm, llm } = await setUp({ model: 'm', extraHeaders: HEADERS });

		vllm.fail({ status: 400, body: echo });
		expect((await failureOf(llm.chat(HELLO, [], NEVER))).message)
			.toBe(`The model server at ${vllm.url} refused the request (HTTP 400). Its own words are left out, because VLLM_EXTRA_HEADERS or VLLM_EXTRA_BODY is set and they could repeat a value. Its log has them.`);
	});

	it('still tell a request that is too long from one that is wrong', async () => {
		const { vllm, llm } = await setUp({ model: 'm', extraHeaders: HEADERS });

		vllm.fail({ status: 400, body: { error: { message: 'This is longer than the maximum model length of 100 tokens. tenant-value-7f3a' } } });
		const error = await failureOf(llm.chat(HELLO, [], NEVER));

		expect(error).toBeInstanceOf(ContextLengthError);
		expect(error.message).not.toContain('tenant-value-7f3a');
	});

	it('are not carried along a redirect to another address', async () => {
		const elsewhere = await startFakeVllm(resources);
		const server = createServer((_, response) => { response.writeHead(307, { location: `${elsewhere.url}/chat/completions` }).end(); });

		await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
		resources.defer(() => new Promise<void>(resolve => {
			server.closeAllConnections();
			server.close(() => resolve());
		}));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
		const error = await failureOf(createLlm({ url, model: 'm', extraHeaders: HEADERS, retryDelaysMs: [1] }).chat(HELLO, [], NEVER));

		expect(error.message).toBe(`The model server at ${url} answered with a redirect (HTTP 307). It is not followed while VLLM_EXTRA_HEADERS or VLLM_EXTRA_BODY is set. Set VLLM_URL to the final address.`);
		expect(elsewhere.calls).toEqual([]);

		// Without additions, as before.
		await createLlm({ url, model: 'm' }).chat(HELLO, [], NEVER);
		expect(elsewhere.calls).toHaveLength(1);
	});
});
