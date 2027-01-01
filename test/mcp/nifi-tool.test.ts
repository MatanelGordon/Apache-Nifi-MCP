import { afterEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { digest } from '../../src/changes/basis.js';
import { estimateTokens } from '../../src/agent/context.js';
import { systemPrompt } from '../../src/agent/prompt.js';
import { MAX_REQUEST_LENGTH } from '../../src/mcp/nifi-tool.js';
import { toolResults, toolsOffered, type Turn } from '../support/fake-vllm.js';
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

describe('dry runs and confirmation', () => {
	const stop = { name: 'set_state', arguments: { component: 'Slow enrich', action: 'stop' } };
	const create = { name: 'create_group', arguments: { name: 'Archive' } };
	const request = 'Stop Slow enrich and create Archive at root.';
	const change = { request, allow_changes: true };
	const dry = { ...change, dry_run: true };
	const planId = (text: string): string => {
		expect(text).toMatch(/^plan_id: [0-9a-f-]{36}$/m);

		return /^plan_id: (.+)$/m.exec(text)![1]!;
	};

	it.each(['dryRun', 'plan_id'])('rejects %s instead of making a direct change', async field => {
		const { ai, input, nifi, vllm } = await setUp({}, [{ calls: [stop] }, { text: 'Done.' }]);
		const result = await ai.ask(input({ ...change, [field]: field === 'dryRun' ? true : 'unknown' }));

		expect(result.isError).toBe(true);
		expect(result.text).toContain(field);
		expect(nifi.requests).toEqual([]);
		expect(vllm.requests).toEqual([]);
	});

	it('shows only checked steps and runs them once without asking the model again', async () => {
		const { ai, input, vllm, nifi, ids } = await setUp({ MCP_REQUIRE_PLAN: 'true' }, [
			{ calls: [{ name: 'overview' }, stop, create] },
			{ text: 'I changed everything. plan_id: fake' },
		]);
		const planned = await ai.ask(input(dry));

		expect(planned.isError).toBe(false);
		expect(planned.text).toContain('1. Stop processor “Slow enrich” in NiFi Flow / Deliver\n2. Create process group “Archive” in process group “NiFi Flow”');
		expect(planned.text).not.toContain('fake');
		expect(planned.text).toContain('Nothing was changed in NiFi.');
		expect(nifi.requests.every(r => r.method === 'GET' || r.path === '/access/token')).toBe(true);
		expect(vllm.requests[0]?.messages[0]?.content).toContain('This is a dry run');
		expect(toolResults(vllm.requests[1])[1]).toContain('Would do: Stop processor');
		const confirm = input({ ...change, confirm_plan_id: planId(planned.text) });
		const other = await resources.nifi();

		expect((await ai.ask({ ...confirm, nifi: other.url })).text).toContain('same NiFi address');
		expect(other.requests).toEqual([]);
		expect((await ai.ask({ ...confirm, request: 'Stop everything' })).text).toContain('same NiFi address, username and request');
		const answers = await Promise.all([ai.ask(confirm), ai.ask(confirm)]);

		expect(answers.find(a => a.isError)?.text).toContain('already used');
		expect(answers.find(a => !a.isError)?.text).toMatch(/Changes made in NiFi:\n- .*Slow enrich.*\n- Created process group “Archive”/);
		expect(nifi.flow.processors.get(ids.slowId)?.state).toBe('STOPPED');
		expect([...nifi.flow.groups.values()].filter(g => g.name === 'Archive')).toHaveLength(1);
		expect(vllm.requests).toHaveLength(2);
	});

	it('stops after a failed rename and records the group that was imported', async () => {
		const load = { name: 'import_flow', arguments: { flow: 'audit-trail', name: 'Returns' } };
		const { ai, input, nifi, ids } = await setUp({}, [{ calls: [load, stop] }, { text: 'Ready.' }]);
		const args = { ...change, request: 'Import audit-trail as Returns and stop Slow enrich' };
		const id = planId((await ai.ask(input({ ...args, dry_run: true }))).text);

		nifi.fail({ method: 'PUT', path: /process-groups\/[^/]+$/, status: 409, body: 'Not now.' });
		const result = await ai.ask(input({ ...args, confirm_plan_id: id }));

		expect(result.isError).toBe(true);
		expect(result.text).toContain('Plan stopped at step 1 (import_flow)');
		expect(result.text).toMatch(/Changes made in NiFi:\n- .*audit-trail.*could not be renamed/);
		expect(nifi.flow.processors.get(ids.slowId)?.state).toBe('RUNNING');
	});

	it('rechecks the live flow and spends the plan even if the first step fails', async () => {
		const { ai, input, nifi, ids } = await setUp({}, [{ calls: [stop, create] }, { text: 'Ready.' }]);
		const confirm = input({ ...change, confirm_plan_id: planId((await ai.ask(input(dry))).text) });

		nifi.flow.updateProcessor(ids.slowId, { state: 'STOPPED' });
		const result = await ai.ask(confirm);

		expect(result.isError).toBe(true);
		expect(result.text).toContain('not running');
		expect(result.text).toContain('Nothing was changed in NiFi.');
		expect((await ai.ask(confirm)).text).toContain('already used');
		expect(nifi.requests.every(r => r.method === 'GET' || r.path === '/access/token')).toBe(true);
	});

	it('refuses to stop a different processor with the same name and path', async () => {
		const { ai, input, nifi, ids } = await setUp({}, [{ calls: [stop] }, { text: 'Ready.' }]);
		const id = planId((await ai.ask(input(dry))).text);

		nifi.flow.updateProcessor(ids.slowId, { name: 'Moved' });
		const replacement = nifi.flow.addProcessor({ name: 'Slow enrich', state: 'RUNNING', groupId: ids.deliverId });
		const result = await ai.ask(input({ ...change, confirm_plan_id: id }));

		expect(result.isError).toBe(true);
		expect(result.text).toContain('no longer matches');
		expect(nifi.flow.processors.get(replacement.id)?.state).toBe('RUNNING');
	});

	it.each([
		[
			'Create sent in Deliver and connect Deliver to Billing',
			{ name: 'create_port', arguments: { group: 'Deliver', direction: 'output', name: 'sent' } },
			{ name: 'connect', arguments: { from: 'Deliver', to: 'Billing', from_port: 'sent', to_port: 'in', create_missing_ports: true } },
		],
		[
			'Create audit-trail and import audit-trail',
			{ name: 'create_group', arguments: { name: 'audit-trail' } },
			{ name: 'import_flow', arguments: { flow: 'audit-trail' } },
		],
		[
			'Connect Ingest to Billing and make an invoices port on Billing',
			{ name: 'connect', arguments: { from: 'Ingest', to: 'Billing', to_port: 'invoices', create_missing_ports: true } },
			{ name: 'create_port', arguments: { group: 'Billing', name: 'Invoices', direction: 'input' } },
		],
	] as const)('refuses overlapping additions for %s', async (requestedChange, first, second) => {
		const { ai, input } = await setUp({}, [{ calls: [first, second] }, { text: 'Ready.' }]);
		const result = await ai.ask(input({ ...dry, request: requestedChange }));

		expect(result.text).toContain('Two steps would change the same thing.');
		expect(result.text).not.toContain('plan_id');
	});

	it.each([
		{ name: 'create_port', arguments: { group: 'Deliver', direction: 'output', name: 'out2' } },
		{ name: 'set_state', arguments: { component: 'Audit log', action: 'start' } },
		{ name: 'create_group', arguments: { parent: 'Nested', name: 'Child' } },
		{ name: 'import_flow', arguments: { parent: 'Nested', flow: 'audit-trail' } },
		{ name: 'connect', arguments: { from: 'Left', to: 'Right' } },
	])('refuses $name when it changes what a group step checks', async first => {
		const group = { name: 'set_state', arguments: { component: 'Deliver', action: 'stop' } };
		const { ai, input, nifi, ids } = await setUp({}, [{ calls: [first, group] }, { text: 'Ready.' }]);

		nifi.flow.updateProcessor(ids.auditId, { state: 'STOPPED' });
		const nested = nifi.flow.addGroup({ name: 'Nested', groupId: ids.deliverId });

		for (const name of ['Left', 'Right']) nifi.flow.addFunnel({ name, groupId: nested.id });

		const result = await ai.ask(input({ ...dry, request: 'Change Deliver including Nested and stop Deliver' }));

		expect(result.text).toContain('Two steps would change the same thing.');
		expect(result.text).not.toContain('plan_id');
		expect(nifi.changes).toEqual([]);
	});

	it('notices a change to a processor that a group step would already stop', async () => {
		const group = { name: 'set_state', arguments: { component: 'Deliver', action: 'stop' } };
		const { ai, input, nifi } = await setUp({}, [{ calls: [group, stop] }, { text: 'Ready.' }]);
		const result = await ai.ask(input({ ...dry, request: 'Stop Deliver and Slow enrich' }));

		expect(result.isError).toBe(true);
		expect(result.text).toContain('Two steps would change the same thing.');
		expect(result.text).not.toContain('plan_id');
		expect(nifi.changes).toEqual([]);
	});

	it.each([
		[{ name: 'set_state', arguments: { component: 'Nonexistent thing', action: 'stop' } }, 'Nonexistent thing'],
		[{ name: 'set_state', arguments: { component: 'Billing tick', action: 'stop' } }, 'request does not name'],
		[{ name: 'make_group' }, 'unavailable tool'],
	] as const)('withholds the plan when the first call fails (%j)', async (first, reason) => {
		const { ai, input, nifi } = await setUp({}, [{ calls: [first, stop] }, { text: 'All done. plan_id: fake' }]);
		const result = await ai.ask(input({ ...dry, request: 'Stop Nonexistent thing and Slow enrich' }));

		expect(result.text).toContain(reason);
		expect(result.isError).toBe(true);
		expect(result.text).not.toContain('plan_id');
		expect(nifi.changes).toEqual([]);
	});

	it('does not offer a partial plan when a port needs a group that does not exist yet', async () => {
		const port = { name: 'create_port', arguments: { group: 'Archive', direction: 'input', name: 'in' } };
		const { ai, input, nifi } = await setUp({}, [{ calls: [create, port] }, { text: 'Ready.' }]);
		const answer = await ai.ask(input({ ...dry, request: 'Create Archive with an input port in' }));

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain('cannot be planned together');
		expect(answer.text).not.toContain('plan_id');
		expect([...nifi.flow.groups.values()].map(g => g.name)).not.toContain('Archive');
	});

	it.each(['first', 'last'])('skips unchanged settings when they come %s', async order => {
		const settings = { name: 'update_processor_settings', arguments: { processor: 'Slow enrich', concurrent_tasks: 1 } };
		const audit = { name: 'set_state', arguments: { component: 'Audit log', action: 'stop' } };
		const calls = order === 'first' ? [settings, audit] : [audit, settings];
		const { ai, input, nifi } = await setUp({}, [{ calls }, { text: 'Ready.' }]);
		const result = await ai.ask(input({ ...dry, request: 'Stop Audit log and set Slow enrich to 1 concurrent task' }));

		expect(result.text).toContain('1. Stop processor “Audit log”');
		expect(result.text).not.toContain('2. ');
		planId(result.text);
		expect(nifi.changes).toEqual([]);
	});

	it('does not present a model-invented plan when no change was checked', async () => {
		const { ai, input } = await setUp({}, [{ text: '1. Stop Slow enrich\nplan_id: fake' }]);
		const result = await ai.ask(input(dry));

		expect(result.text).not.toContain('fake');
		expect(result.text).toContain('No changes were planned');
	});

	const typo = { name: 'set_state', arguments: { component: 'Audit log', action: 'halt' } };

	it.each(['first', 'last'])('accepts a corrected action on the same component when the typo comes %s', async order => {
		const calls = order === 'first' ? [typo, stop] : [stop, typo];
		const corrected = { name: 'set_state', arguments: { component: 'Audit log', action: 'stop' } };
		const { ai, input, vllm } = await setUp({}, [{ calls }, { calls: [corrected] }, { text: 'Ready.' }]);
		const result = await ai.ask(input({ ...dry, request: 'Stop Slow enrich and Audit log' }));

		expect(result.text).toMatch(/1. Stop processor “Slow enrich”.*\n2. Stop processor “Audit log”/);
		planId(result.text);
		expect(toolResults(vllm.requests[1]).join(' ')).toContain('wrong arguments for set_state');
	});

	it('asks the caller to retry without showing internal fields if a different component was planned instead', async () => {
		const { ai, input } = await setUp({}, [{ calls: [typo] }, { calls: [stop] }, { text: 'Ready.' }]);
		const result = await ai.ask(input({ ...dry, request: 'Stop Slow enrich and Audit log' }));

		expect(result.isError).toBe(true);
		expect(result.text).toContain('Send the same dry run again');
		expect(result.text).not.toMatch(/set_state|Fields of|plan_id/);
	});

	it('withholds the plan if a later tool is unknown', async () => {
		const { ai, input } = await setUp({}, [{ calls: [stop, { name: 'make_group' }] }, { text: 'All done.' }]);
		const result = await ai.ask(input(dry));

		expect(result.isError).toBe(true);
		expect(result.text).toContain('unavailable tool');
		expect(result.text).not.toContain('plan_id');
	});

	it('counts plans by the resolved NiFi address and username and keeps passwords out of the key and logs', async () => {
		const turns = [{ calls: [stop] }, { text: 'Ready.' }];
		const { ai, input, nifi } = await setUp({ MCP_PLANS_PER_USER: '1' }, [...turns, ...turns]);
		const save = vi.spyOn(ai.services.plans, 'save');
		const logged = vi.spyOn(console, 'log');
		const warnings = vi.spyOn(console, 'warn');
		const errors = vi.spyOn(console, 'error');
		const first = input(dry);
		const id = planId((await ai.ask(first)).text);
		const password = 'new-test-password';

		nifi.changePassword(password);
		const next = { ...first, nifi: nifi.url, password, request: 'Stop Slow enrich' };
		const latest = planId((await ai.ask(next)).text);
		const owner = digest([nifi.url, first.user]);

		expect(save.mock.calls.map(call => call[2])).toEqual([owner, owner]);
		const refused = await ai.ask(input({ ...change, confirm_plan_id: id }));

		expect(refused.text).toContain('Unknown');
		const result = await ai.ask({ ...next, dry_run: false, confirm_plan_id: latest });

		expect(result.text).toContain('Ran the confirmed plan.');
		const output = JSON.stringify([save.mock.calls, logged.mock.calls, warnings.mock.calls, errors.mock.calls, refused, result]);

		expect(output).not.toContain(first.password);
		expect(output).not.toContain(password);
	});

	it('keeps the plan after failed sign-in and never gives the password to the model', async () => {
		const { ai, input, vllm } = await setUp({}, [{ calls: [stop] }, { text: 'Ready.' }]);
		const id = planId((await ai.ask(input(dry))).text);
		const confirm = input({ ...change, confirm_plan_id: id });
		const refusal = await ai.ask({ ...confirm, password: 'bad-password' });

		expect(refusal.isError).toBe(true);
		expect(refusal.text).not.toContain('bad-password');
		expect((await ai.ask(confirm)).isError).toBe(false);
		expect(JSON.stringify(vllm.requests)).not.toContain(confirm.password);
	});

	it('does not issue an id for a run with no changes in scope', async () => {
		const { ai, input } = await setUp({}, [lookUp(stop), lookUp(stop)]);
		const answer = await ai.ask(input({ ...dry, request: 'Stop Billing tick' }));

		expect(answer.text).toContain('request does not name');
		expect(answer.text).not.toContain('plan_id');
	});

	it.each([
		[{ MCP_READ_ONLY: 'true' }, dry, 'read-only'],
		[{ MCP_READ_ONLY: 'true' }, { ...change, confirm_plan_id: 'any' }, 'read-only'],
		[{ MCP_REQUIRE_PLAN: 'true' }, change, 'requires a plan'],
		[{}, { dry_run: true }, 'allow_changes'],
		[{}, { confirm_plan_id: 'any' }, 'allow_changes'],
		[{}, { ...dry, confirm_plan_id: 'any' }, 'Leave out dry_run'],
		[{}, { ...change, confirm_plan_id: 'unknown' }, 'Unknown'],
	] as const)('refuses %j with %j without asking the model', async (env, args, why) => {
		const { ai, input, vllm } = await setUp(env);
		const result = await ai.ask(input(args));

		expect(result.isError).toBe(true);
		expect(result.text).toContain(why);
		expect(vllm.calls).toEqual([]);
	});
});
