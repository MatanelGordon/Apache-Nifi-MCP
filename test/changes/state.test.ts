import { describe, expect, it } from 'vitest';
import { findComponent } from '../../src/changes/resolve.js';
import { planState, type Action } from '../../src/changes/state.js';
import type { Timing } from '../../src/changes/state-confirm.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf, LOGIN } from '../../nifi-analyzer/test/support/client.js';
import type { FakeNiFi } from '../../nifi-analyzer/test/support/fake-nifi.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startStateNiFi, type StateQuirks } from '../support/fake-state.js';
import { startFakeVllm, toolResults } from '../support/fake-vllm.js';
import { connectDirectly } from '../support/mcp.js';
import { runTool, toolContextFor, toolNamed } from '../support/tool-context.js';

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

	it('does not use a newer revision to confirm a stop after another edit', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Slow enrich', 'stop');

		nifi.flow.updateProcessor(ids.slowId, { name: 'Renamed' });
		await expect(change.run(true)).rejects.toThrow();
		expect(nifi.flow.processors.get(ids.slowId)?.state).toBe('RUNNING');
	});

	it('does not add an unplanned stop when confirming disable', async () => {
		const { nifi } = await sample();
		const { id } = nifi.flow.addProcessor({ name: 'Waiting' });
		const change = await plan(nifi, id, 'disable');

		nifi.flow.updateProcessor(id, { state: 'RUNNING' });
		await expect(change.run(true)).rejects.toThrow();
		expect(nifi.flow.processors.get(id)?.state).toBe('RUNNING');
	});

	it('confirms both parts of a planned stop and disable', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Slow enrich', 'disable');

		await change.run(true);
		expect(nifi.flow.processors.get(ids.slowId)).toMatchObject({ state: 'DISABLED', revision: 2 });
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

describe('a component that somebody else changed between plan and run', () => {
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
	it('shows the same summary when NiFi lists the members in a different order', async () => {
		const { nifi, ids } = await sample();
		const change = await plan(nifi, 'Deliver', 'stop');
		const slow = nifi.flow.processors.get(ids.slowId)!;

		nifi.flow.processors.delete(ids.slowId);
		nifi.flow.processors.set(ids.slowId, slow);
		expect((await plan(nifi, 'Deliver', 'stop')).summary).toBe(change.summary);
	});

	it('is stopped with everything in it, and says how many before and after', async () => {
		const { nifi } = await sample();
		const change = await plan(nifi, 'Deliver', 'stop');

		expect(change).toMatchObject({ summary: 'Stop everything in process group “Deliver” in NiFi Flow: 3 components — “Audit log”, “in”, “Slow enrich”', warnings: [] });
		expect(await change.run()).toBe('Stopped 3 components in process group “Deliver” in NiFi Flow');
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
		expect(await change.run()).toBe('Started 1 component in process group “Deliver” in NiFi Flow. Not started: “Not ready” is invalid (A value is missing.).');
		const sent = nifi.requests.find(request => request.method === 'PUT');

		expect(sent?.body).toMatchObject({ state: 'RUNNING', components: { [waiting.id]: { version: waiting.revision } } });
		expect(Object.keys((sent!.body as { components: object }).components)).toEqual([waiting.id]);
	});

	it('names what a start leaves out and why, and keeps a long list short', async () => {
		const { nifi } = await sample();
		const group = nifi.flow.addGroup({ name: 'Mixed' });

		nifi.flow.addProcessor({ groupId: group.id, name: 'Ready' });
		nifi.flow.addProcessor({ groupId: group.id, name: 'Off', state: 'DISABLED' });

		for (let index = 1; index <= 6; index++) nifi.flow.addProcessor({ groupId: group.id, name: `Broken ${index}`, validationErrors: ['Line one\nline two', 'B', 'C', 'D'] });

		const text = await (await plan(nifi, 'Mixed', 'start')).run();

		expect(text).toContain('Not started: “Off” is disabled, “Broken 1” is invalid (Line one line two; B; C; and 1 more), ');
		expect(text).toMatch(/“Broken 4” is invalid \([^)]*\), and 2 more\.$/);
		expect(text).not.toContain('\n');

		// With nothing to start at all, the reasons matter even more.
		for (const [id, processor] of nifi.flow.processors) if (processor.name === 'Ready') nifi.flow.updateProcessor(id, { state: 'DISABLED' });

		expect(await refusal(nifi, 'Mixed', 'start')).toMatch(/^There is nothing to start in process group “Mixed” [^]* Not started: “Ready” is disabled, “Off” is disabled, “Broken 1” is invalid/);
	});

	it('says nothing of the kind about a stop', async () => {
		const { nifi } = await sample();
		const group = nifi.flow.addGroup({ name: 'Mixed' });

		nifi.flow.addProcessor({ groupId: group.id, name: 'Ready', state: 'RUNNING' });
		nifi.flow.addProcessor({ groupId: group.id, name: 'Off', state: 'DISABLED' });
		// A stop leaves nothing out that matters.
		expect(await (await plan(nifi, 'Mixed', 'stop')).run()).toBe('Stopped 1 component in process group “Mixed” in NiFi Flow');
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
		expect(await change.run()).toBe('Stopped 3 components in process group “Deliver” in NiFi Flow');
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

// --- NiFi as it behaves at work: not every request is carried out at once ----------------------
/** The real timing waits up to 20 s per round. These tests wait less. */
const FAST: Timing = { intervalMs: 20, roundMs: 400, rounds: 3 };
const VERSIONS = ['1.28.0', '2.2.0'] as const;

async function atWork(quirks: StateQuirks, version: string = VERSIONS[0]) {
	const nifi = await startStateNiFi(resources, quirks, { version });
	const ids = addSampleFlow(nifi);
	const client = clientFor(nifi);
	const planFast = async (reference: string, action: Action) => planState(client, await findComponent(client, reference), action, FAST);

	return { nifi, ids, planFast };
}

const groupRequests = (nifi: FakeNiFi, id: string) => nifi.requests.filter(request => request.method === 'PUT' && request.path === `/flow/process-groups/${id}`);
const componentsOf = (body: unknown): Readonly<Record<string, { readonly version: number }>> => (body as { components: Record<string, { version: number }> }).components;

describe.each(VERSIONS)('on NiFi %s, a state change that NiFi does not carry out at once', version => {
	it('is asked again when a processor ignores the first stop', async () => {
		const { nifi, ids, planFast } = await atWork({ ignoresRequests: { 'Slow enrich': 1 } }, version);
		const change = await planFast('Slow enrich', 'stop');

		expect(await change.run()).toBe('Processor “Slow enrich” in NiFi Flow / Deliver is now stopped. It took 2 tries.');
		expect(nifi.count('PUT', /run-status$/)).toBe(2);
		expect(nifi.flow.processors.get(ids.slowId)?.state).toBe('STOPPED');
	});

	it('in a group asks again only for what ignores the first stop, with its latest revision', async () => {
		const { nifi, ids, planFast } = await atWork({ ignoresRequests: { 'Slow enrich': 1 } }, version);
		const change = await planFast('Deliver', 'stop');
		const before = nifi.flow.processors.get(ids.slowId)?.revision ?? -1;

		expect(await change.run()).toBe('Stopped 3 components in process group “Deliver” in NiFi Flow. It took 2 tries.');
		const sent = groupRequests(nifi, ids.deliverId).map(request => componentsOf(request.body));

		expect(sent.map(components => Object.keys(components).length)).toEqual([3, 1]);
		expect(sent[1]).toEqual({ [ids.slowId]: { version: before + 1 } });
		expect([ids.slowId, ids.auditId].map(id => nifi.flow.processors.get(id)?.state)).toEqual(['STOPPED', 'STOPPED']);
	});

	it('stops a confirmed plan if only part of a group started', async () => {
		const { nifi, planFast } = await atWork({ invalidOnStart: { 'Call API': ['Missing URL'] } }, version);
		const sales = nifi.flow.addGroup({ name: 'Sales' });

		for (const name of ['Read orders', 'Call API']) nifi.flow.addProcessor({ groupId: sales.id, name });

		const change = await planFast('Sales', 'start');

		await expect(change.run(true)).rejects.toThrow('Started 1 of 2 components');
	});

	it('in a group where one processor turns out invalid when it starts, says which and why', async () => {
		const { nifi, planFast } = await atWork({ invalidOnStart: { 'Call API': ["'HTTP URL' is required"] } }, version);
		const sales = nifi.flow.addGroup({ name: 'Sales' });
		const [read, call, write] = ['Read orders', 'Call API', 'Write orders'].map(name => nifi.flow.addProcessor({ groupId: sales.id, name }));
		const change = await planFast('Sales', 'start');

		expect(change.summary).toContain(': 3 components — ');
		expect(await change.run()).toBe("Started 2 of 3 components in process group “Sales” in NiFi Flow. “Call API” did not start: 'HTTP URL' is required.");
		// Asking again would not help: NiFi already waits for it to become valid, and refuses a second start meanwhile.
		expect(groupRequests(nifi, sales.id)).toHaveLength(1);
		expect([read, call, write].map(item => nifi.flow.processors.get(item?.id ?? '')?.state)).toEqual(['RUNNING', 'STOPPED', 'RUNNING']);
	});

	it('that never gets there is asked three times, then explained', async () => {
		const { nifi, planFast } = await atWork({ ignoresRequests: { 'Slow enrich': Infinity } }, version);

		expect(await failureOf((await planFast('Slow enrich', 'stop')).run()))
			.toMatchObject({ name: 'ChangeError', message: 'Processor “Slow enrich” in NiFi Flow / Deliver did not stop after 3 tries: NiFi still reports it as running.' });
		expect(nifi.count('PUT', /run-status$/)).toBe(3);
	});
});

describe('a state change that never gets there', () => {
	it('in a group says how many did, and why the others did not', async () => {
		const { nifi, ids, planFast } = await atWork({ ignoresRequests: { 'Slow enrich': Infinity } });

		expect(await (await planFast('Deliver', 'stop')).run())
			.toBe('Stopped 2 of 3 components in process group “Deliver” in NiFi Flow after 3 tries. “Slow enrich” did not stop: NiFi still reports it as running.');
		expect(groupRequests(nifi, ids.deliverId)).toHaveLength(3);
	});

	it('fails when not a single component in the group got there', async () => {
		const { nifi, planFast } = await atWork({ invalidOnStart: { 'A': ['A value is missing.'], 'B': ['Another value is missing.'] } });
		const group = nifi.flow.addGroup({ name: 'Broken' });

		for (const name of ['A', 'B']) nifi.flow.addProcessor({ groupId: group.id, name });

		const message = 'Started 0 of 2 components in process group “Broken” in NiFi Flow. “A” did not start: A value is missing. “B” did not start: Another value is missing.';

		expect(await failureOf((await planFast('Broken', 'start')).run())).toMatchObject({ name: 'ChangeError', message });
	});

	it('is explained after three rounds for a service that stays enabling, without asking again', async () => {
		const { nifi, planFast } = await atWork({ staysEnabling: { Cache: 'Cannot reach db.example:5432. Will try again in 10 sec.' } });

		nifi.flow.addService({ name: 'Cache' });
		const change = await planFast('Cache', 'enable');
		const started = Date.now();
		const failure = await failureOf(change.run());

		expect(failure.message).toBe('Controller service “Cache” in NiFi Flow was not enabled: it is still enabling. Its last bulletin: “Cannot reach db.example:5432. Will try again in 10 sec.”.');
		expect(Date.now() - started).toBeGreaterThanOrEqual(FAST.rounds * FAST.roundMs);
		// NiFi is still at it, so asking again would change nothing.
		expect(nifi.count('PUT', /controller-services\/[^/]+\/run-status$/)).toBe(1);
	});

	it.each([
		[403, 'Unable to modify the processor.', 'this NiFi user may not operate it'],
		[409, 'The processor is locked.', 'NiFi refused to do it again: The processor is locked'],
	])('names why NiFi refused to be asked again (%s), and asks no more: the user may not operate it, or another reason', async (status, body, reason) => {
		const { nifi, planFast } = await atWork({ ignoresRequests: { 'Slow enrich': Infinity } });
		const change = await planFast('Slow enrich', 'stop');

		nifi.fail({ method: 'PUT', path: /run-status$/, times: 1 }, { method: 'PUT', path: /run-status$/, status, body });
		expect((await failureOf(change.run())).message).toBe(`Processor “Slow enrich” in NiFi Flow / Deliver did not stop after 2 tries: ${reason}.`);
		expect(nifi.count('PUT', /run-status$/)).toBe(2);
	});
});

describe('a processor that NiFi is still checking its settings when the start arrives', () => {
	it.each([
		['1.28.0', 'NiFi 1 refuses, and says why', false],
		['2.2.0', 'NiFi 2 starts it once the check is done', true],
	])('on %s: %s', async (version, _, starts) => {
		const { nifi, planFast } = await atWork({}, version);
		const { id } = nifi.flow.addProcessor({ name: 'Extra' });
		const change = await planFast('Extra', 'start');

		nifi.flow.updateProcessor(id, { validatingUntil: Date.now() + 300 });
		const outcome = change.run();

		if (starts) expect(await outcome).toBe('Processor “Extra” in NiFi Flow is now running');
		else expect(await failureOf(outcome)).toMatchObject({ kind: 'conflict', message: expect.stringContaining('its validation is still being performed') });
	});
});

describe('a processor that keeps a thread for a few seconds after a stop', () => {
	it('counts as stopped once the thread is done, with the real timing, and the change log says so', async () => {
		const nifi = await startStateNiFi(resources, { threadAfterStopMs: { 'Slow enrich': 2500 } });
		const ids = addSampleFlow(nifi);
		const context = await toolContextFor(resources, nifi);
		const started = Date.now();
		const text = await runTool(toolNamed('set_state'), { component: 'Slow enrich', action: 'stop' }, context);

		expect(Date.now() - started).toBeGreaterThanOrEqual(2500);
		expect(text).toBe('Done: Processor “Slow enrich” in NiFi Flow / Deliver is now stopped');
		expect(context.changes.lines()).toEqual(['Processor “Slow enrich” in NiFi Flow / Deliver is now stopped']);
		expect(nifi.flow.processors.get(ids.slowId)?.snapshot.activeThreadCount).toBe(0);
		expect(nifi.count('PUT', /run-status$/)).toBe(1);
	}, 15_000);

	it('is stopped through the model, which reads what NiFi really did', async () => {
		const nifi = await startStateNiFi(resources, { threadAfterStopMs: { 'Slow enrich': 1500 } }, { login: LOGIN });
		const ids = addSampleFlow(nifi);
		const vllm = await startFakeVllm(resources, { turns: [{ calls: [{ name: 'set_state', arguments: { component: 'Slow enrich', action: 'stop' } }] }, { text: 'It is stopped.' }] });
		const ai = await connectDirectly(resources, { VLLM_URL: vllm.url });
		const answer = await ai.ask({ nifi: `${nifi.url}/nifi`, user: LOGIN.username, password: LOGIN.password, request: 'Stop Slow enrich', allow_changes: true });

		expect(answer).toEqual({ isError: false, text: 'It is stopped.\n\nChanges made in NiFi:\n- Processor “Slow enrich” in NiFi Flow / Deliver is now stopped' });
		expect(toolResults(vllm.requests[1])).toEqual(['Done: Processor “Slow enrich” in NiFi Flow / Deliver is now stopped']);
		expect(nifi.flow.processors.get(ids.slowId)).toMatchObject({ state: 'STOPPED', snapshot: { activeThreadCount: 0 } });
	}, 15_000);
});
