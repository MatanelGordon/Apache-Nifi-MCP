import type { JobManager, NiFiClient } from 'nifi-analyzer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmError, type Llm, type Reply } from '../../src/agent/llm.js';
import type { ToolContext } from '../../src/agent/tool.js';
import { loadConfig } from '../../src/config.js';
import { answerCall } from '../../src/mcp/nifi-tool.js';
import type { Services } from '../../src/mcp/services.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { toolsOffered, type Turn } from '../support/fake-vllm.js';
import { setUpCall } from '../support/nifi-call.js';
import { toolNamed } from '../support/tool-context.js';

const REQUEST = 'Start Read orders and stop Send orders.';
const call = (id: string, component: string, action: string): Reply => ({
	content: null, toolCalls: [{ id, type: 'function', function: { name: 'set_state', arguments: JSON.stringify({ component, action }) } }],
});
const YES = { yes: true, answer: 'Y' };
const NO = { yes: false, answer: 'N' };
const done: Reply = { content: 'Done.', toolCalls: [] };

function setUp(env: NodeJS.ProcessEnv = {}) {
	const chat = vi.fn<Llm['chat']>().mockResolvedValue(done);
	const decide = vi.fn<Llm['decide']>().mockResolvedValue(NO);
	const tool = toolNamed('set_state');
	const run = vi.fn();

	vi.spyOn(tool, 'prepare').mockImplementation(async ({ component, action }: Record<string, unknown>, context: ToolContext) => ({
		summary: `Changed “${component as string}”.`, basis: '', references: {}, touches: [String(component)],
		run: async () => {
			context.changes.record(`${action === 'start' ? 'Started' : 'Stopped'} “${component as string}”.`);
			run();

			return 'Changed.';
		},
	}));

	vi.spyOn(tool, 'targets').mockImplementation(async ({ component }) => [{ label: `processor “${component as string}”`, names: [String(component)] }]);
	const services: Services = {
		config: loadConfig({ VLLM_URL: 'http://model/v1', MCP_DECISION_LAYER: 'on', ...env }),
		connections: { open: async () => ({ owner: 'test', client: {} as NiFiClient, nifi: { version: '2.2.0', majorVersion: 2, timezone: 'UTC' } }), close: () => {} },
		jobs: {} as JobManager, schemaDoc: async () => '', llm: { address: 'http://model/v1', chat, json: vi.fn<Llm['json']>(), decide }, close: () => {},
		plans: { save: () => { throw new Error('unexpected'); }, check: () => null, take: () => { throw new Error('unexpected'); }, close: () => {} },
		previews: { save: () => '', get: () => null, claim: () => false, release: () => {}, close: () => {} },
		previewHtmlCache: new Map(), servesPreviewPages: false, undo: { isLasting: () => true, save: () => {}, load: () => null, remove: () => {} },
		layoutLocks: { run: (_url, _group, _signal, work) => work() },
	};
	const sendNotification = vi.fn<Parameters<typeof answerCall>[2]['sendNotification']>().mockImplementation(async () => {});
	const ask = () => answerCall(services, { nifi: 'http://nifi', user: '', password: '', request: REQUEST, allow_changes: true }, {
		signal: new AbortController().signal, requestId: 1, _meta: { progressToken: 1 }, sendNotification,
		sendRequest: async () => { throw new Error('No requests to the client expected'); },
	});

	return { chat, decide, run, ask, sendNotification };
}

afterEach(() => vi.restoreAllMocks());

const resources = useResources();

describe('the decision layer, from the settings to NiFi', () => {
	const STOP = { request: 'Stop the processor Slow enrich', allow_changes: true };
	const stop: Turn = { calls: [{ name: 'set_state', arguments: { component: 'Slow enrich', action: 'stop' } }] };
	const start: Turn = { calls: [{ name: 'set_state', arguments: { component: 'Slow enrich', action: 'start' } }] };

	it('asks the same model before a change, and makes only the one it agrees to', async () => {
		const { vllm, ai, input } = await setUpCall(resources, { MCP_DECISION_LAYER: 'on' }, [start, { text: 'N' }, stop, { text: 'Y' }, { text: 'It is stopped.' }]);
		const answer = await ai.ask(input(STOP));

		expect(answer).toMatchObject({ isError: false, text: expect.stringMatching(/^It is stopped\.\n\nChanges made in NiFi:\n- Processor “Slow enrich” .* is now stopped$/) });
		expect(vllm.requests.map(toolsOffered).map(tools => tools.length > 0)).toEqual([true, false, true, false, true]);
		expect(vllm.requests[1]?.messages).toEqual([{ role: 'user', content: expect.stringContaining('processor “Slow enrich”') }]);
	});

	it('asks nothing when it is off', async () => {
		const { vllm, ai, input } = await setUpCall(resources, {}, [stop, { text: 'It is stopped.' }]);

		expect((await ai.ask(input(STOP))).text).toMatch(/Changes made in NiFi:\n- Processor “Slow enrich” .* is now stopped$/);
		expect(vllm.requests).toHaveLength(2);
	});
});

describe('the nifi tool with decisions', () => {
	it('ends in an MCP error after three rejected rounds, appending changes already made', async () => {
		const { chat, decide, run, ask, sendNotification } = setUp();

		chat.mockResolvedValueOnce(call('a', 'Read orders', 'start'))
			.mockResolvedValueOnce(call('b', 'Send orders', 'start'))
			.mockResolvedValueOnce(call('c', 'Send orders', 'start'))
			.mockResolvedValueOnce(call('d', 'Send orders', 'start'));
		decide.mockResolvedValueOnce(YES);
		expect(await ask()).toEqual({ isError: true, content: [{ type: 'text', text: `The command “${REQUEST}” failed: the decision layer refused it 3 times. The last reason: set_state on processor “Send orders” is not what was asked nor a step of it, or changes something else. Nothing was changed for the refused calls.\n\nChanges made in NiFi:\n- Started “Read orders”.` }] });
		expect(chat).toHaveBeenCalledTimes(4);
		expect(decide).toHaveBeenCalledTimes(4);
		expect(run).toHaveBeenCalledOnce();
		expect(sendNotification).toHaveBeenCalledWith({ method: 'notifications/progress', params: expect.objectContaining({ message: 'Refused set_state: it does not match the request' }) });
	});

	it('counts rejections for each request separately', async () => {
		const { chat, decide, run, ask } = setUp({ MCP_DECISION_MAX_ROUNDS: '2' });
		const wrong = call('a', 'Send orders', 'start');
		const right = call('b', 'Send orders', 'stop');

		chat.mockResolvedValueOnce(wrong).mockResolvedValueOnce(done)
			.mockResolvedValueOnce(wrong).mockResolvedValueOnce(right).mockResolvedValueOnce(done);
		decide.mockResolvedValueOnce(NO).mockResolvedValueOnce(NO).mockResolvedValueOnce(YES);
		expect(await ask()).toEqual({ content: [{ type: 'text', text: 'Done.\n\nNothing was changed in NiFi.' }] });
		expect(await ask()).toEqual({ content: [{ type: 'text', text: 'Done.\n\nChanges made in NiFi:\n- Stopped “Send orders”.' }] });
		expect(run).toHaveBeenCalledOnce();
	});

	it('ends in an MCP error when there is no decision, with what was changed before', async () => {
		const { chat, decide, run, ask } = setUp();

		chat.mockResolvedValueOnce(call('a', 'Read orders', 'start')).mockResolvedValueOnce(call('b', 'Send orders', 'stop'));
		decide.mockResolvedValueOnce(YES).mockRejectedValue(new LlmError('The model gave no usable Y or N.'));
		expect(await ask()).toEqual({ isError: true, content: [{ type: 'text', text: 'The command failed: the decision layer is on (MCP_DECISION_LAYER), but it could not check a change, so that change was not made. The model gave no usable Y or N.\n\nChanges made in NiFi:\n- Started “Read orders”.' }] });
		expect(chat).toHaveBeenCalledTimes(2);
		expect(run).toHaveBeenCalledOnce();
	});

	it('never offers or checks changes on a read-only server', async () => {
		const { chat, decide, run, ask } = setUp({ MCP_READ_ONLY: 'true' });

		chat.mockResolvedValueOnce(call('a', 'Read orders', 'start'));
		expect(await ask()).toEqual({ content: [{ type: 'text', text: 'Done.\n\nNothing was changed in NiFi.' }] });
		expect(chat.mock.calls[0]?.[1].some(spec => spec.function.name === 'set_state')).toBe(false);
		expect(decide).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
	});
});
