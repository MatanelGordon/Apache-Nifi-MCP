import { NiFiError, SqlError, TooManyAnalyses, type JobManager, type NiFiClient } from 'nifi-analyzer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createChangeLog } from '../../src/agent/change-log.js';
import { estimateTokens } from '../../src/agent/context.js';
import { createLlm, type Llm } from '../../src/agent/llm.js';
import { callTool, MAX_RESULT_CHARS, runAgent, type AgentRun } from '../../src/agent/loop.js';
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
		contextTokens: 16_384,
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

	it('applies the same result limit when a tool is called directly', async () => {
		const args = JSON.stringify({ text: 'x', times: MAX_RESULT_CHARS + 1 });
		const call = { id: 'a', type: 'function' as const, function: { name: 'echo', arguments: args } };
		const result = await callTool([echo], call, bareContext(), { request: 'Echo.', mode: 'named' });
		const text = typeof result === 'string' ? result : result.content;

		expect(text.indexOf('\n\n[Cut:')).toBe(MAX_RESULT_CHARS);
	});

	it('cuts a long result and says so', async () => {
		const { vllm, run } = await setUp([{ calls: [{ name: 'echo', arguments: { text: 'x', times: MAX_RESULT_CHARS + 1 } }, { name: 'echo', arguments: { text: 'y', times: MAX_RESULT_CHARS } }] }, { text: 'Long.' }]);

		await runAgent(run);
		const [long, exact] = toolResults(vllm.requests[1]);

		expect(long).toBe(`${'x'.repeat(MAX_RESULT_CHARS)}\n\n[Cut: the result has ${MAX_RESULT_CHARS + 1} characters and only the first ${MAX_RESULT_CHARS} are shown. Ask for less, such as a smaller group, a narrower search or fewer rows.]`);
		expect(exact).toBe('y'.repeat(MAX_RESULT_CHARS));
	});

	it('reports the original length when the context cuts a result already at the individual limit', async () => {
		const { vllm, run } = await setUp([
			{ calls: [{ name: 'echo', arguments: { text: 'x', times: 20_000 } }] },
			{ text: 'Long.' },
		], { contextTokens: 4100 });

		await runAgent(run);
		const [result] = toolResults(vllm.requests[1]);

		expect(result).toMatch(/^x+\n\n\[Cut: the result has 20000 characters/);
		expect(result?.match(/\[Cut:/g)).toHaveLength(1);
		expect(result).toContain('a smaller group, a narrower search or fewer rows');
	});

	it.each([
		['done', 'Change recorded. Do not repeat it.'],
		['partial', 'Change may be partial. Do not repeat it.'],
		['failed', 'No change recorded. Check NiFi before trying again.'],
		['refused', 'Change refused. Explain the scope limit. Do not retry.'],
	])('keeps the outcome of a change when cutting and omitting its result (%s)', async (outcome, advice) => {
		const change = defineTool({
			name: 'change', description: 'Changes.', input: {}, changesNiFi: true,
			targets: async () => [{ label: 'x'.repeat(3000), names: ['Deliver'] }],
			run: async (_, context) => {
				if (outcome === 'failed') throw new ChangeError('x'.repeat(3000));

				context.changes.record('Stopped Deliver.');

				if (outcome === 'partial') throw new ChangeError('x'.repeat(3000));

				return `Done: ${  'x'.repeat(3000)}`;
			},
		});
		const { vllm, run } = await setUp([
			{ calls: [{ name: 'change' }] },
			{ calls: [{ name: 'echo', arguments: { text: 'y', times: 1200 } }] },
			{ text: 'Finished.' },
		], { tools: [change, echo], request: outcome === 'refused' ? 'Stop Billing.' : 'Stop Deliver.', contextTokens: 1350 });

		await runAgent(run);
		const [cut] = toolResults(vllm.requests[1]);
		const [omitted] = toolResults(vllm.requests[2]);

		expect(cut).toContain('[Cut:');
		expect(omitted).toContain('[Omitted');

		for (const result of [cut, omitted]) {
			expect(result).toContain(advice);
			expect(result).not.toMatch(/Ask for less|Call it again/);
		}

		expect(run.context.changes.lines()).toEqual(outcome === 'refused' || outcome === 'failed' ? [] : ['Stopped Deliver.']);
	});

	it('keeps a short error and a new id when a longer failed read can be omitted', async () => {
		const reason = 'NiFi refused to stop the processor “Deliver” (HTTP 409). Nothing was changed. '.padEnd(169, 'x');
		const stop = defineTool({
			name: 'stop', description: 'Stops.', input: {}, changesNiFi: true,
			run: async () => { throw new ChangeError(reason); },
		});
		const done = `${'Done: Created group “Archive” in '.padEnd(130, 'x')  } id 12345678-1234-1234-1234-123456789012`;
		const change = defineTool({
			name: 'change', description: 'Changes.', input: {}, changesNiFi: true,
			run: async (_, context) => {
				context.changes.record(done);

				return done;
			},
		});
		const { run, vllm } = await setUp([
			{ calls: [{ name: 'stop' }, { name: 'change' }, { name: 'fail' }] },
			{ calls: [{ name: 'echo', arguments: { text: 'a', times: 4000 } }] },
			{ text: 'Finished.' },
		], { tools: [stop, change, failing(new ChangeError('x'.repeat(5000))), echo], changeScope: 'any', contextTokens: 3500 });

		await runAgent(run);
		const [error, created, failed] = toolResults(vllm.requests[2]);

		expect(error).toBe(`Error: ${reason}`);
		expect(created).toBe(done);
		expect(failed).toContain('Read failed');
	});

	it.each([1, 5])('recovers once from a context length refusal without running tools again (step limit %i)', async maxSteps => {
		const { run, vllm } = await setUp([
			() => {
				vllm.fail({ status: 400, body: { error: { message: "This model's maximum context length is 32768 tokens." } }, times: 1 });

				return { calls: [{ name: 'echo', arguments: { text: 'a', times: 12_000 } }] };
			},
			{ text: 'Enough.', calls: [{ name: 'clock' }] },
		], { maxSteps });

		expect(await runAgent(run)).toBe('Enough.');
		expect(vllm.requests).toHaveLength(3);
		const [, refused, retry] = vllm.requests;

		expect(toolsOffered(retry)).toEqual([]);
		expect(toolResults(retry)[0]).toContain('[Cut:');
		expect(JSON.stringify(retry?.messages).length).toBeLessThan(JSON.stringify(refused?.messages).length);
	});

	it('stops after one more context refusal and never retries other bad requests', async () => {
		const { run, vllm } = await setUp([]);

		vllm.fail({ status: 400, body: 'Invalid tool choice.', times: 1 }, { status: 400, body: 'Maximum context length exceeded.' });
		await expect(runAgent(run)).rejects.toThrow('Invalid tool choice');
		expect(vllm.requests).toHaveLength(1);
		await expect(runAgent(run)).rejects.toThrow('HTTP 400');
		expect(vllm.requests).toHaveLength(3);
	});

	it('stops offering tools before a result of the latest step loses its useful prefix', async () => {
		const read = { calls: [{ name: 'echo', arguments: { text: 'x', times: 5010 } }, { name: 'clock' }] };
		const { run, vllm } = await setUp([read, read, read, read, read], { contextTokens: 1550 });

		await runAgent(run);
		const questions = vllm.requests.slice(1).filter(request => toolsOffered(request).length);

		expect(questions.length).toBeGreaterThan(0);

		for (const request of questions) {
			const results = toolResults(request);

			expect(results.at(-2)?.startsWith('x'.repeat(2000))).toBe(true);
			expect(results.at(-1)).toBe('Noon');
		}

		expect(vllm.requests.at(-1)?.messages.at(-1)?.content).toContain('The context is full');
	});

	it('makes room for the next read without rewriting the prefix and reporting it again', async () => {
		const read = (): Turn => ({ calls: [{ name: 'echo', arguments: { text: 'a', times: 1000 } }] });
		const { run, vllm, progress } = await setUp([...Array.from({ length: 9 }, read), { text: 'Finished.' }], { maxSteps: 10, contextTokens: 4800 });

		await runAgent(run);
		const first = vllm.requests.findIndex(request => toolResults(request).some(text => text.includes('[Omitted')));

		expect(first).toBeGreaterThan(0);
		const prefix = vllm.requests[first]?.messages;

		expect(vllm.requests[first + 1]?.messages.slice(0, prefix?.length)).toEqual(prefix);
		expect(progress().filter(line => line.includes('Shortened'))).toHaveLength(1);
	});

	it('keeps each question within budget, including the last one without tools', async () => {
		const chat = vi.fn<Llm['chat']>(async (messages, tools) => {
			if (tools.length === 0) return { content: 'Done.', toolCalls: [] };

			const id = String(messages.length / 2);
			const args = JSON.stringify({ text: id, times: 3000 });

			return { content: null, toolCalls: [{ id, type: 'function', function: { name: 'echo', arguments: args } }] };
		});
		const signal = new AbortController().signal;
		const onProgress = vi.fn<(message: string) => void>();
		const answer = await runAgent({
			llm: { address: 'test', chat, json: async () => { throw new Error('unexpected'); }, decide: async () => { throw new Error('unexpected'); } }, tools: [echo], system: 'Test.', request: 'Count.',
			context: bareContext(signal), maxSteps: 3, contextTokens: 2200, signal, onProgress,
		});

		expect(answer).toBe('Done.');
		expect(chat).toHaveBeenCalledTimes(4);

		for (const [messages] of chat.mock.calls) {
			expect(estimateTokens(messages)).toBeLessThanOrEqual(2200);
			expect(messages.slice(0, 2)).toEqual([{ role: 'system', content: 'Test.' }, { role: 'user', content: 'Count.' }]);
		}

		const [, second, third, last] = chat.mock.calls;

		expect(second?.[0][3]?.content).toBe('1'.repeat(3000));
		expect(third?.[0][3]?.content).toContain('3000 characters from echo');
		expect(third?.[0][5]?.content).toBe('2'.repeat(3000));
		expect(last?.[0][3]?.content).toBe('3'.repeat(3000));
		expect(last?.[0].at(-1)?.content).toContain('2 earlier steps');
		expect(last?.[0].at(-1)?.content).toContain('Answer the request now');
		expect(last?.[1]).toEqual([]);
		expect(onProgress.mock.calls.map(([message]) => message)).toEqual([
			'Step 1: echo', 'Step 2: echo', expect.stringContaining('Shortened'), 'Step 3: echo', expect.stringContaining('Shortened'),
		]);
	});

	it('leaves out old calls before cutting the latest finding for the final answer', async () => {
		const { run, vllm } = await setUp([
			{ calls: [{ name: 'echo', arguments: { text: 'a', times: 3000 } }] },
			{ calls: [{ name: 'echo', arguments: { text: 'b', times: 3000 } }] },
			{ text: 'Finished.' },
		], { contextTokens: 1850, maxSteps: 2 });

		await runAgent(run);
		const last = vllm.requests.at(2);

		expect(toolsOffered(last)).toEqual([]);
		expect(toolResults(last)).toEqual(['b'.repeat(3000)]);
		expect(last?.messages.at(-1)?.content).toContain('1 earlier step');
		expect(last?.messages.at(-1)?.content).toContain('The server lists changes');
	});

	it.each([
		[5, 'The context is full'],
		[2, 'You have used all 2 steps'],
	] as const)('leaves out a whole step when the calls fill the context with a limit of %i steps', async (maxSteps, reason) => {
		const ids = ['a'.repeat(300), 'b'];
		const { vllm, run, progress } = await setUp([
			{ calls: ids.map(id => ({ name: 'clock', id })) },
			{ calls: [{ name: 'clock', id: 'latest' }] },
			{ text: 'Noon.' },
		], { maxSteps });
		// The first round fits exactly. The second runs out of context and may also use up the steps.
		const contextTokens = estimateTokens([
			{ role: 'system', content: run.system }, { role: 'user', content: run.request },
			{ role: 'assistant', content: null, tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 'clock', arguments: '{}' } })) },
			...ids.map(id => ({ role: 'tool' as const, tool_call_id: id, name: 'clock', content: 'Noon' })),
		]);

		expect(await runAgent({ ...run, contextTokens })).toBe('Noon.');
		const last = vllm.requests.at(2);

		expect(toolsOffered(last)).toEqual([]);
		expect(last?.messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
		expect(last?.messages[2]?.tool_calls?.[0]?.id).toBe('latest');
		expect(last?.messages[3]?.tool_call_id).toBe('latest');
		expect(last?.messages[4]?.content).toContain(reason);
		expect(last?.messages[4]?.content).toContain('1 earlier step');
		expect(progress().at(-1)).toContain('Shortened');
	});

	it('drops empty retries before sacrificing the last useful result for the final answer', async () => {
		const { vllm, run } = await setUp([
			{ calls: [{ name: 'clock' }] }, { text: '' }, { text: 'Noon.' },
		], { contextTokens: 260, maxSteps: 2 });

		expect(await runAgent(run)).toBe('Noon.');
		const last = vllm.requests.at(2);

		expect(toolsOffered(last)).toEqual([]);
		expect(toolResults(last)).toEqual(['Noon']);
		expect(last?.messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
		expect(last?.messages.at(-1)?.content).toContain('no more tools');
	});

	it('tells the model when no results fit and keeps user and assistant turns separate', async () => {
		const { vllm, run } = await setUp([
			{ calls: [{ name: 'clock', id: 'a'.repeat(1000) }] },
			{ text: null },
		], { contextTokens: 240 });

		expect(await runAgent(run)).toContain('ran out of context');
		const [, last] = vllm.requests;

		expect(toolsOffered(last)).toEqual([]);
		expect(last?.messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
		expect(last?.messages.slice(0, 2)).toEqual(vllm.requests[0]?.messages);
		expect(last?.messages[2]?.content).toContain('No tool results');
		expect(last?.messages[3]?.content).toContain('The context is full');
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
