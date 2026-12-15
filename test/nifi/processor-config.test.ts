import type { NiFiClient, RequestOptions } from 'nifi-analyzer';
import { describe, expect, it } from 'vitest';
import { ChangeError } from '../../src/changes/resolve.js';
import { readProcessor, supportsDynamicProperties, TIMING, updateProcessor, type Timing } from '../../src/nifi/processor-config.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import type { FakeProcessor } from '../../nifi-analyzer/test/support/fake-flow.js';
import { MASK, startFakeProcessorNiFi, type ProcessorConfigOptions } from '../support/fake-processor-config.js';

const resources = useResources();
const FAST: Timing = { stopMs: 200, startMs: 200, checkMs: 200, pollMs: 5 };
const SECRET = 'hunter2-not-for-anybody';

/** A processor with every kind of setting: allowed values, a secret, a property of its own, retries. */
const ENRICH: Partial<FakeProcessor> & { readonly name: string } = {
	name: 'Enrich',
	type: 'org.apache.nifi.processors.standard.InvokeHTTP',
	relationships: [{ name: 'success' }, { name: 'failure', autoTerminate: true, retry: true } as { name: string; autoTerminate: boolean }],
	config: {
		properties: { 'http-method': 'GET', 'Batch Size': '10', password: SECRET, 'x-trace': 'on' },
		descriptors: {
			'http-method': {
				name: 'http-method', displayName: 'HTTP Method', defaultValue: 'GET', required: true,
				allowableValues: [{ allowableValue: { value: 'GET', displayName: 'GET' }, canRead: true }, { allowableValue: { value: 'POST', displayName: 'POST' }, canRead: true }],
			},
			'Batch Size': { name: 'Batch Size', displayName: 'Batch Size', defaultValue: '1', required: false },
			password: { name: 'password', displayName: 'Password', sensitive: true },
			'x-trace': { name: 'x-trace', displayName: 'x-trace', dynamic: true },
		},
		schedulingPeriod: '5 sec', retryCount: 3, retriedRelationships: ['failure'], backoffMechanism: 'PENALIZE_FLOWFILE', maxBackoffPeriod: '10 mins',
	},
};

async function setUp(options: ProcessorConfigOptions & { readonly processor?: Partial<FakeProcessor> } = {}) {
	const nifi = await startFakeProcessorNiFi(resources, options);
	const processor = nifi.flow.addProcessor({ ...ENRICH, ...options.processor });
	return { nifi, client: clientFor(nifi), id: processor.id, now: (): FakeProcessor => nifi.flow.find(nifi.flow.processors, processor.id, 'processor') };
}

describe('reading the settings of a processor', () => {
	it.each([1, 2] as const)('gives every setting and property on NiFi %i, but never a secret', async major => {
		const { client, id } = await setUp({ major });
		const settings = await readProcessor(client, id);
		expect(settings).toMatchObject({
			id, name: 'Enrich', type: 'org.apache.nifi.processors.standard.InvokeHTTP',
			bundle: { group: 'org.apache.nifi', artifact: 'nifi-standard-nar', version: major === 2 ? '2.2.0' : '1.28.0' },
			state: 'STOPPED', runStatus: 'Stopped', activeThreads: 0, validationErrors: [], canWrite: true,
			supports: { parallel: true, batching: true, eventDriven: false, primaryNodeOnly: false },
			config: { schedulingStrategy: 'TIMER_DRIVEN', schedulingPeriod: '5 sec', concurrentlySchedulableTaskCount: 1, executionNode: 'ALL', runDurationMillis: 0, penaltyDuration: '30 sec', yieldDuration: '1 sec', bulletinLevel: 'WARN', comments: '' },
			relationships: [{ name: 'success', autoTerminate: false, retry: false }, { name: 'failure', autoTerminate: true, retry: true }],
			retry: { count: 3, relationships: ['failure'], backoff: 'PENALIZE_FLOWFILE', maxBackoff: '10 mins' },
		});
		expect(settings.properties).toEqual([
			{ name: 'http-method', displayName: 'HTTP Method', current: { sensitive: false, value: 'GET' }, defaultValue: 'GET', allowedValues: [{ value: 'GET', displayName: 'GET' }, { value: 'POST', displayName: 'POST' }], required: true, dynamic: false },
			{ name: 'Batch Size', displayName: 'Batch Size', current: { sensitive: false, value: '10' }, defaultValue: '1', allowedValues: [], required: false, dynamic: false },
			{ name: 'password', displayName: 'Password', current: { sensitive: true, isSet: true }, defaultValue: null, allowedValues: [], required: false, dynamic: false },
			{ name: 'x-trace', displayName: 'x-trace', current: { sensitive: false, value: 'on' }, defaultValue: null, allowedValues: [], required: false, dynamic: true },
		]);
		expect(JSON.stringify(settings)).not.toContain(SECRET);
		expect(JSON.stringify(settings)).not.toContain(MASK);
	});

	it('copes with an answer that leaves most out, and with descriptors in an envelope', async () => {
		const { nifi, client, id } = await setUp();
		nifi.fail({
			method: 'GET', path: /^\/processors\//, status: 200, contentType: 'application/json',
			body: JSON.stringify({
				id, component: {
					relationships: [{}],
					config: {
						properties: { token: 'abc', loose: 'x', unset: null },
						descriptors: {
							token: { propertyDescriptor: { displayName: 'Token' } }, unset: { propertyDescriptor: {} }, odd: 'not an object',
							broken: { propertyDescriptor: 'not an object' }, mode: { allowableValues: [{}, { allowableValue: { value: 'fast' } }] },
						},
						sensitiveDynamicPropertyNames: ['token'],
					},
				},
			}),
		});
		const settings = await readProcessor(client, id);
		expect(settings).toMatchObject({
			name: '', type: 'Unknown', bundle: null, state: 'UNKNOWN', runStatus: 'Unknown', activeThreads: 0, retry: null, canWrite: true,
			relationships: [{ name: '', description: '', autoTerminate: false, retry: false }],
		});
		expect(settings.properties).toEqual([
			{ name: 'token', displayName: 'Token', current: { sensitive: true, isSet: true }, defaultValue: null, allowedValues: [], required: false, dynamic: false },
			{ name: 'unset', displayName: 'unset', current: { sensitive: false, value: null }, defaultValue: null, allowedValues: [], required: false, dynamic: false },
			{ name: 'odd', displayName: 'odd', current: { sensitive: false, value: null }, defaultValue: null, allowedValues: [], required: false, dynamic: true },
			{ name: 'broken', displayName: 'broken', current: { sensitive: false, value: null }, defaultValue: null, allowedValues: [], required: false, dynamic: false },
			{ name: 'mode', displayName: 'mode', current: { sensitive: false, value: null }, defaultValue: null, allowedValues: [{ value: 'fast', displayName: 'fast' }], required: false, dynamic: false },
			{ name: 'loose', displayName: 'loose', current: { sensitive: false, value: 'x' }, defaultValue: null, allowedValues: [], required: false, dynamic: true },
		]);
	});

	it('copes with an answer that has nothing but an empty component', async () => {
		const { nifi, client, id } = await setUp();
		nifi.fail({ method: 'GET', path: /^\/processors\//, status: 200, contentType: 'application/json', body: '{"component":{}}' });
		expect(await readProcessor(client, id)).toMatchObject({ id, relationships: [], properties: [], retry: null, config: { schedulingPeriod: '0 sec' } });
	});

	it('refuses a processor the NiFi user may not view', async () => {
		const { client, id } = await setUp({ processor: { readable: false } });
		expect(await failureOf(readProcessor(client, id))).toBeInstanceOf(ChangeError);
	});
});

describe('whether a processor accepts properties of its own', () => {
	it('is read from the definition of its type on NiFi 2', async () => {
		const { nifi, client, id } = await setUp({ major: 2 });
		const log = nifi.flow.addProcessor({ name: 'Log', type: 'org.apache.nifi.processors.standard.LogAttribute' });
		const custom = nifi.flow.addProcessor({ name: 'Custom', type: 'com.example.Custom' });
		expect(await supportsDynamicProperties(client, await readProcessor(client, id))).toBe(true);
		expect(await supportsDynamicProperties(client, await readProcessor(client, log.id))).toBe(false);
		expect(await supportsDynamicProperties(client, await readProcessor(client, custom.id))).toBeNull();
		expect(nifi.count('GET', /runtime-manifest/)).toBe(0);
	});

	it('is read from the manifest of everything it can run on NiFi 1, which has no definitions', async () => {
		const { nifi, client, id } = await setUp({ major: 1 });
		const log = nifi.flow.addProcessor({ name: 'Log', type: 'org.apache.nifi.processors.standard.LogAttribute' });
		const custom = nifi.flow.addProcessor({ name: 'Custom', type: 'com.example.Custom' });
		expect(await supportsDynamicProperties(client, await readProcessor(client, id))).toBe(true);
		expect(await supportsDynamicProperties(client, await readProcessor(client, log.id))).toBe(false);
		expect(await supportsDynamicProperties(client, await readProcessor(client, custom.id))).toBeNull();
		expect(nifi.count('GET', /processor-definition/)).toBe(0);
	});

	it('is unknown when NiFi leaves it out of its answer', async () => {
		for (const major of [1, 2] as const) {
			const { nifi, client, id } = await setUp({ major });
			const settings = await readProcessor(client, id);
			nifi.fail({ path: /processor-definition|runtime-manifest/, status: 200, contentType: 'application/json', body: '{}' });
			expect(await supportsDynamicProperties(client, settings)).toBeNull();
		}
	});

	it('is unknown for a processor without a bundle, and for a type NiFi 2 cannot describe', async () => {
		const { nifi, client, id } = await setUp({ major: 2 });
		const settings = await readProcessor(client, id);
		expect(await supportsDynamicProperties(client, { ...settings, bundle: null })).toBeNull();
		nifi.fail({ path: /processor-definition/, status: 404, body: 'Unable to find definition' });
		expect(await supportsDynamicProperties(client, settings)).toBeNull();
		nifi.recover();
		nifi.fail({ path: /processor-definition/, status: 403, body: 'Forbidden' });
		expect((await failureOf(supportsDynamicProperties(client, settings))).message).toBe('Forbidden');
	});
});

describe('changing the settings of a processor', () => {
	it('sends only what changes, with the latest revision, and leaves a stopped processor stopped', async () => {
		const { nifi, client, id, now } = await setUp();
		nifi.flow.updateProcessor(id, {});
		const applied = await updateProcessor(client, await readProcessor(client, id), { properties: { 'Batch Size': '100' }, concurrentlySchedulableTaskCount: 4 }, FAST);
		expect(applied).toMatchObject({ kind: 'sent', failure: null, restart: { kind: 'was-not-running' }, after: { config: { concurrentlySchedulableTaskCount: 4 } } });
		const put = nifi.requests.find(request => request.method === 'PUT');
		expect(put?.body).toMatchObject({ revision: { version: 1 }, component: { id, config: { properties: { 'Batch Size': '100' }, concurrentlySchedulableTaskCount: 4 } } });
		expect(Object.keys((put?.body as { component: { config: object } }).component.config)).toEqual(['properties', 'concurrentlySchedulableTaskCount']);
		expect(nifi.changes).toEqual([`PUT /processors/${id}`]);
		expect(now()).toMatchObject({ state: 'STOPPED', config: { properties: { 'Batch Size': '100' } } });
	});

	it('stops a running processor, waits until its threads have ended, changes it and starts it again', async () => {
		const { nifi, client, id, now } = await setUp({ processor: { state: 'RUNNING', readsUntilIdle: 3 } });
		const applied = await updateProcessor(client, await readProcessor(client, id), { penaltyDuration: '1 min' }, FAST);
		expect(applied).toMatchObject({ kind: 'sent', failure: null, restart: { kind: 'started' }, after: { config: { penaltyDuration: '1 min' } } });
		expect(nifi.changes).toEqual([`PUT /processors/${id}/run-status`, `PUT /processors/${id}`, `PUT /processors/${id}/run-status`]);
		expect(now()).toMatchObject({ state: 'RUNNING', config: { penaltyDuration: '1 min' } });
	});

	it('waits until NiFi has checked the new settings before it starts the processor', async () => {
		const { client, id, now } = await setUp({ validatingMs: 60, processor: { state: 'RUNNING' } });
		expect(await updateProcessor(client, await readProcessor(client, id), { yieldDuration: '2 sec' }, FAST)).toMatchObject({ restart: { kind: 'started' } });
		expect(now().state).toBe('RUNNING');
	});

	it('changes nothing when the threads do not end in time, and starts the processor again once they have', async () => {
		const { nifi, client, id, now } = await setUp({ processor: { state: 'RUNNING', readsUntilIdle: 2 } });
		const applied = await updateProcessor(client, await readProcessor(client, id), { comments: 'busy' }, { ...FAST, stopMs: 0 });
		expect(applied).toEqual({ kind: 'busy', threads: 1, restart: { kind: 'started' } });
		expect(nifi.count('PUT', /^\/processors\/[^/]+$/)).toBe(0);
		expect(now().state).toBe('RUNNING');
	});

	it('says so when the threads still do not let it start again', async () => {
		const { nifi, client, id, now } = await setUp({ processor: { state: 'RUNNING', readsUntilIdle: 10_000 } });
		const applied = await updateProcessor(client, await readProcessor(client, id), { comments: 'busy' }, { ...FAST, stopMs: 30 });
		expect(applied).toMatchObject({ kind: 'busy', threads: 1, restart: { kind: 'not-started', reason: expect.stringContaining('cannot be started because it is not stopped') } });
		expect(nifi.count('PUT', /^\/processors\/[^/]+$/)).toBe(0);
		expect(now().state).toBe('STOPPED');
	});

	it('leaves a processor stopped that is invalid after the change', async () => {
		const { nifi, client, id, now } = await setUp({ processor: { state: 'RUNNING' }, afterUpdate: () => ({ validationErrors: ["'Batch Size' is invalid because it must be a number"] }) });
		const applied = await updateProcessor(client, await readProcessor(client, id), { properties: { 'Batch Size': 'many' } }, FAST);
		expect(applied).toMatchObject({ kind: 'sent', restart: { kind: 'invalid', problems: ["'Batch Size' is invalid because it must be a number"] } });
		expect(nifi.changes).toEqual([`PUT /processors/${id}/run-status`, `PUT /processors/${id}`]);
		expect(now().state).toBe('STOPPED');
	});

	it('gives NiFi’s refusal with what it reads afterwards, and starts the processor again', async () => {
		const { nifi, client, id, now } = await setUp({ processor: { state: 'RUNNING' } });
		nifi.fail({ method: 'PUT', path: /^\/processors\/[^/]+$/, status: 400, body: 'Penalty Duration is not a valid time duration', times: 1 });
		const applied = await updateProcessor(client, await readProcessor(client, id), { penaltyDuration: '1 lightyear' }, FAST);
		expect(applied).toMatchObject({ kind: 'sent', failure: 'Penalty Duration is not a valid time duration', restart: { kind: 'started' }, after: { config: { penaltyDuration: '30 sec' } } });
		expect(now().state).toBe('RUNNING');
	});

	it('says when it cannot be read back at all', async () => {
		const { nifi, client, id } = await setUp();
		const before = await readProcessor(client, id);
		nifi.fail({ method: 'PUT', path: /^\/processors\/[^/]+$/, reset: true }, { method: 'GET', path: /^\/processors\//, status: 503, body: 'Down for maintenance' });
		const applied = await updateProcessor(client, before, { comments: 'gone' }, FAST);
		expect(applied).toMatchObject({ kind: 'unknown', restart: { kind: 'was-not-running' } });
		expect(applied.kind === 'unknown' && applied.error).toMatch(/Down for maintenance|may have made this change/);
	});

	it('says when NiFi accepted the change but it cannot be read back', async () => {
		const { nifi, id } = await setUp();
		const client = clientFor(nifi);
		let isChanged = false;
		const blind: NiFiClient = {
			...client,
			get: async <T>(path: string, options?: RequestOptions): Promise<T> => {
				if (isChanged) throw new ChangeError('NiFi went away');
				return client.get<T>(path, options);
			},
			put: async <T>(path: string, body: unknown, options?: RequestOptions): Promise<T> => {
				const answer = await client.put<T>(path, body, options);
				isChanged = true;
				return answer;
			},
		};
		expect(await updateProcessor(blind, await readProcessor(client, id), { comments: 'blind' }, FAST)).toEqual({ kind: 'unknown', error: 'NiFi went away', restart: { kind: 'was-not-running' } });
	});

	it('says when NiFi accepts the start but the processor does not run', async () => {
		const { nifi, id } = await setUp({ processor: { state: 'RUNNING' } });
		const client = clientFor(nifi);
		let started = false;
		const stuck: NiFiClient = {
			...client,
			get: async <T>(path: string, options?: RequestOptions): Promise<T> => {
				const answer = await client.get<{ status?: object; component?: object }>(path, options);
				return (started ? { ...answer, status: { runStatus: 'Stopped' }, component: { ...answer.component, state: 'STOPPED' } } : answer) as T;
			},
			put: async <T>(path: string, body: unknown, options?: RequestOptions): Promise<T> => {
				started ||= path.endsWith('/run-status') && (body as { state?: string }).state === 'RUNNING';
				return client.put<T>(path, body, options);
			},
		};
		const applied = await updateProcessor(stuck, await readProcessor(stuck, id), { comments: 'stuck' }, FAST);
		expect(applied).toMatchObject({ restart: { kind: 'not-started', reason: 'NiFi still reports it as stopped' } });
	});

	it('waits 30 seconds for threads, 15 for a start and 5 for NiFi to check the settings', () => {
		expect(TIMING).toEqual({ stopMs: 30_000, startMs: 15_000, checkMs: 5_000, pollMs: 500 });
	});
});
