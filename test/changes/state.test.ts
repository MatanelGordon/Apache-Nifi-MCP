import { describe, expect, it } from 'vitest';
import { findComponent } from '../../src/changes/resolve.js';
import { planState, type Action } from '../../src/changes/state.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import type { FakeNiFi } from '../../nifi-analyzer/test/support/fake-nifi.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';

const resources = useResources();

async function sample() {
	const nifi = await resources.nifi();
	return { nifi, ids: addSampleFlow(nifi) };
}
const plan = async (nifi: FakeNiFi, reference: string, action: Action) => {
	const client = clientFor(nifi);
	return planState(client, await findComponent(client, reference), action);
};
const refusal = async (nifi: FakeNiFi, reference: string, action: Action): Promise<string> => (await failureOf(plan(nifi, reference, action))).message;

describe('a processor', () => {
	it('is described while planning, and only changed when the plan runs', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Slow enrich', 'stop');
		expect(change.summary).toBe('Stop processor “Slow enrich” in NiFi Flow / Deliver');
		expect(nifi.changes).toEqual([]);
		expect(await change.run()).toBe('Processor “Slow enrich” in NiFi Flow / Deliver is now stopped');
		expect(nifi.flow.processors.get(ids.slowId)?.state).toBe('STOPPED');
		expect(nifi.changes).toEqual([`PUT /processors/${ids.slowId}/run-status`]);
	});

	it('can be started, disabled and enabled again', async () => {
		const { nifi } = await sample();
		const { id } = nifi.flow.addProcessor({ name: 'Extra' });
		const stateAfter = async (action: Action) => {
			await (await plan(nifi, 'Extra', action)).run();
			return nifi.flow.processors.get(id)?.state;
		};
		expect(await stateAfter('start')).toBe('RUNNING');
		expect(await stateAfter('stop')).toBe('STOPPED');
		expect(await stateAfter('disable')).toBe('DISABLED');
		expect(await stateAfter('enable')).toBe('STOPPED');
	});

	it('that runs is stopped first when it should be disabled', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Slow enrich', 'disable');
		expect(change.summary).toContain('Stop and disable');
		await change.run();
		expect(nifi.flow.processors.get(ids.slowId)).toMatchObject({ state: 'DISABLED', revision: 2 });
	});

	it('that is still finishing a task counts as stopped only when that is done', async () => {
		const { nifi, ids } = await sample();
		nifi.flow.updateProcessor(ids.slowId, { readsUntilIdle: 1 });
		const reads = () => nifi.count('GET', new RegExp(`/processors/${ids.slowId}$`));
		const change = await plan(nifi, 'Slow enrich', 'stop');
		const before = reads();
		expect(await change.run()).toContain('is now stopped');
		// The revision, the state with a busy thread, and the state without.
		expect(reads() - before).toBe(3);
	});

	it('is done when NiFi accepted it but the new component state cannot be read', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Slow enrich', 'stop');
		const path = new RegExp(`/processors/${ids.slowId}$`);
		nifi.fail({ method: 'GET', path, times: 1 }, { method: 'GET', path, status: 503, body: 'busy' });
		expect(await change.run()).toContain('NiFi accepted the change, but its new state could not be read (busy).');
		expect(nifi.flow.processors.get(ids.slowId)?.state).toBe('STOPPED');
	});

	it('tells that it was stopped when only the disabling fails', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Slow enrich', 'disable');
		const path = new RegExp(`/processors/${ids.slowId}$`);
		nifi.fail({ method: 'GET', path, times: 2 }, { method: 'GET', path, status: 503, body: 'busy' });
		expect((await failureOf(change.run())).message).toMatch(/NiFi accepted the change, but its new state could not be read \(busy\)\. Disabling it failed: busy$/);
		expect(nifi.flow.processors.get(ids.slowId)?.state).toBe('STOPPED');
	});

	it.each<[Action, string, string]>([
		['start', 'Slow enrich', 'is already running'], ['stop', 'Call billing API', 'is not running (invalid)'], ['enable', 'Slow enrich', 'is not disabled (running)'],
		['start', 'Off', 'is disabled. Enable it first.'], ['disable', 'Off', 'is already disabled'],
		['start', 'Call billing API', "cannot start until this is fixed:\n- 'HTTP URL' is invalid because HTTP URL is required\n- "],
	])('is not asked to %s when that makes no sense: “%s” %s', async (action, name, reason) => {
		const { nifi } = await sample();
		nifi.flow.addProcessor({ name: 'Off', state: 'DISABLED' });
		expect(await refusal(nifi, name, action)).toContain(reason);
	});
});

describe('a component that somebody else changed between plan and approval', () => {
	it('is changed all the same, because the latest revision is read right before', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Slow enrich', 'stop');
		nifi.flow.updateProcessor(ids.slowId, { name: 'Renamed meanwhile' });
		nifi.flow.updateProcessor(ids.slowId, { y: 999 });
		await change.run();
		expect(nifi.flow.processors.get(ids.slowId)).toMatchObject({ state: 'STOPPED', name: 'Renamed meanwhile', revision: 3 });
	});

	it('leads to the error of NiFi when the change is no longer possible', async () => {
		const { nifi } = await sample();
		const { id } = nifi.flow.addProcessor({ name: 'Extra' });
		const change = await plan(nifi, 'Extra', 'start');
		nifi.flow.updateProcessor(id, { validationErrors: ['broken meanwhile'] });
		expect(await failureOf(change.run())).toMatchObject({ kind: 'conflict', message: expect.stringContaining('not valid') });
	});
});

describe('a port', () => {
	it('is started and stopped like a processor', async () => {
		const { nifi, ids } = await sample();
		expect(await (await plan(nifi, 'Deliver / in', 'stop')).run()).toBe('Input port “in” in NiFi Flow / Deliver is now stopped');
		expect(await (await plan(nifi, 'Ingest / orders', 'stop')).run()).toContain('Output port “orders”');
		expect([ids.ordersInId, ids.ordersOutId].map(id => nifi.flow.ports.get(id)?.state)).toEqual(['STOPPED', 'STOPPED']);
	});
});

describe('a process group', () => {
	it('is stopped with everything in it, and the numbers are told before and after', async () => {
		const { nifi } = await sample();
		const change = await plan(nifi, 'Deliver', 'stop');
		expect(change).toMatchObject({ summary: 'Stop everything in process group “Deliver” in NiFi Flow: 3 components — “Slow enrich”, “Audit log”, “in”', warnings: [] });
		expect(await change.run()).toBe('Process group “Deliver” in NiFi Flow now has 0 running, 3 stopped, 0 invalid, 0 disabled processors and ports');
	});

	it('that is the whole flow comes with a warning', async () => {
		const { nifi } = await sample();
		expect(await plan(nifi, 'root', 'stop')).toMatchObject({ summary: expect.stringContaining('“NiFi Flow”: 8 components'), warnings: ['This is the whole NiFi flow.'] });
	});

	it('tells what will be left out', async () => {
		const { nifi, ids } = await sample();
		expect((await plan(nifi, 'Billing', 'disable')).warnings).toEqual(['2 running components are skipped. Stop them first to disable them too.']);
		nifi.flow.updateProcessor(ids.tickId, { state: 'STOPPED' });
		expect((await plan(nifi, 'Billing', 'start')).warnings).toEqual(['1 invalid component is skipped.']);
	});

	it('is enabled again', async () => {
		const { nifi, ids } = await sample();
		nifi.flow.updateProcessor(ids.tickId, { state: 'DISABLED' });
		await (await plan(nifi, 'Billing', 'enable')).run();
		expect(nifi.flow.processors.get(ids.tickId)?.state).toBe('STOPPED');
	});

	// NiFi checks the settings of a processor again after a stop, and cannot say meanwhile whether it can start.
	it('waits for components that NiFi is still checking', async () => {
		const { nifi, ids } = await sample();
		await (await plan(nifi, 'Deliver', 'stop')).run();
		nifi.flow.updateProcessor(ids.auditId, { validatingUntil: Date.now() + 400 });
		expect(await plan(nifi, 'Deliver', 'start')).toMatchObject({ summary: expect.stringContaining(': 3 components — '), warnings: [] });
		nifi.flow.updateProcessor(ids.auditId, { validatingUntil: Date.now() + 400 });
		const change = await plan(nifi, 'Audit log', 'start');
		nifi.flow.updateProcessor(ids.slowId, { validationErrors: ['A value is missing.'], validatingUntil: Date.now() + 400 });
		expect(await refusal(nifi, 'Slow enrich', 'start')).toContain('cannot start until this is fixed');
		expect(await change.run()).toContain('is now running');
	});

	it('says which ones are left out because the check takes long', async () => {
		const { nifi, ids } = await sample();
		await (await plan(nifi, 'Deliver', 'stop')).run();
		nifi.flow.updateProcessor(ids.auditId, { validatingUntil: Infinity });
		expect(await plan(nifi, 'Deliver', 'start')).toMatchObject({
			summary: expect.stringContaining(': 2 components — '),
			warnings: ['1 component is skipped, because NiFi is still checking its settings.'],
		});
	}, 15_000);

	it('names up to five affected components and says how many more there are', async () => {
		const { nifi } = await sample();
		const group = nifi.flow.addGroup({ name: 'Large' });
		for (let index = 1; index <= 17; index++) nifi.flow.addProcessor({ groupId: group.id, name: `Waiting ${index}` });
		const change = await plan(nifi, group.id, 'start');
		expect(change.summary).toContain('17 components — “Waiting 1”, “Waiting 2”, “Waiting 3”, “Waiting 4”, “Waiting 5”, and 12 more');
	});

	it('is changed by naming every component, so that NiFi never picks others', async () => {
		const { nifi, ids } = await sample();
		const waiting = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Waiting' });
		nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Not ready', validationErrors: ['A value is missing.'] });
		const change = await plan(nifi, 'Deliver', 'start');
		expect(change).toMatchObject({ summary: expect.stringContaining('1 component — “Waiting”'), warnings: ['1 invalid component is skipped.'] });
		await change.run();
		const sent = nifi.requests.find(request => request.method === 'PUT');
		expect(sent?.body).toMatchObject({ state: 'RUNNING', components: { [waiting.id]: { version: waiting.revision } } });
		expect(Object.keys((sent?.body as { components: object }).components)).toEqual([waiting.id]);
	});

	it('is not changed at all when one component was edited after the plan', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Deliver', 'stop');
		nifi.flow.updateProcessor(ids.slowId, { name: 'Other work' });
		expect((await failureOf(change.run())).name).toBe('NiFiError');
		expect(nifi.flow.processors.get(ids.auditId)?.state).toBe('RUNNING');
	});

	it('leaves out what the NiFi user may not operate, and says so', async () => {
		const { nifi, ids } = await sample();
		const secret = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Secret', state: 'RUNNING', readable: false });
		const change = await plan(nifi, 'Deliver', 'stop');
		expect(change).toMatchObject({ summary: expect.stringContaining(': 3 components — '), warnings: ['1 component is skipped, because this NiFi user may not stop it.'] });
		expect(await change.run()).toContain('now has 1 running, 3 stopped');
		expect(nifi.flow.processors.get(secret.id)?.state).toBe('RUNNING');
		expect(await refusal(nifi, 'Deliver', 'stop')).toMatch(/There is nothing to stop .* This NiFi user may not stop 1 of them\./);
	});

	it('is left alone when there is nothing to do', async () => {
		const { nifi } = await sample();
		expect(await refusal(nifi, 'Deliver', 'start')).toBe('There is nothing to start in process group “Deliver” in NiFi Flow (3 running, 0 stopped, 0 invalid, 0 disabled).');
	});

	it('is done when NiFi accepted it but the new group state cannot be read', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Deliver', 'stop');
		nifi.fail({ method: 'GET', path: new RegExp(`/process-groups/${ids.deliverId}$`), status: 503, body: 'busy' });
		expect(await change.run()).toContain('NiFi accepted the change, but its new state could not be read (busy).');
	});
});

describe('a controller service', () => {
	it('is enabled and disabled', async () => {
		const { nifi } = await sample();
		const { id } = nifi.flow.addService({ name: 'Cache' });
		expect(await (await plan(nifi, 'Cache', 'enable')).run()).toBe('Controller service “Cache” in NiFi Flow is now enabled');
		expect(await (await plan(nifi, 'Cache', 'disable')).run()).toContain('is now disabled');
		expect(nifi.flow.services.get(id)).toMatchObject({ state: 'DISABLED', revision: 2 });
	});

	it('is not disabled while running components use it, and these are named', async () => {
		const { nifi } = await sample();
		expect(await refusal(nifi, 'Orders database', 'disable')).toContain('is in use. Stop or disable these first: “Tag order”.');
	});

	it('cannot be started, be enabled twice, or be enabled with problems', async () => {
		const { nifi } = await sample();
		nifi.flow.addService({ name: 'Broken', validationErrors: ['URL is required'] });
		expect(await refusal(nifi, 'Orders database', 'start')).toContain('cannot be started. Use enable or disable.');
		expect(await refusal(nifi, 'Orders database', 'enable')).toContain('is already enabled');
		expect(await refusal(nifi, 'Broken', 'enable')).toContain('cannot be enabled until this is fixed:\n- URL is required');
	});

	it('is done when NiFi accepted it but the new service state cannot be read', async () => {
		const { nifi } = await sample();
		const service = nifi.flow.addService({ name: 'Cache' });
		const change = await plan(nifi, service.id, 'enable');
		const path = new RegExp(`/controller-services/${service.id}$`);
		nifi.fail({ method: 'GET', path, times: 1 }, { method: 'GET', path, status: 503, body: 'busy' });
		expect(await change.run()).toContain('NiFi accepted the change, but its new state could not be read (busy).');
	});
});

describe('a funnel', () => {
	it('has no state', () => {
		expect(() => planState(clientFor({ url: 'http://unused' } as FakeNiFi), { kind: 'FUNNEL', id: 'f', name: 'funnel', groupId: 'g', groupPath: '' }, 'stop')).toThrow('A funnel has no state');
	});
});
