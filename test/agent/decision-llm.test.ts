import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { createLlm, parseYesNo, UnclearAnswer } from '../../src/agent/llm.js';
import { startFakeVllm, type Turn } from '../support/fake-vllm.js';

const resources = useResources();
const NEVER = new AbortController().signal;
const PROMPT = 'Is the call right? Answer Y or N.';
/** LM Studio and vLLM put what a model thinks into a field of its own. */
const thoughtOnly: Turn = { raw: { choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'Y' } }] } };

async function setUp(...turns: readonly Turn[]) {
	const vllm = await startFakeVllm(resources, { turns });
	return { vllm, llm: createLlm({ url: vllm.url, model: 'test-model', temperature: 0.9, retryDelaysMs: [] }) };
}

describe('the answer to a yes or no question', () => {
	it.each(['Y', 'y', 'Yes.', 'YES', '"Y"', '**Y**', 'Y\n', ' y ', 'Y. The call stops what was named.', 'Yes, that is right'])('is yes: %j', text => {
		expect(parseYesNo(text)).toBe(true);
	});

	it.each(['N', '"N"', ' n ', 'No.', 'NO', '‘n’', 'N\n\nIt starts it instead.'])('is no: %j', text => {
		expect(parseYesNo(text)).toBe(false);
	});

	it.each(['', ' \n', '.', 'Yellow', 'Nothing', 'Y/N', 'The answer is Y', '<think>Y', '{"answer":"Y"}', '1', 'Maybe'])('is neither: %j', text => {
		expect(parseYesNo(text)).toBeUndefined();
	});
});

/** Which of the fields that switch thinking off each request had. */
const fieldsOf = (requests: readonly object[]): readonly string[] =>
	requests.map(request => ['chat_template_kwargs', 'reasoning_effort'].filter(field => field in request).join(' '));
const BOTH = 'chat_template_kwargs reasoning_effort';
const refused = { status: 400, body: { error: { message: 'Unknown field' } } };

describe('a server that refuses the fields that switch thinking off', () => {
	it.each([
		[1, [BOTH, 'chat_template_kwargs'], 'chat_template_kwargs'],
		[2, [BOTH, 'chat_template_kwargs', ''], ''],
	])('is asked with fewer of them after %i refusals, and from then on right away', async (times, first, later) => {
		const { vllm, llm } = await setUp({ text: 'Y' }, { text: '' }, { text: 'N' });
		vllm.fail({ ...refused, times });
		expect(await llm.decide(PROMPT, NEVER)).toEqual({ yes: true, answer: 'Y' });
		expect(fieldsOf(vllm.requests)).toEqual(first);
		// Also when the answer has to be asked for twice.
		expect(await llm.decide(PROMPT, NEVER)).toEqual({ yes: false, answer: 'N' });
		expect(fieldsOf(vllm.requests)).toEqual([...first, later, later]);
	});

	it('is not taken for one when it refuses the request without them too', async () => {
		const { vllm, llm } = await setUp({ text: 'Y' });
		vllm.fail({ ...refused, times: 3 });
		await expect(llm.decide(PROMPT, NEVER)).rejects.toThrow('refused the request (HTTP 400): Unknown field.');
		await llm.decide(PROMPT, NEVER);
		expect(fieldsOf(vllm.requests)).toEqual([BOTH, 'chat_template_kwargs', '', BOTH]);
	});

	it('is not taken for one when it fails in another way', async () => {
		const { vllm, llm } = await setUp();
		vllm.fail({ status: 401 });
		await expect(llm.decide(PROMPT, NEVER)).rejects.toThrow('refused access (HTTP 401)');
		expect(vllm.requests).toHaveLength(1);
	});
});

describe('a decision of the model', () => {
	it.each([['Y', true], ['No.', false]])('takes one short question without randomness (%s)', async (text, yes) => {
		const { vllm, llm } = await setUp({ text });
		expect(await llm.decide(PROMPT, NEVER)).toEqual({ yes, answer: text });
		expect(vllm.requests).toEqual([{
			model: 'test-model', messages: [{ role: 'user', content: PROMPT }], temperature: 0, max_tokens: 16,
			chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none',
		}]);
	});

	it.each<[string, Turn]>([
		['empty', { text: '' }], ['missing', { text: null }], ['only thought', thoughtOnly], ['something else', { text: 'Let me think' }],
	])('is asked for once more, with more room, when the answer is %s', async (_what, first) => {
		const { vllm, llm } = await setUp(first, { text: 'N' });
		expect(await llm.decide(PROMPT, NEVER)).toEqual({ yes: false, answer: 'N' });
		const [once, again] = vllm.requests;
		expect(vllm.requests).toHaveLength(2);
		expect(again).toEqual({ ...once, max_tokens: 64 });
	});

	it('cannot be made when the second answer is unclear too', async () => {
		const { vllm, llm } = await setUp(thoughtOnly, { text: 'Yellow' }, { text: 'Y' });
		const error = await llm.decide(PROMPT, NEVER).catch((failure: unknown) => failure);
		expect(error).toBeInstanceOf(UnclearAnswer);
		expect(error).toMatchObject({
			answer: 'Yellow',
			message: `The model server at ${vllm.url} gave no usable Y or N, asked twice. If the model thinks before it answers, switch that off.`,
		});
		expect(vllm.requests).toHaveLength(2);
	});

	it('cannot be made when the server fails or is cancelled', async () => {
		const { vllm, llm } = await setUp({ raw: { nothing: true } });
		await expect(llm.decide(PROMPT, NEVER)).rejects.toThrow('not a chat completion');
		vllm.fail({ status: 400, body: { error: { message: 'Bad' } } });
		await expect(llm.decide(PROMPT, NEVER)).rejects.toThrow('refused the request (HTTP 400): Bad.');
		await expect(llm.decide(PROMPT, AbortSignal.abort(new Error('Cancelled')))).rejects.toThrow('Cancelled');
	});
});
