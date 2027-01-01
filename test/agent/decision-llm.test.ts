import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { parseYesNo } from '../../src/agent/decision-request.js';
import { createLlm, UnclearAnswer } from '../../src/agent/llm.js';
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
	it.each(['Y', 'y', 'Yes.', 'YES', '"Y"', '**Y**', 'Y\n', ' y ', 'Y. The call stops what was named.', 'Yes, that is right',
		'<think>\nIs it N? No.\n</think>\n\nY', '<THINK></THINK>Y', '<thinking>N</thinking> **Yes**', '<reasoning>N</reasoning>\nY', '<think>N</think><think>N</think>Y',
		'N is not right, so\n</think>\n\nY', '```\nY\n```', '```text\nY\n```', '```Y```', '- Y'])('is yes: %j', text => {
		expect(parseYesNo(text)).toBe(true);
	});

	it.each(['N', '"N"', ' n ', 'No.', 'NO', '‘n’', 'N\n\nIt starts it instead.', 'No, because it starts it.', 'Y? Let me see.</think>N', '`N`'])('is no: %j', text => {
		expect(parseYesNo(text)).toBe(false);
	});

	it.each(['', ' \n', '.', 'Yellow', 'Nothing', 'Y/N', 'The answer is Y', '<think>Y', '<think> Y', '<think>Y</think>', 'Y</think>', 'Not sure', 'Yes/No', '{"answer":"Y"}', '1', 'Maybe'])('is neither: %j', text => {
		expect(parseYesNo(text)).toBeUndefined();
	});
});

describe('a decision of the model', () => {
	it.each([['Y', true], ['No.', false]])('takes one short question without randomness (%s)', async (text, yes) => {
		const { vllm, llm } = await setUp({ text });

		expect(await llm.decide(PROMPT, NEVER)).toMatchObject({ yes, answer: text, tries: 1 });
		expect(vllm.requests).toEqual([{
			model: 'test-model', messages: [{ role: 'user', content: PROMPT }], temperature: 0, max_tokens: 16,
			chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none',
		}]);
	});

	it.each<[string, Turn]>([
		['empty', { text: '' }], ['missing', { text: null }], ['only thought', thoughtOnly], ['something else', { text: 'Let me think' }],
	])('is asked for once more, with more room, when the answer is %s', async (_what, first) => {
		const { vllm, llm } = await setUp(first, { text: 'N' });

		expect(await llm.decide(PROMPT, NEVER)).toMatchObject({ yes: false, answer: 'N', tries: 2 });
		const [once, again] = vllm.requests;

		expect(vllm.requests).toHaveLength(2);
		expect(again).toEqual({ ...once, max_tokens: 64 });
	});

	it.each<[string, Turn, string]>([
		['only thoughts', thoughtOnly, 'The model thinks and the server cannot switch it off: set MCP_DECISION_REQUEST_BODY or serve a non-thinking model.'],
		['something else', { text: 'Yellow' }, 'The model wrote something else. Use another model.'],
	])('cannot be made when there is %s with all the room there is', async (_what, turn, advice) => {
		const { vllm, llm } = await setUp(turn, turn, turn, { text: 'Y' });
		const error = await llm.decide(PROMPT, NEVER).catch((error_: unknown) => error_);

		expect(error).toBeInstanceOf(UnclearAnswer);
		expect((error as Error).message).toBe(`The model server at ${vllm.url} gave no usable Y or N, asked 3 times. ${advice}`);
		expect(vllm.requests.map(request => request.max_tokens)).toEqual([16, 64, 1024]);
	});

	it.each([[16, [16]], [64, [16, 64]], [300, [16, 64, 300]]])('takes at most %i tokens when the settings say so', async (maxTokens, rooms) => {
		const vllm = await startFakeVllm(resources, { otherwise: { text: '' } });

		await expect(createLlm({ url: vllm.url, decisions: { maxTokens, body: {} } }).decide(PROMPT, NEVER)).rejects.toThrow(UnclearAnswer);
		expect(vllm.requests.map(request => request.max_tokens)).toEqual(rooms);
	});

	it('cannot be made when the server fails or is cancelled', async () => {
		const { vllm, llm } = await setUp({ raw: { nothing: true } });

		await expect(llm.decide(PROMPT, NEVER)).rejects.toThrow('not a chat completion');
		vllm.fail({ status: 400, body: { error: { message: 'Bad' } } });
		await expect(llm.decide(PROMPT, NEVER)).rejects.toThrow('refused the request (HTTP 400): Bad.');
		await expect(llm.decide(PROMPT, AbortSignal.abort(new Error('Cancelled')))).rejects.toThrow('Cancelled');
	});
});
