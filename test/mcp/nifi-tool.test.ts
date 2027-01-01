import { afterEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { estimateTokens } from '../../src/agent/context.js';
import { systemPrompt } from '../../src/agent/prompt.js';
import { MAX_REQUEST_LENGTH } from '../../src/mcp/nifi-tool.js';
import { toolsOffered, type Turn } from '../support/fake-vllm.js';
import { lookUp, setUpCall } from '../support/nifi-call.js';

const resources = useResources();
const setUp = (env: Readonly<Record<string, string>> = {}, turns: readonly Turn[] = []) => setUpCall(resources, env, turns);

afterEach(() => {
	vi.restoreAllMocks();
});

describe('the nifi tool', () => {
	it('answers with the words of the model and says that nothing was changed', async () => {
		const { vllm, ai, input } = await setUp({}, [lookUp({ name: 'overview' }), lookUp({ name: 'overview' })]);
		const answer = await ai.ask(input());

		expect(answer.isError).toBe(false);
		expect(answer.text).toMatch(/^Found: .*NiFi 1\.28\.0/s);
		expect(answer.text).toMatch(/\n\nNothing was changed in NiFi\.$/);
		const [first] = vllm.requests;

		expect(first?.messages[1]).toEqual({ role: 'user', content: 'What is in the flow?' });
		expect(first?.messages[0]?.content).toContain('the request has to be sent again with allow_changes set to true');
	});

	it('lists the changes from what the tools did, whatever the model says', async () => {
		const { nifi, ai, input } = await setUp({}, [
			{ calls: [{ name: 'create_group', arguments: { name: 'Archive' } }] },
			{ text: 'I did not change anything.' },
			{ text: 'I created five groups.' },
		]);
		const changed = await ai.ask(input({ allow_changes: true, request: 'Create a group Archive in the root group' }));

		expect(changed.text).toMatch(/^I did not change anything\.\n\nChanges made in NiFi:\n- Created process group “Archive” in NiFi Flow, id [0-9a-f-]{36}$/);
		expect([...nifi.flow.groups.values()].map(group => group.name)).toContain('Archive');
		expect((await ai.ask(input({ allow_changes: true }))).text).toBe('I created five groups.\n\nNothing was changed in NiFi.');
	});

	it('keeps the change log when the final answer has no room for the tool round', async () => {
		const request = `Create a group Archive. ${  '文'.repeat(2400)}`;
		const tokens = estimateTokens([{ role: 'system', content: systemPrompt('allowed') }, { role: 'user', content: request }]) + 250;
		const { nifi, vllm, ai, input } = await setUp({ AGENT_CONTEXT_TOKENS: String(tokens) }, [
			{ calls: [{ name: 'create_group', id: 'a'.repeat(500), arguments: { name: 'Archive' } }] },
			{ text: 'Finished.', calls: [{ name: 'create_group', arguments: { name: 'Archive' } }] },
		]);
		const progress: string[] = [];
		const answer = await ai.ask(input({ request, allow_changes: true }), { onprogress: p => { progress.push(p.message ?? ''); } });

		expect(answer.isError).toBe(false);
		expect(answer.text).toMatch(/^Finished\.\n\nChanges made in NiFi:\n- Created process group “Archive”/);
		expect(nifi.changes).toHaveLength(1);
		expect(vllm.requests).toHaveLength(2);
		expect(toolsOffered(vllm.requests[1])).toEqual([]);
		expect(vllm.requests[1]?.messages.some(message => message.role === 'tool')).toBe(false);
		expect(vllm.requests[1]?.messages.at(-1)?.content).toContain('1 earlier step');
		expect(vllm.requests[1]?.messages.at(-1)?.content).toContain('Do not claim that nothing changed');
		expect(progress).toEqual(['Step 1: create_group', expect.stringContaining('Shortened')]);
	});

	it('does not repeat a change after the model refuses the context length', async () => {
		const create = { name: 'create_group', arguments: { name: 'Archive' } };
		const { nifi, vllm, ai, input } = await setUp({}, [
			() => {
				vllm.fail({ status: 400, body: { error: { code: 'context_length_exceeded' } }, times: 1 });

				return { calls: [create] };
			},
			{ text: 'Finished.', calls: [create] },
		]);
		const answer = await ai.ask(input({ request: 'Create a group Archive', allow_changes: true }));

		expect(answer.isError).toBe(false);
		expect(answer.text).toContain('Changes made in NiFi:\n- Created process group “Archive”');
		expect(nifi.changes).toHaveLength(1);
		expect(vllm.requests).toHaveLength(3);
		expect(toolsOffered(vllm.requests[2])).toEqual([]);
	});

	it('tells about progress when the client asks for it', async () => {
		const { ai, input } = await setUp({}, [lookUp({ name: 'overview' }), lookUp({ name: 'overview' })]);
		let messages: readonly string[] = [];

		await ai.ask(input(), { onprogress: progress => { messages = [...messages, progress.message ?? '']; } });
		expect(messages).toEqual(['Step 1: overview']);
	});

	it('ends with the answer of the model once the steps are used up', async () => {
		const always: Turn = { calls: [{ name: 'overview' }] };
		const { vllm, ai, input } = await setUp({ AGENT_MAX_STEPS: '2' }, [always, always, { text: 'Ran out of steps.' }]);

		expect((await ai.ask(input())).text).toBe('Ran out of steps.\n\nNothing was changed in NiFi.');
		expect(vllm.requests.map(toolsOffered).map(tools => tools.length > 0)).toEqual([true, true, false]);
	});

	describe('fails in plain words', () => {
		it('when even the request does not fit, without sending it to the model', async () => {
			const { vllm, ai, input } = await setUp({ AGENT_CONTEXT_TOKENS: '4096' });
			const answer = await ai.ask(input({ request: '文'.repeat(MAX_REQUEST_LENGTH) }));

			expect(answer.isError).toBe(true);
			expect(answer.text).toContain('Shorten the request or raise AGENT_CONTEXT_TOKENS.');
			expect(vllm.requests).toEqual([]);
		});

		it('before a change when the request fits but the final instruction cannot', async () => {
			const request = `Create a group Archive. ${  '文'.repeat(2400)}`;
			const tokens = estimateTokens([{ role: 'system', content: systemPrompt('allowed') }, { role: 'user', content: request }]);
			const { nifi, vllm, ai, input } = await setUp({ AGENT_CONTEXT_TOKENS: String(tokens) }, [
				{ calls: [{ name: 'create_group', arguments: { name: 'Archive' } }] },
			]);
			const answer = await ai.ask(input({ request, allow_changes: true }));

			expect(answer.isError).toBe(true);
			expect(answer.text).toContain('Shorten the request or raise AGENT_CONTEXT_TOKENS.');
			expect(nifi.changes).toEqual([]);
			expect(vllm.calls).toEqual([]);
		});

		it('when the password is wrong, without asking the model', async () => {
			const { nifi, vllm, ai, input } = await setUp();
			const answer = await ai.ask(input({ password: 'wrong' }));

			expect(answer).toEqual({ isError: true, text: expect.stringMatching(new RegExp(`^Could not use NiFi at ${nifi.url}/nifi: .*\n\nNothing was changed in NiFi\\.$`, 's')) });
			expect(answer.text).not.toContain('wrong');
			expect(vllm.calls).toEqual([]);
		});

		it('when NiFi cannot be reached', async () => {
			const { ai, input } = await setUp();
			const gone = await resources.nifi();

			await gone.stop();
			const answer = await ai.ask(input({ nifi: gone.url, user: '', password: '' }));

			expect(answer.isError).toBe(true);
			expect(answer.text).toContain(`Could not use NiFi at ${gone.url}: `);
		}, 60_000);

		it('when the model server refuses the token, without trying again', async () => {
			const { vllm, ai, input } = await setUp({ VLLM_TOKEN: 'wrong-token' });

			vllm.fail({ path: '/models', status: 401 });
			const answer = await ai.ask(input());

			expect(answer).toEqual({ isError: true, text: `The model server at ${vllm.url} refused access (HTTP 401). Check VLLM_TOKEN.\n\nNothing was changed in NiFi.` });
			expect(vllm.calls).toHaveLength(1);
		});

		it('after trying again when the model server fails for a moment', async () => {
			const { vllm, ai, input } = await setUp({ VLLM_MODEL: 'm' }, [{ text: 'Hello.' }]);

			vllm.fail({ status: 500, times: 1 });
			expect(await ai.ask(input())).toEqual({ isError: false, text: 'Hello.\n\nNothing was changed in NiFi.' });
			expect(vllm.requests).toHaveLength(2);
		});

		it('and keeps the changes that were made before a failure', async () => {
			const { vllm, ai, input } = await setUp({ VLLM_MODEL: 'm' }, [{ calls: [{ name: 'create_group', arguments: { name: 'Archive' } }] }, { raw: { choices: [] } }]);
			const answer = await ai.ask(input({ allow_changes: true, request: 'Create a group Archive in the root group' }));

			expect(answer.isError).toBe(true);
			expect(answer.text).toMatch(new RegExp(`^The model server at ${vllm.url} answered with something that is not a chat completion\\.\n\nChanges made in NiFi:\n- Created process group “Archive” in NiFi Flow, id `));
		});

		it('when a bug strikes, with the details only in the log', async () => {
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			const { ai, input, services } = await setUpWithBrokenModel();

			expect(await ai.ask(input())).toEqual({ isError: true, text: 'Something went wrong in NiFi MCP. Its log has the details.\n\nNothing was changed in NiFi.' });
			expect(logged).toHaveBeenCalledWith('The nifi tool failed:', expect.any(TypeError));
			expect(services).toBeDefined();
		});

		it('when the request takes too long', async () => {
			const { ai, input } = await setUp({ AGENT_TIMEOUT_SECONDS: '0.3' }, [() => new Promise(resolve => { setTimeout(() => resolve({ text: 'Late.' }), 3000); })]);

			expect(await ai.ask(input())).toEqual({ isError: true, text: 'The request took longer than 1 second and was stopped. Ask for less at a time.\n\nNothing was changed in NiFi.' });
		});
	});

	it.each([
		['an address that is not one of NiFi', { nifi: 'ftp://nifi' }, 'must be the address of NiFi'],
		['an empty request', { request: '   ' }, 'request'],
		['a request that is too long', { request: 'x'.repeat(MAX_REQUEST_LENGTH + 1) }, 'request'],
	])('refuses %s before anything happens', async (_, wrong, message) => {
		const { vllm, ai, input } = await setUp();
		const answer = await ai.ask(input(wrong)).catch((error: unknown) => ({ isError: true, text: String(error) }));

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain(message);
		expect(vllm.calls).toEqual([]);
	});

	it('takes a request of the longest length', async () => {
		const { ai, input } = await setUp({ AGENT_CONTEXT_TOKENS: '4096' }, [{ text: 'Long.' }]);

		expect((await ai.ask(input({ request: 'x'.repeat(MAX_REQUEST_LENGTH), allow_changes: true }))).isError).toBe(false);
	});

	it('stops working when the client cancels the call', async () => {
		const { vllm, ai, input } = await setUp({}, [() => new Promise(resolve => { setTimeout(() => resolve({ calls: [{ name: 'overview' }] }), 300); })]);
		const stop = new AbortController();
		const answer = ai.ask(input(), { signal: stop.signal });

		await vi.waitFor(() => expect(vllm.requests).toHaveLength(1));
		stop.abort();
		await expect(answer).rejects.toThrow();
		await new Promise(resolve => { setTimeout(resolve, 600); });
		expect(vllm.requests).toHaveLength(1);
	});

	it('keeps calls for different NiFis apart, also at the same time', async () => {
		const { nifi, ai, inputFor } = await setUp({}, Array.from({ length: 10 }, (_, i) => i < 4 ? lookUp({ name: 'overview' }) : (i < 6 ? lookUp({ name: 'analyze' }) : lookUp({ name: 'analysis_result' }))));
		const other = await resources.nifi({ version: '2.2.0' });
		const [first, second] = await Promise.all([ai.ask(inputFor(nifi)), ai.ask(inputFor(other, { user: '', password: '' }))]);

		expect(first?.text).toContain('NiFi 1.28.0');
		expect(second?.text).toContain('NiFi 2.2.0');
		expect(second?.text).not.toContain('1.28.0');
		expect((await ai.ask(inputFor(nifi))).text).toContain('Analysis');
		expect((await ai.ask(inputFor(other, { user: '', password: '' }))).text).toContain('There is no analysis yet. Call analyze first.');
		expect((await ai.ask(inputFor(nifi))).text).not.toContain('There is no analysis yet');
	});

	it('signs in once for calls in a row with the same login', async () => {
		const { nifi, ai, input } = await setUp({}, [{ text: 'One.' }, { text: 'Two.' }]);

		await ai.ask(input());
		await ai.ask(input());
		expect(nifi.requests.filter(request => request.path === '/access/token')).toHaveLength(1);
	});
});

/** A model server that answers with something the loop does not expect. */
async function setUpWithBrokenModel() {
	const { ai, input } = await setUp();
	const services = ai.services;

	vi.spyOn(services.llm, 'chat').mockRejectedValue(new TypeError('cannot read properties of undefined'));

	return { ai, input, services };
}
