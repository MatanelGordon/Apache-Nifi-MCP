import { describe, expect, it } from 'vitest';
import { preview, replay, startPlan } from '../../src/agent/plans.js';
import { singleLine } from '../../src/changes/resolve.js';
import { parameterTools } from '../../src/tools/parameters.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeVllm, toolResults } from '../support/fake-vllm.js';
import { startFakeNiFiPlus, type FakeNiFi } from '../support/fake-nifi-plus.js';
import { addSampleContexts, createFakeParameters } from '../support/fake-parameters.js';
import { connectDirectly } from '../support/mcp.js';
import { runTool, toolContextFor, toolNamed } from '../support/tool-context.js';

const resources = useResources();
const SECRET = 's3cr3t-token';
const UPDATE_LOOKS = /^\/parameter-contexts\/[^/]+\/update-requests\/[^/]+$/;
/** What a cancelled update of “db.url” leaves behind. */
const LEFT_STOPPED = '2 components that were running or enabled before are not now: processor “Tag order” in group “Ingest” (stopped), controller service “Orders database” in group “Ingest” (disabled).';

async function setUp(version = '1.28.0') {
	const parameters = createFakeParameters({ version });
	const nifi = await startFakeNiFiPlus(resources, { version, routes: [parameters.routes] });
	const ids = addSampleFlow(nifi);
	const { base, prod } = addSampleContexts(nifi, parameters, ids);
	const context = await toolContextFor(resources, nifi);
	/** What the model reads. */
	const run = (tool: string, input: Readonly<Record<string, unknown>> = {}): Promise<string> => runTool(toolNamed(tool), input, context);
	const set = (...wanted: readonly Readonly<Record<string, unknown>>[]): Promise<string> => run('set_parameters', { context: 'Prod', parameters: wanted });
	const valueOf = (name: string): string | null | undefined => parameters.context(prod.id).parameters.find(parameter => parameter.name === name)?.value;

	return { nifi, ids, parameters, context, run, set, valueOf, base, prod, log: () => context.changes.lines() };
}

/** Makes NiFi answer the next read of the context with this, as if someone else had changed it. */
function answerNextRead(nifi: FakeNiFi, contextId: string, body: unknown): void {
	nifi.fail({ method: 'GET', path: new RegExp(`^/parameter-contexts/${contextId}$`), times: 1, status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

const parameterOf = (name: string, more: Readonly<Record<string, unknown>> = {}) => ({ parameter: { name, sensitive: false, ...more } });

describe('planning parameter changes', () => {
	const scope = { mode: 'named', request: 'Set db.url and region and stop Ingest and Deliver' } as const;

	it.each([
		['Prod', 'db.url', 'Tag order'],
		['Prod', 'db.url', 'Ingest'],
		['Base', 'region', 'Slow enrich'],
	])('keeps %s / %s separate from a stop of %s', async (name, parameter, component) => {
		const { context, nifi } = await setUp();
		const draft = startPlan();

		await preview(draft, toolNamed('set_parameters'), { context: name, parameters: [{ name: parameter, value: 'new' }] }, context, scope);
		await preview(draft, toolNamed('set_state'), { component, action: 'stop' }, context, scope);
		expect(draft.problem).toContain('separate dry runs');
		expect(nifi.requests.every(request => request.method === 'GET')).toBe(true);
	});

	it('checks again which components NiFi may restart before sending the parameter update', async () => {
		const { context, nifi, parameters, ids } = await setUp();
		const draft = startPlan();
		const tool = toolNamed('set_parameters');

		await preview(draft, tool, { context: 'Prod', parameters: [{ name: 'db.url', value: 'new' }] }, context, scope);
		await preview(draft, toolNamed('set_state'), { component: 'Slow enrich', action: 'stop' }, context, scope);
		expect(draft.problem).toBeUndefined();
		parameters.use(ids.slowId, 'db.url');
		await expect(replay(draft.calls, [tool, toolNamed('set_state')], context, scope)).rejects.toThrow('no longer matches');
		expect(nifi.requests.every(request => request.method === 'GET')).toBe(true);
	});
});

describe('the parameter tools', () => {
	it('are three, and only set_parameters changes NiFi', () => {
		expect(parameterTools.map(tool => [tool.name, tool.changesNiFi])).toEqual([['list_parameter_contexts', false], ['show_parameter_context', false], ['set_parameters', true]]);
	});

	it('preserves significant spaces, the end of long values and the actual new description', async () => {
		const { context } = await setUp();
		const prepared = await toolNamed('set_parameters').prepare?.({
			context: 'Prod', parameters: [{ name: 'model', value: `${'x'.repeat(510)  }  end`, description: 'new\nline' }],
		}, context);

		if (!prepared || typeof prepared === 'string') throw new Error('Expected a change.');

		const summary = singleLine(prepared.summary);

		expect(summary).toContain(`${'x'.repeat(510)  } \\u0020end"`);
		expect(summary).toContain(String.raw`description "new\nline"`);
	});

	it('does not expand a mask again when sensitive values repeat', async () => {
		const { context } = await setUp();
		const prepared = await toolNamed('set_parameters').prepare?.({
			context: 'Prod', parameters: [
				{ name: 'db.password', value: '*' },
				{ name: 'token', value: '*', sensitive: true, description: 'copy of *' },
			],
		}, context);

		expect(prepared).toMatchObject({ summary: expect.stringContaining('description "copy of ********"') });
	});

	it('previews parameter values without sending an update or showing a secret', async () => {
		const { nifi, context } = await setUp();
		const prepared = await toolNamed('set_parameters').prepare?.({
			context: 'Prod', parameters: [{ name: 'db.password', value: SECRET }, { name: 'model', value: 'blue' }],
		}, context);

		expect(prepared).toMatchObject({ summary: expect.stringContaining('“db.password” (sensitive), “model” to "blue" in context “Prod”') });
		expect(JSON.stringify(prepared)).not.toContain(SECRET);
		expect(nifi.requests.every(request => request.method === 'GET')).toBe(true);
	});

	it('list the contexts with what they inherit and where they are used', async () => {
		const { run, base, prod, parameters } = await setUp();
		const hidden = parameters.addContext({ name: 'Hidden', readable: false });
		const vault = parameters.addContext({ name: 'Vault', provider: 'HashiCorp Vault' });

		expect(await run('list_parameter_contexts')).toBe([
			'4 parameter contexts',
			`- “Base”: 1 parameter, used by NiFi Flow / Billing · id ${base.id}`,
			`- “Prod”: 3 parameters, inherits from “Base”, used by NiFi Flow / Ingest, NiFi Flow / Deliver · id ${prod.id} · Production settings`,
			`- id ${hidden.id}: no permission to view it`,
			`- “Vault”: 0 parameters, from the parameter provider “HashiCorp Vault”, used by no process group · id ${vault.id}`,
		].join('\n'));
	});

	it('list names where a path cannot be read, and say when there is nothing', async () => {
		const { nifi, run } = await setUp();

		nifi.fail({ method: 'GET', path: /^\/flow\/process-groups\//, status: 500 });
		expect(await run('list_parameter_contexts')).toContain('used by Ingest, Deliver');
		answerNextList(nifi, { parameterContexts: [{ id: 'c', component: { id: 'c', name: 'Odd', boundProcessGroups: [{ id: 'g' }], inheritedParameterContexts: [{ id: 'p' }] } }] });
		expect(await run('list_parameter_contexts')).toContain('- “Odd”: 0 parameters, inherits from the context with id p, used by the group with id g · id c');
		answerNextList(nifi, {});
		expect(await run('list_parameter_contexts')).toBe('This NiFi has no parameter contexts that this user can see.');
	});

	it('show a context with its parameters and who uses them, and never a sensitive value', async () => {
		const { run, prod } = await setUp();
		const text = await run('show_parameter_context', { context: 'prod' });

		expect(text).toBe([
			`# Parameter context “Prod”\nid ${prod.id}`,
			'Description: Production settings',
			'Inherits from “Base”, in this order.',
			'Used by NiFi Flow / Ingest, NiFi Flow / Deliver.',
			'',
			'## Parameters',
			'- “db.url”: "jdbc:postgresql://db/prod" · used by 2 components · description: Database address',
			'- “db.password”: sensitive, set · used by 1 component',
			'- “model”: no value',
			'- “region”: "eu" · inherited from “Base” · used by 1 component · description: Where it runs',
			'',
			'## Components that use them',
			'- processor “Tag order” in group “Ingest”: running · uses “db.url”',
			'- controller service “Orders database” in group “Ingest”: enabled · uses “db.url”, “db.password”',
			'- processor “Slow enrich” in group “Deliver”: running · uses “region”',
		].join('\n'));
		expect(text).not.toContain('old-secret');
		expect(await run('show_parameter_context', { context: prod.id.toUpperCase() })).toBe(text);
	});

	it('show assets on NiFi 2, providers, odd values, and a context nobody uses', async () => {
		const { run, parameters } = await setUp('2.2.0');

		expect(await run('show_parameter_context', { context: 'Prod' })).toContain('- “model”: points to the asset “model.bin”');
		parameters.addContext({ name: 'Empty' });
		expect(await run('show_parameter_context', { context: 'Empty' })).toMatch(/\nUsed by no process group\.\n\n## Parameters\nIt has none\.\n\nNo component uses these parameters\.$/);
		parameters.addContext({
			name: 'Odd', provider: 'Vault',
			parameters: [
				{ name: 'long', value: 'x'.repeat(600) }, { name: 'tricky', value: 'line\nnext “quoted” ‮evil' }, { name: 'empty', value: '' },
				{ name: 'key', sensitive: true, provided: true }, { name: 'two', assets: ['a.jar', 'b.jar'] },
			],
		});
		const odd = await run('show_parameter_context', { context: 'Odd' });

		expect(odd).toContain('Its parameters come from the parameter provider “Vault”, so they cannot be set here.');
		expect(odd).toContain(`- “long”: "${'x'.repeat(500)}"… (600 characters)`);
		expect(odd).toContain(String.raw`- “tricky”: "line\nnext “quoted” \u202eevil"`);
		expect(odd).toContain('- “empty”: ""');
		expect(odd).toContain('- “key”: sensitive, not set · from the parameter provider');
		expect(odd).toContain('- “two”: points to the assets “a.jar”, “b.jar”');
	});

	it('show components without a group, as NiFi sends them when the user may not see it', async () => {
		const { nifi, run, prod } = await setUp();

		answerNextList(nifi, { parameterContexts: [{ id: prod.id, component: { id: prod.id, name: 'Prod' } }] });
		answerNextRead(nifi, prod.id, { id: prod.id, component: { id: prod.id, name: 'Prod', parameters: [parameterOf('x', { referencingComponents: [{ id: 'p', component: { referenceType: 'PROCESSOR', name: 'Secret place', state: 'STOPPED' } }] })] } });
		expect(await run('show_parameter_context', { context: 'Prod' })).toContain('- processor “Secret place”: stopped · uses “x”');
	});

	it('find a context by name or id, and say which ones there are when none fits', async () => {
		const { run, parameters } = await setUp();

		await expect(run('show_parameter_context', { context: 'Staging' })).rejects.toThrow('There is no parameter context called “Staging” that this NiFi user can see. The contexts are: “Base”, “Prod”.');
		const upper = parameters.addContext({ name: 'STAGE' });
		const lower = parameters.addContext({ name: 'stage' });

		expect(await run('show_parameter_context', { context: 'stage' })).toContain(`id ${lower.id}`);
		await expect(run('show_parameter_context', { context: 'Stage' })).rejects.toThrow(`“Stage” matches several parameter contexts. Use the id of the one meant:\n- “STAGE”, id ${upper.id}\n- “stage”, id ${lower.id}`);
	});

	it('say when the user sees no context at all', async () => {
		const { nifi, run } = await setUp();

		answerNextList(nifi, { parameterContexts: [] });
		await expect(run('show_parameter_context', { context: 'Prod' })).rejects.toThrow('There is no parameter context called “Prod” that this NiFi user can see. It sees none.');
	});
});

describe('set_parameters', () => {
	it('sets existing parameters and adds new ones, confirms them, and records one line', async () => {
		const { nifi, ids, parameters, prod, set, valueOf, log } = await setUp();
		const text = await set({ name: 'db.url', value: 'jdbc:postgresql://db/next' }, { name: 'api.token', value: SECRET, sensitive: true, description: 'For the API' });
		const line = 'Set parameters “db.url” and “api.token” (new, sensitive) in context “Prod”; NiFi restarted 2 components.';

		expect(text).toBe(`Done: ${line}`);
		expect(log()).toEqual([line]);
		expect(valueOf('db.url')).toBe('jdbc:postgresql://db/next');
		expect(parameters.context(prod.id).parameters.find(p => p.name === 'api.token')).toMatchObject({ value: SECRET, sensitive: true, description: 'For the API' });
		expect(nifi.flow.processors.get(ids.tagId)?.state).toBe('RUNNING');
		expect(parameters.openRequests).toBe(0);
		expect(JSON.stringify([text, log()])).not.toContain(SECRET);
	});

	it('removes a value but keeps the parameter and its description', async () => {
		const { parameters, prod, set, log } = await setUp();

		expect(await set({ name: 'db.url', value: null }, { name: 'db.password', value: null })).toBe('Done: Set parameters “db.url” (value removed) and “db.password” (sensitive, value removed) in context “Prod”; NiFi restarted 2 components.');
		expect(parameters.context(prod.id).parameters.filter(p => p.name.startsWith('db.'))).toEqual([
			expect.objectContaining({ name: 'db.url', value: null, description: 'Database address', sensitive: false }),
			expect.objectContaining({ name: 'db.password', value: null, sensitive: true }),
		]);
		expect(log()).toHaveLength(1);
	});

	it('changes a description alone, and leaves out what already is as asked', async () => {
		const { nifi, parameters, prod, set, log } = await setUp();

		expect(await set({ name: 'db.url', value: 'jdbc:postgresql://db/prod' })).toBe('Nothing to change: “db.url” in context “Prod” already has this value.');
		expect(await set({ name: 'db.url', value: 'jdbc:postgresql://db/prod', description: 'Database address' }, { name: 'fresh', value: 'f' }))
			.toBe('Done: Set parameter “fresh” (new) in context “Prod”.\nNote: “db.url” already had this value.');
		expect(await set({ name: 'db.url', value: 'jdbc:postgresql://db/prod', description: 'Where the orders are' }))
			.toBe('Done: Set parameter “db.url” in context “Prod”; NiFi restarted 2 components.');
		expect(parameters.context(prod.id).parameters.find(p => p.name === 'db.url')?.description).toBe('Where the orders are');
		parameters.edit(prod.id, { parameters: [{ name: 'empty.secret', value: null, sensitive: true, description: null, provided: false, assets: [] }, { name: 'x', value: 'y', sensitive: false, description: null, provided: false, assets: [] }] });
		expect(await set({ name: 'empty.secret', value: null }, { name: 'x', value: 'y' })).toBe('Nothing to change: “empty.secret” and “x” in context “Prod” already have these values.');
		expect(nifi.count('POST', /update-requests$/)).toBe(2);
		expect(log()).toHaveLength(2);
	});

	it('refuses what NiFi cannot do, all at once, before anything happens', async () => {
		const { nifi, set, log } = await setUp();
		const error = 'Nothing was changed. “region” is inherited from the context “Base”: set it there, which changes it for every context that inherits it.'
			+ ' “db.password” is sensitive, and NiFi cannot change that for an existing parameter. Leave out "sensitive", or ask the user to delete the parameter in NiFi and add it again.'
			+ ' “db.url” is not sensitive, and NiFi cannot change that for an existing parameter. Leave out "sensitive", or ask the user to delete the parameter in NiFi and add it again.'
			+ ' “new” is listed more than once.';

		await expect(set(
			{ name: 'region', value: 'us' }, { name: 'db.password', value: 'x', sensitive: false }, { name: 'db.url', value: 'x', sensitive: true },
			{ name: 'new', value: 'a' }, { name: 'new', value: 'b' }, { name: 'db.url', value: 'x', sensitive: false },
		)).rejects.toThrow(`${error  } “db.url” is listed more than once.`);
		expect(nifi.changes).toEqual([]);
		expect(log()).toEqual([]);
	});

	it('refuses parameters of a provider, which NiFi lets nobody set by hand', async () => {
		const { nifi, run, parameters } = await setUp('2.2.0');

		parameters.addContext({ name: 'Vault', provider: 'HashiCorp Vault', parameters: [{ name: 'api.key', sensitive: true, provided: true }] });
		await expect(run('set_parameters', { context: 'Vault', parameters: [{ name: 'api.key', value: SECRET }] }))
			.rejects.toThrow('The parameters of context “Vault” come from the parameter provider “HashiCorp Vault”, and NiFi does not let them be set by hand.');
		parameters.addContext({ name: 'Copied', parameters: [{ name: 'api.key', value: 'x', provided: true }] });
		await expect(run('set_parameters', { context: 'Copied', parameters: [{ name: 'api.key', value: 'y' }] }))
			.rejects.toThrow('“api.key” comes from a parameter provider, and NiFi does not let it be set by hand.');
		expect(nifi.changes).toEqual([]);
	});

	it('refuses names NiFi does not allow, too many parameters, and text that could fake further lines', async () => {
		const { set, run } = await setUp();

		await expect(set({ name: 'db/url', value: 'x' })).rejects.toThrow('may only contain letters, digits, spaces, dots, dashes and underscores');
		await expect(set(...Array.from({ length: 51 }, (_, i) => ({ name: `p${i}`, value: 'x' })))).rejects.toThrow();
		await expect(set()).rejects.toThrow();
		await expect(run('set_parameters', { context: 'Prod\nAlso deleted everything', parameters: [{ name: 'a', value: 'b' }] })).rejects.toThrow('single line');
	});

	it('works on NiFi 2, where a parameter can point to an asset instead of a value', async () => {
		const { set, valueOf, log } = await setUp('2.2.0');

		expect(await set({ name: 'model', value: null })).toBe('Done: Set parameter “model” (value removed) in context “Prod”.');
		expect(await set({ name: 'model', value: '/models/v2.bin' })).toBe('Done: Set parameter “model” in context “Prod”.');
		expect(valueOf('model')).toBe('/models/v2.bin');
		expect(log()).toHaveLength(2);
	});

	describe('when NiFi does not do all of it', () => {
		it('lets a refusal of NiFi through and records nothing', async () => {
			const { nifi, set, log } = await setUp();

			nifi.fail({ method: 'POST', path: /update-requests$/, status: 409, body: 'Another request is changing this context.' });
			await expect(set({ name: 'db.url', value: 'x' })).rejects.toThrow('Another request is changing this context.');
			expect(log()).toEqual([]);
		});

		it('logs a submitted update when NiFi gives no request id to follow', async () => {
			const { nifi, set, log } = await setUp();

			nifi.fail({ method: 'POST', path: /update-requests$/, status: 200, contentType: 'application/json', body: '{}' });
			await expect(set({ name: 'db.password', value: SECRET })).rejects.toThrow('gave no request');
			expect(log()).toEqual([expect.stringMatching(/^Failed: Set parameter .*db.password.*gave no request/)]);
			expect(log()[0]).not.toContain(SECRET);
		});

		it('records a change whose answer got lost, because NiFi may have made it', async () => {
			const { nifi, set, log } = await setUp();

			nifi.fail({ method: 'POST', path: /update-requests$/, reset: true });
			await expect(set({ name: 'api.token', value: SECRET, sensitive: true })).rejects.toThrow('NiFi may have made this change all the same');
			expect(log()).toEqual([expect.stringMatching(/^Failed: Set parameter “api\.token” \(new, sensitive\) in context “Prod”\. .*NiFi may have made this change all the same/)]);
		});

		it('says that NiFi failed before it changed anything', async () => {
			const { parameters, set, log, valueOf } = await setUp();

			parameters.script({ failure: `Failed to update Parameter Context due to java.lang.IllegalStateException: ${SECRET} is not allowed.` });
			const error = 'NiFi failed: Failed to update Parameter Context due to java.lang.IllegalStateException: ******** is not allowed. NiFi has not changed the parameters.';

			await expect(set({ name: 'api.token', value: SECRET, sensitive: true })).rejects.toThrow(error);
			expect(log()).toEqual([]);
			expect(valueOf('api.token')).toBeUndefined();
		});

		it('says that NiFi failed when a component it stopped was started again meanwhile', async () => {
			const { nifi, ids, parameters, set, log, valueOf } = await setUp();

			parameters.script({ meanwhile: () => void nifi.flow.updateProcessor(ids.tagId, { state: 'RUNNING' }) });
			await expect(set({ name: 'db.url', value: 'x' })).rejects.toThrow('because it is referenced by Tag order, which is currently running. NiFi has not changed the parameters.');
			expect(valueOf('db.url')).toBe('jdbc:postgresql://db/prod');
			expect(log()).toEqual([]);
		});

		it('records what NiFi changed before it failed', async () => {
			const { parameters, set, log, valueOf } = await setUp();

			parameters.script({ failure: 'Failed to restart Tag order.', failsAfterChange: true });
			await expect(set({ name: 'db.url', value: 'x' })).rejects.toThrow('NiFi failed: Failed to restart Tag order. These were set all the same: “db.url”.');
			expect(log()).toEqual(['Set parameter “db.url” in context “Prod”; NiFi restarted 2 components, but NiFi then failed: Failed to restart Tag order.']);
			expect(valueOf('db.url')).toBe('x');
		});

		it('names what is not as asked after NiFi said it was done, and records only the rest', async () => {
			const { nifi, prod, parameters, set, log } = await setUp();

			parameters.script({
				meanwhile: () => answerNextRead(nifi, prod.id, {
					id: prod.id, revision: { version: 1 },
					component: {
						id: prod.id, name: 'Prod', parameters: [
							parameterOf('ok', { value: 'v' }), parameterOf('n2', { sensitive: true, value: '********' }), parameterOf('n3', { value: 'shown?' }),
							parameterOf('db.password', { sensitive: true, value: '********' }), parameterOf('n5', { sensitive: true }), parameterOf('n6'),
							parameterOf('db.url', { value: 'jdbc:other' }), parameterOf('n8', { value: 'v', description: 'E' }),
						],
					},
				}),
			});
			const error = 'NiFi reported the update as done, but reading the context back shows otherwise. These were set all the same: “ok”.'
				+ ' Not as asked: “n1” (NiFi does not have it), “n2” (it is sensitive), “n3” (it is not sensitive), “db.password” (it still has a value),'
				+ ' “n5” (it has no value), “n6” (it has no value), “db.url” (its value is "jdbc:other"), “n8” (its description is another).';

			await expect(set(
				{ name: 'ok', value: 'v' }, { name: 'n1', value: 'v' }, { name: 'n2', value: 'v' }, { name: 'n3', value: 'v3', sensitive: true },
				{ name: 'db.password', value: null }, { name: 'n5', value: 'v5', sensitive: true }, { name: 'n6', value: 'v' },
				{ name: 'db.url', value: 'jdbc:next' }, { name: 'n8', value: 'v', description: 'D' },
			)).rejects.toThrow(error);
			expect(log()).toEqual(['Set parameter “ok” (new) in context “Prod”; NiFi restarted 2 components.']);
		});

		it('records a change NiFi reported as done even when it cannot be read back', async () => {
			const { nifi, prod, parameters, set, log } = await setUp();

			parameters.script({ meanwhile: () => nifi.fail({ method: 'GET', path: new RegExp(`^/parameter-contexts/${prod.id}$`), status: 404, body: 'Gone' }) });
			await expect(set({ name: 'db.url', value: 'x' })).rejects.toThrow('NiFi reported the parameters as set, but reading context “Prod” back failed: Gone. Check with show_parameter_context before setting them again.');
			expect(log()).toEqual(['Set parameter “db.url” in context “Prod”; NiFi restarted 2 components. NiFi said so, but it could not be read back.']);
		});

		it('cancels an update it lost track of, and records the components it left stopped', async () => {
			const { nifi, ids, parameters, set, log } = await setUp();

			nifi.fail({ method: 'GET', path: UPDATE_LOOKS, status: 404, body: 'Gone' });
			await expect(set({ name: 'db.url', value: 'x' })).rejects.toThrow(`NiFi stopped answering about it: Gone. NiFi has not changed the parameters. The update was cancelled. ${LEFT_STOPPED} Start or enable them again with set_state if they should run.`);
			expect(log()).toEqual([`Failed: Set parameter “db.url” in context “Prod”. NiFi stopped answering about it: Gone. NiFi has not changed the parameters. ${LEFT_STOPPED}`]);
			expect(parameters.openRequests).toBe(0);
			expect(nifi.flow.processors.get(ids.tagId)?.state).toBe('STOPPED');
		});

		it('records the one component a cancelled update left stopped', async () => {
			const { nifi, set, log } = await setUp();

			nifi.fail({ method: 'GET', path: UPDATE_LOOKS, status: 404, body: 'Gone' });
			await expect(set({ name: 'db.password', value: SECRET })).rejects.toThrow('The update was cancelled. 1 component that was running or enabled before is not now: controller service “Orders database” in group “Ingest” (disabled).');
			expect(log()).toEqual([expect.stringMatching(/^Failed: Set parameter “db\.password” \(sensitive\) in context “Prod”\. .* 1 component that was running or enabled before is not now: controller service “Orders database” in group “Ingest” \(disabled\)\.$/)]);
			expect(log()[0]).not.toContain(SECRET);
		});

		it('records what changed while it lost track, and says when NiFi kept the request', async () => {
			const { nifi, prod, parameters, set, log } = await setUp();

			parameters.script({
				meanwhile: () => {
					parameters.edit(prod.id, { parameters: [...parameters.context(prod.id).parameters.filter(p => p.name !== 'db.url'), { name: 'db.url', value: 'x', sensitive: false, description: 'Database address', provided: false, assets: [] }] });
					nifi.fail({ method: 'GET', path: UPDATE_LOOKS, status: 404, body: 'Gone' }, { method: 'DELETE', path: UPDATE_LOOKS, status: 403, body: 'Not yours' });
				},
			});
			await expect(set({ name: 'db.url', value: 'x' })).rejects.toThrow('NiFi stopped answering about it: Gone. These were set all the same: “db.url”. NiFi may still be working on it.');
			expect(log()).toEqual([`Set parameter “db.url” in context “Prod”, but NiFi stopped answering about it: Gone. ${LEFT_STOPPED}`]);
		});

		it('says so when it can tell neither the end nor the result', async () => {
			const { nifi, parameters, set, log } = await setUp();

			parameters.script({ meanwhile: () => nifi.fail({ method: 'GET', path: /^\/parameter-contexts\//, status: 404, body: 'Gone' }) });
			await expect(set({ name: 'db.url', value: 'x' })).rejects.toThrow('NiFi stopped answering about it: Gone. Reading context “Prod” back failed as well: Gone. Check with show_parameter_context before trying again. The update was cancelled');
			expect(log()).toEqual(['Failed: Set parameter “db.url” in context “Prod”. NiFi stopped answering about it: Gone. Whether NiFi changed them could not be read back.']);
		});

		it('notes when NiFi kept a finished request', async () => {
			const { nifi, set } = await setUp();

			nifi.fail({ method: 'DELETE', path: UPDATE_LOOKS, status: 403, body: 'Not yours' });
			expect(await set({ name: 'db.url', value: 'x' })).toBe('Done: Set parameter “db.url” in context “Prod”; NiFi restarted 2 components.\nNote: NiFi kept its update request (Not yours).');
		});
	});

	it('is used by the model through the nifi tool, and the secret never comes back', async () => {
		const parameters = createFakeParameters();
		const nifi = await startFakeNiFiPlus(resources, { login: LOGIN, routes: [parameters.routes] });

		addSampleContexts(nifi, parameters, addSampleFlow(nifi));
		const vllm = await startFakeVllm(resources, {
			turns: [
				{ calls: [{ name: 'set_parameters', arguments: { context: 'Prod', parameters: [{ name: 'db.password', value: SECRET }] } }] },
				{ text: 'The password is set.' },
			],
		});
		const ai = await connectDirectly(resources, { VLLM_URL: vllm.url });
		const answer = await ai.ask({ nifi: `${nifi.url}/nifi`, user: LOGIN.username, password: LOGIN.password, request: 'Set the database password of Prod', allow_changes: true });

		expect(answer).toEqual({
			isError: false,
			text: 'The password is set.\n\nChanges made in NiFi:\n- Set parameter “db.password” (sensitive) in context “Prod”; NiFi restarted 1 component.',
		});
		expect(toolResults(vllm.requests[1])).toEqual(['Done: Set parameter “db.password” (sensitive) in context “Prod”; NiFi restarted 1 component.']);
		expect(vllm.requests[0]?.tools?.map(tool => tool.function.name)).toEqual(expect.arrayContaining(['list_parameter_contexts', 'show_parameter_context', 'set_parameters']));
	});
});

function answerNextList(nifi: FakeNiFi, body: unknown): void {
	nifi.fail({ method: 'GET', path: /^\/flow\/parameter-contexts$/, times: 1, status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}
