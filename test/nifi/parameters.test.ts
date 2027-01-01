import type { NiFiClient } from 'nifi-analyzer';
import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { getParameterContext, listParameterContexts, updateParameters, type ParameterChange } from '../../src/nifi/parameters.js';
import { CLIENT_ID } from '../../src/nifi/revision.js';
import { addSampleContexts, createFakeParameters } from '../support/fake-parameters.js';
import { at, startFakeNiFiPlus } from '../support/fake-nifi-plus.js';

const resources = useResources();
const FAST = { maxPollMs: 5 } as const;

async function setUp(version = '1.28.0') {
	const parameters = createFakeParameters({ version });
	const nifi = await startFakeNiFiPlus(resources, { version, routes: [parameters.routes] });
	const ids = addSampleFlow(nifi);
	const { base, prod } = addSampleContexts(nifi, parameters, ids);

	return { nifi, ids, parameters, client: clientFor(nifi), base, prod };
}

const url = (value: string | null): ParameterChange => ({ name: 'db.url', value, sensitive: false, description: 'Database address' });

describe('reading parameter contexts', () => {
	it('lists each context with its own parameters, what it inherits and the groups bound to it', async () => {
		const { client, ids, base, prod, parameters } = await setUp();

		parameters.addContext({ name: 'Vault', provider: 'HashiCorp Vault', parameters: [{ name: 'api.key', sensitive: true, provided: true }] });
		const hidden = parameters.addContext({ name: 'Hidden', readable: false });

		expect(await listParameterContexts(client)).toEqual([
			{ id: base.id, name: 'Base', description: '', parameterCount: 1, inheritsFrom: [], boundGroups: [{ id: ids.billingId, name: 'Billing' }], provider: null },
			{
				id: prod.id, name: 'Prod', description: 'Production settings', parameterCount: 3, inheritsFrom: [{ id: base.id, name: 'Base' }],
				boundGroups: [{ id: ids.ingestId, name: 'Ingest' }, { id: ids.deliverId, name: 'Deliver' }], provider: null,
			},
			expect.objectContaining({ name: 'Vault', provider: 'HashiCorp Vault' }),
			{ id: hidden.id, name: null, description: '', parameterCount: 0, inheritsFrom: [], boundGroups: [], provider: null },
		]);
	});

	it('shows inherited parameters with the context that defines them, and never the value of a sensitive one', async () => {
		const { client, ids, base, prod } = await setUp();
		const context = await getParameterContext(client, prod.id);

		expect(context.revision).toBe(0);
		expect(context.parameters).toEqual([
			{
				name: 'db.url', description: 'Database address', sensitive: false, value: 'jdbc:postgresql://db/prod', hasValue: true, inheritedFrom: null,
				provided: false, assets: [], referencedBy: [
					{ id: ids.tagId, kind: 'PROCESSOR', name: 'Tag order', state: 'RUNNING', groupName: 'Ingest' },
					{ id: ids.serviceId, kind: 'CONTROLLER_SERVICE', name: 'Orders database', state: 'ENABLED', groupName: 'Ingest' },
				],
			},
			expect.objectContaining({ name: 'db.password', sensitive: true, value: null, hasValue: true }),
			expect.objectContaining({ name: 'model', value: null, hasValue: false, assets: [] }),
			expect.objectContaining({ name: 'region', value: 'eu', inheritedFrom: { id: base.id, name: 'Base' }, referencedBy: [expect.objectContaining({ name: 'Slow enrich' })] }),
		]);
		expect(JSON.stringify(context)).not.toContain('old-secret');
	});

	it('shows the assets a parameter points to on NiFi 2', async () => {
		const { client, prod } = await setUp('2.2.0');
		const { parameters } = await getParameterContext(client, prod.id);

		expect(parameters.find(parameter => parameter.name === 'model')).toMatchObject({ value: null, assets: ['model.bin'] });
	});

	it('survive answers that leave everything out', async () => {
		const { nifi, client } = await setUp();
		const json = (path: RegExp, body: unknown) => nifi.fail({ path, times: 1, status: 200, contentType: 'application/json', body: JSON.stringify(body) });

		json(/^\/flow\/parameter-contexts$/, {});
		expect(await listParameterContexts(client)).toEqual([]);
		json(/^\/flow\/parameter-contexts$/, { parameterContexts: [{}, {
			component: {
				id: 'c', parameters: [{}, { parameter: { name: 'x', inherited: true, value: null, parameterContext: {}, referencingComponents: [{}], referencedAssets: [{}] } }],
				boundProcessGroups: [{ id: 'g' }], inheritedParameterContexts: [{ component: { id: 'p' } }], parameterProviderConfiguration: { component: {} },
			},
		}] });
		expect(await listParameterContexts(client)).toEqual([
			{ id: '', name: null, description: '', parameterCount: 0, inheritsFrom: [], boundGroups: [], provider: null },
			{ id: 'c', name: null, description: '', parameterCount: 1, inheritsFrom: [{ id: 'p', name: null }], boundGroups: [{ id: 'g', name: null }], provider: 'unknown' },
		]);
		json(/^\/parameter-contexts\/c$/, { component: { parameterProviderConfiguration: { component: { parameterProviderId: 'provider-7' } }, parameters: [{ parameter: { name: 'x', inherited: true, parameterContext: {}, referencingComponents: [{}], referencedAssets: [{}] } }] } });
		expect(await getParameterContext(client, 'c')).toEqual({
			id: '', name: null, description: '', parameterCount: 0, inheritsFrom: [], boundGroups: [], provider: 'provider-7', revision: 0,
			parameters: [{
				name: 'x', description: '', sensitive: false, value: null, hasValue: false, inheritedFrom: { id: '', name: null }, provided: false,
				assets: ['unknown'], referencedBy: [{ id: '', kind: 'COMPONENT', name: 'No permission to view', state: 'UNKNOWN', groupName: null }],
			}],
		});
	});

	it('let NiFi’s refusal through when the user may not see a context', async () => {
		const { client, parameters } = await setUp();
		const hidden = parameters.addContext({ name: 'Hidden', readable: false });

		expect(await failureOf(getParameterContext(client, hidden.id))).toMatchObject({ kind: 'forbidden', message: expect.stringContaining('Unable to view Parameter Context') });
	});
});

describe('changing parameters', () => {
	it('sends only the given parameters with the current revision, follows the request and removes it', async () => {
		const { nifi, client, ids, prod, base, parameters } = await setUp();
		const before = await getParameterContext(client, prod.id);
		const outcome = await updateParameters(client, before, [url('jdbc:postgresql://db/next'), { name: 'db.password', value: null, sensitive: true, description: null }], FAST);

		expect(outcome).toEqual({ state: 'complete', restarted: 2, notRemoved: null });
		const [post] = nifi.requests.filter(request => request.method === 'POST' && request.path.endsWith('update-requests'));

		expect(post?.body).toEqual({
			id: prod.id,
			revision: { version: 0, clientId: CLIENT_ID },
			component: {
				id: prod.id,
				parameters: [
					{ parameter: { name: 'db.url', value: 'jdbc:postgresql://db/next', sensitive: false, description: 'Database address' } },
					{ parameter: { name: 'db.password', value: null, sensitive: true, description: null, valueRemoved: true } },
				],
				inheritedParameterContexts: [{ id: base.id, component: { id: base.id } }],
			},
		});
		expect(nifi.count('GET', /update-requests\//)).toBe(2);
		expect(nifi.count('DELETE', /update-requests\//)).toBe(1);
		expect(parameters.openRequests).toBe(0);
		const after = parameters.context(prod.id);

		expect(after.revision).toBe(1);
		expect(after.parameters.map(({ name, value }) => [name, value])).toEqual([['model', null], ['db.url', 'jdbc:postgresql://db/next'], ['db.password', null]]);
		expect(nifi.flow.processors.get(ids.tagId)?.state).toBe('RUNNING');
		expect(nifi.flow.services.get(ids.serviceId)?.state).toBe('ENABLED');
	});

	it('works the same on NiFi 2, and counts nothing as restarted when nothing used the parameter', async () => {
		const { client, prod, parameters } = await setUp('2.2.0');
		const outcome = await updateParameters(client, await getParameterContext(client, prod.id), [{ name: 'fresh', value: 'x', sensitive: false, description: null }], FAST);

		expect(outcome).toEqual({ state: 'complete', restarted: 0, notRemoved: null });
		expect(parameters.context(prod.id).parameters.find(parameter => parameter.name === 'fresh')?.value).toBe('x');
	});

	it('does not wait when NiFi is done at once', async () => {
		const { nifi, client, prod, parameters } = await setUp();

		parameters.script({ looks: 0 });
		expect(await updateParameters(client, await getParameterContext(client, prod.id), [url('a')], FAST)).toMatchObject({ state: 'complete' });
		expect(nifi.count('GET', /update-requests\//)).toBe(0);
		expect(nifi.count('DELETE', /update-requests\//)).toBe(1);
	});

	it('reports a failure of NiFi, and still removes the request', async () => {
		const { nifi, client, prod, parameters } = await setUp();

		parameters.script({ failure: 'Failed to update Parameter Context due to java.lang.IllegalStateException: no' });
		const outcome = await updateParameters(client, await getParameterContext(client, prod.id), [url('a')], FAST);

		expect(outcome).toEqual({ state: 'failed', reason: 'Failed to update Parameter Context due to java.lang.IllegalStateException: no', restarted: 2, notRemoved: null });
		expect(nifi.count('DELETE', /update-requests\//)).toBe(1);
		expect(parameters.context(prod.id).revision).toBe(0);
	});

	it('gives up after its time, and cancels the request, which leaves stopped what NiFi stopped', async () => {
		const { nifi, client, ids, prod, parameters } = await setUp();

		parameters.script({ looks: Infinity });
		const outcome = await updateParameters(client, await getParameterContext(client, prod.id), [url('a')], { timeoutMs: 60, maxPollMs: 10 });

		expect(outcome).toEqual({ state: 'unfinished', reason: 'NiFi did not finish within 1 s', notRemoved: null });
		expect(parameters.openRequests).toBe(0);
		expect(parameters.context(prod.id).revision).toBe(0);
		expect(nifi.flow.processors.get(ids.tagId)?.state).toBe('STOPPED');
	});

	it('stops following when NiFi no longer answers about the request', async () => {
		const { nifi, client, prod } = await setUp();

		nifi.fail({ method: 'GET', path: /update-requests\//, status: 404, body: 'Could not find request' });
		const outcome = await updateParameters(client, await getParameterContext(client, prod.id), [url('a')], FAST);

		expect(outcome).toEqual({ state: 'unfinished', reason: 'NiFi stopped answering about it: Could not find request', notRemoved: null });
		expect(nifi.count('DELETE', /update-requests\//)).toBe(1);
	});

	it('says why the request could not be removed', async () => {
		const { nifi, client, prod, parameters } = await setUp();

		nifi.fail({ method: 'DELETE', path: /update-requests\//, status: 403, body: 'Not yours' });
		const outcome = await updateParameters(client, await getParameterContext(client, prod.id), [url('a')], FAST);

		expect(outcome).toEqual({ state: 'complete', restarted: 2, notRemoved: 'Not yours' });
		expect(parameters.openRequests).toBe(1);
	});

	it('lets a refusal through when the revision is stale, and starts nothing', async () => {
		const { client, prod, parameters } = await setUp();
		const before = await getParameterContext(client, prod.id);

		parameters.edit(prod.id, {});
		const error = await failureOf(updateParameters(client, before, [url('a')], FAST));

		expect(error).toMatchObject({ kind: 'conflict', message: expect.stringContaining('is not the most up-to-date revision') });
		expect(parameters.openRequests).toBe(0);
	});

	it('warns that a change whose answer got lost may have happened', async () => {
		const { nifi, client, prod } = await setUp();

		nifi.fail({ method: 'POST', path: /update-requests$/, reset: true });
		const error = await failureOf(updateParameters(client, await getParameterContext(client, prod.id), [url('a')], FAST));

		expect(error.message).toContain('NiFi may have made this change all the same');
	});

	it('refuses an answer that gives no request to follow', async () => {
		const { nifi, client, prod } = await setUp();

		nifi.fail({ method: 'POST', path: /update-requests$/, status: 200, contentType: 'application/json', body: '{}' });
		const error = await failureOf(updateParameters(client, await getParameterContext(client, prod.id), [url('a')], FAST));

		expect(error).toMatchObject({ kind: 'server', message: expect.stringContaining('gave no request to follow it by') });
	});

	it('does not hide a bug behind a failed look at the request', async () => {
		const stub: NiFiClient = {
			url: 'http://stub', username: '', login: async () => {},
			post: async <T>() => ({ request: { requestId: 'r' } }) as T,
			get: async () => { throw new TypeError('x is undefined'); },
			put: async () => { throw new Error('not used'); },
			delete: async <T>() => ({}) as T,
		};
		const context = { id: 'c', name: 'C', description: '', parameterCount: 0, inheritsFrom: [], boundGroups: [], provider: null, revision: 0, parameters: [] };

		await expect(updateParameters(stub, context, [url('a')], FAST)).rejects.toThrow(TypeError);
	});

	it('lets the fake check what NiFi checks', async () => {
		const { nifi, client, prod } = await setUp();
		const post = (body: object) => failureOf(client.post(`/parameter-contexts/${prod.id}/update-requests`, body));
		const revision = { version: 0, clientId: CLIENT_ID };

		expect((await post({ revision, component: { id: 'other' } })).message).toContain('does not match');
		expect((await post({ revision, component: { id: prod.id } })).message).toContain('must be specified');
		expect((await post({ revision, component: { id: prod.id, parameters: [{ parameter: { name: 'bad/name', value: 'x' } }] } })).message).toContain('not a valid Parameter Name');
		expect((await post({ revision, component: { id: prod.id, parameters: [{ parameter: { name: 'db.password', value: 'x', sensitive: false } }] } })).message)
			.toContain("would change Parameter 'db.password' from sensitive to not sensitive");
		expect(at(nifi.requests.at(-1)?.body, 'revision', 'version')).toBe(0);
	});
});
