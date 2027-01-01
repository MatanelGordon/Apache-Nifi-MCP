import { NiFiError, SqlError, TooManyAnalyses, type JobManager, type NiFiClient } from 'nifi-analyzer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createChangeLog } from '../../src/agent/change-log.js';
import { createLlm } from '../../src/agent/llm.js';
import { MAX_RESULT_CHARS, runAgent, type AgentRun } from '../../src/agent/loop.js';
import { defineTool, type AgentTool, type ToolContext } from '../../src/agent/tool.js';
import { ChangeError } from '../../src/changes/resolve.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startFakeVllm, toolResults, toolsOffered, type Turn } from '../support/fake-vllm.js';

const resources = useResources();

afterEach(() => {
	vi.restoreAllMocks();
});

const echo = defineTool({
	name: 'echo',
	description: 'Says the text again.',
	input: { text: z.string(), times: z.number().int().optional() },
	changesNiFi: false,
	run: async ({ text, times }) => text.repeat(times ?? 1),
});

const clock = defineTool({
	name: 'clock',
	description: 'Says the time.',
	input: {},
	changesNiFi: false,
	run: async () => 'Noon',
});

/** Throws what it is told to. */
const failing = (error: unknown): AgentTool => defineTool({
	name: 'fail', description: 'Fails.', input: {}, changesNiFi: false,
	run: async () => { throw error; },
});

/** Not needed by the tools of these tests, which do not use NiFi. */
function bareContext(signal: AbortSignal = new AbortController().signal): ToolContext {
	return {
		client: {} as NiFiClient, owner: 'test', jobs: {} as JobManager,
		schemaDoc: async () => '', changes: createChangeLog(), signal, progress: () => {},
	};
}

async function setUp(turns: readonly Turn[], options: Partial<AgentRun> = {}) {
	const vllm = await startFakeVllm(resources, { turns });
	let progress: readonly string[] = [];
	const run: AgentRun = {
		llm: createLlm({ url: vllm.url, model: 'm', retryDelaysMs: [] }),
		tools: [echo, clock],
		system: 'You are a test.',
		request: 'Say hello.',
		context: bareContext(options.signal),
		maxSteps: 5,
		signal: new AbortController().signal,
		onProgress: message => { progress = [...progress, message]; },
		...options,
	};

	return { vllm, run, progress: () => progress };
}

describe('the agent', () => {
	it('calls the tools in order, shows the model their results, and returns its answer', async () => {
		const { vllm, run, progress } = await setUp([
			{ calls: [{ name: 'echo', arguments: { text: 'hi', times: 2 }, id: 'a' }, { name: 'clock', id: 'b' }], text: 'Let me see.' },
			{ calls: [{ name: 'echo', arguments: { text: 'again' } }] },
			{ text: '  Hello at noon.  ' },
		]);

		expect(await runAgent(run)).toBe('Hello at noon.');
		expect(progress()).toEqual(['Step 1: echo', 'Step 1: clock', 'Step 2: echo']);
		const [first, second, third] = vllm.requests;

		expect(first?.messages).toEqual([{ role: 'system', content: 'You are a test.' }, { role: 'user', content: 'Say hello.' }]);
		expect(toolsOffered(first)).toEqual(['echo', 'clock']);
		expect(first?.tools?.[0]?.function.parameters).toEqual({
			type: 'object', properties: { text: { type: 'string' }, times: { type: 'integer', minimum: expect.any(Number), maximum: expect.any(Number) } },
			required: ['text'],
		});
		expect(second?.messages.slice(2)).toEqual([
			{ role: 'assistant', content: 'Let me see.', tool_calls: [
				{ id: 'a', type: 'function', function: { name: 'echo', arguments: '{"text":"hi","times":2}' } },
				{ id: 'b', type: 'function', function: { name: 'clock', arguments: '{}' } },
			] },
			{ role: 'tool', tool_call_id: 'a', name: 'echo', content: 'hihi' },
			{ role: 'tool', tool_call_id: 'b', name: 'clock', content: 'Noon' },
		]);
		expect(toolResults(third)).toEqual(['hihi', 'Noon', 'again']);
	});

	it('tells the model what was wrong with a call, and goes on', async () => {
		const { vllm, run } = await setUp([
			{ calls: [
				{ name: 'delete_everything', arguments: {} },
				{ name: 'echo', arguments: 'text=hi' },
				{ name: 'echo', arguments: '[1, 2]' },
				{ name: 'echo', arguments: { text: 5, colour: 'red' } },
				{ name: 'echo', arguments: { times: 2 } },
				{ name: 'clock', arguments: 'not json' },
				{ name: 'echo', arguments: JSON.stringify(JSON.stringify({ text: 'wrapped' })) },
				{ name: 'clock', arguments: '' },
			] },
			{ text: 'Done.' },
		]);

		expect(await runAgent(run)).toBe('Done.');
		expect(toolResults(vllm.requests[1])).toEqual([
			'Error: there is no tool called “delete_everything”. The tools are: echo, clock.',
			'Error: the arguments of echo are not a JSON object. Fields of echo: text (required), times.',
			'Error: the arguments of echo are not a JSON object. Fields of echo: text (required), times.',
			'Error: wrong arguments for echo. text: Invalid input: expected string, received number. Unknown fields: colour. Fields of echo: text (required), times.',
			'Error: wrong arguments for echo. text: Invalid input: expected string, received undefined. Fields of echo: text (required), times.',
			'Error: the arguments of clock are not a JSON object. clock takes no arguments: send {}.',
			'wrapped',
			'Noon',
		]);
	});

	it('names the fields of a tool whose fields are all optional', async () => {
		const optional = defineTool({ name: 'list', description: 'Lists.', input: { limit: z.number().optional() }, changesNiFi: false, run: async () => 'none' });
		const { vllm, run } = await setUp([{ calls: [{ name: 'list', arguments: { limit: 'ten' } }] }, { text: 'Done.' }], { tools: [optional] });

		await runAgent(run);
		expect(toolResults(vllm.requests[1])).toEqual(['Error: wrong arguments for list. limit: Invalid input: expected number, received string. Fields of list: limit.']);
	});

	it.each([
		['a change that cannot be made', new ChangeError('There is no processor called “X”.'), 'Error: There is no processor called “X”.'],
		['a refusal of NiFi', new NiFiError('forbidden', 'NiFi refused access.', 403), 'Error: NiFi refused access.'],
		['a wrong query', new SqlError('There is no column “x”.'), 'Error: There is no column “x”.'],
		['too many analyses', new TooManyAnalyses('Two analyses run already.'), 'Error: Two analyses run already.'],
	])('passes %s on to the model', async (_, error, result) => {
		const { vllm, run } = await setUp([{ calls: [{ name: 'fail' }] }, { text: 'It failed.' }], { tools: [failing(error)] });

		expect(await runAgent(run)).toBe('It failed.');
		expect(toolResults(vllm.requests[1])).toEqual([result]);
	});

	it('keeps the details of an unexpected failure in the log, not in the result', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { vllm, run } = await setUp([{ calls: [{ name: 'fail' }] }, { text: 'It failed.' }], { tools: [failing(new TypeError('x is undefined'))] });

		await runAgent(run);
		expect(toolResults(vllm.requests[1])).toEqual(['Error: the tool fail failed unexpectedly. Try another way, or say in your answer that this part could not be done.']);
		expect(logged).toHaveBeenCalledWith('The tool fail failed:', expect.any(TypeError));
	});

	it('keeps the stack and cause of a tool failure while masking both', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const context = { ...bareContext(), mask: (text: string) => text.replaceAll('test-secret', '***') };
		const error = new TypeError('outer test-secret', { cause: new Error('inner test-secret') });
		const { run } = await setUp([{ calls: [{ name: 'fail' }] }, { text: 'It failed.' }], { context, tools: [failing(error)] });

		await runAgent(run);
		expect(logged).toHaveBeenCalledWith('The tool fail failed:', expect.stringMatching(/TypeError: outer \*{3}.*at .*Error: inner \*{3}/s));
		expect(logged.mock.calls[0]?.[1]).not.toContain('test-secret');
	});

	it('masks a secret that straddles the cut in a long tool result', async () => {
		const secret = 'only-for-NiFi';
		const context = { ...bareContext(), mask: (text: string) => text.replaceAll(secret, '***') };
		const text = 'x'.repeat(MAX_RESULT_CHARS - 8) + secret;
		const { vllm, run } = await setUp([{ calls: [{ name: 'echo', arguments: { text } }] }, { text: 'Done.' }], { context });

		await runAgent(run);
		expect(toolResults(vllm.requests[1])[0]?.slice(-3)).toBe('***');
	});

	it.each([1, 2])('masks passwords with spaces before trimming the answer (maxSteps %i)', async maxSteps => {
		const context = { ...bareContext(), mask: (text: string) => text.replaceAll(' spaced secret ', '***') };
		const { run } = await setUp([{ calls: [{ name: 'clock' }] }, { text: ' spaced secret ' }], { context, maxSteps });

		expect(await runAgent(run)).toBe('***');
	});

	it('cuts a long result and says so', async () => {
		const { vllm, run } = await setUp([{ calls: [{ name: 'echo', arguments: { text: 'x', times: MAX_RESULT_CHARS + 1 } }, { name: 'echo', arguments: { text: 'y', times: MAX_RESULT_CHARS } }] }, { text: 'Long.' }]);

		await runAgent(run);
		const [long, exact] = toolResults(vllm.requests[1]);

		expect(long).toBe(`${'x'.repeat(MAX_RESULT_CHARS)}\n\n[Cut: the result has ${MAX_RESULT_CHARS + 1} characters and only the first ${MAX_RESULT_CHARS} are shown. Ask for less, such as a smaller group, a narrower search or fewer rows.]`);
		expect(exact).toBe('y'.repeat(MAX_RESULT_CHARS));
	});

	it('asks again after an empty answer', async () => {
		const { vllm, run } = await setUp([{ text: '   ' }, { text: null }, { text: 'Hello.' }]);

		expect(await runAgent(run)).toBe('Hello.');
		expect(vllm.requests[2]?.messages.slice(2)).toEqual([
			{ role: 'assistant', content: '   ' },
			{ role: 'user', content: 'Your last answer was empty. Call a tool, or answer the request.' },
			{ role: 'assistant', content: '' },
			{ role: 'user', content: 'Your last answer was empty. Call a tool, or answer the request.' },
		]);
	});

	it('asks for an answer without tools once the steps are used up', async () => {
		const forever: Turn = { calls: [{ name: 'clock' }] };
		const { vllm, run } = await setUp([forever, forever, { text: 'It is noon, but I ran out of steps.' }], { maxSteps: 2 });

		expect(await runAgent(run)).toBe('It is noon, but I ran out of steps.');
		expect(vllm.requests).toHaveLength(3);
		const last = vllm.requests.at(2);

		expect(toolsOffered(last)).toEqual([]);
		expect(last?.messages.at(-1)).toEqual({ role: 'user', content: 'You have used all 2 steps, so no more tools can be called. Answer the request now with what you found, and say what is left undone.' });
	});

	it('says so when even then no answer comes', async () => {
		const { run } = await setUp([{ calls: [{ name: 'clock' }] }, { text: '' }], { maxSteps: 1 });

		expect(await runAgent(run)).toBe('The model did not come to an answer within 1 step.');
	});

	it('stops at once when the call is cancelled, without waiting for a tool that reads', async () => {
		const stop = new AbortController();
		const slow = defineTool({ name: 'slow', description: 'Slow.', input: {}, changesNiFi: false, run: () => new Promise<string>(resolve => { setTimeout(() => resolve('late'), 5000); }) });
		const { vllm, run } = await setUp([{ calls: [{ name: 'slow' }, { name: 'clock' }] }], { tools: [slow, clock], signal: stop.signal, context: bareContext(stop.signal) });
		const answer = runAgent(run);

		setTimeout(() => stop.abort(new Error('Cancelled')), 50);
		await expect(answer).rejects.toThrow('Cancelled');
		expect(vllm.requests).toHaveLength(1);
	});

	it('lets a change run to its end when the call is cancelled, so that the log is complete', async () => {
		const stop = new AbortController();
		const change = defineTool({
			name: 'change', description: 'Changes.', input: {}, changesNiFi: true,
			run: async (_, context) => {
				stop.abort(new Error('Cancelled'));
				await new Promise(resolve => { setTimeout(resolve, 20); });
				context.changes.record('Started “A”.');

				return 'Done.';
			},
		});
		const { run } = await setUp([{ calls: [{ name: 'change' }, { name: 'change' }] }], { tools: [change], signal: stop.signal, context: bareContext(stop.signal), changeScope: 'any' });

		await expect(runAgent(run)).rejects.toThrow('Cancelled');
		expect(run.context.changes.lines()).toEqual(['Started “A”.']);
	});

	it('does not start after the call was cancelled', async () => {
		const stop = new AbortController();

		stop.abort(new Error('Cancelled'));
		const { vllm, run } = await setUp([], { signal: stop.signal });

		await expect(runAgent(run)).rejects.toThrow('Cancelled');
		expect(vllm.calls).toEqual([]);
	});

	it('turns a failure of a tool after cancellation into the cancellation', async () => {
		const stop = new AbortController();
		const change = defineTool({
			name: 'change', description: 'Changes.', input: {}, changesNiFi: true,
			run: async () => {
				stop.abort(new Error('Cancelled'));
				throw new ChangeError('Stopped half way.');
			},
		});
		const { run } = await setUp([{ calls: [{ name: 'change' }] }], { tools: [change], signal: stop.signal, context: bareContext(stop.signal), changeScope: 'any' });

		await expect(runAgent(run)).rejects.toThrow('Cancelled');
	});

	it('runs out of steps after cancellation without asking the model', async () => {
		const stop = new AbortController();
		const last = defineTool({ name: 'last', description: 'Last.', input: {}, changesNiFi: true, run: async () => {
			stop.abort(new Error('Cancelled'));

			return 'ok';
		} });
		const { vllm, run } = await setUp([{ calls: [{ name: 'last' }] }], { tools: [last], maxSteps: 1, signal: stop.signal, context: bareContext(stop.signal), changeScope: 'any' });

		await expect(runAgent(run)).rejects.toThrow('Cancelled');
		expect(vllm.requests).toHaveLength(1);
	});
});
