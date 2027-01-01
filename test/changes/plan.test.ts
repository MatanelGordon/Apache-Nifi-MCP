import { describe, expect, it } from 'vitest';
import { planSteps } from '../../src/changes/plan.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { carryOut, preview, steps as parsed } from '../support/changes.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import type { FakeNiFi } from '../../nifi-analyzer/test/support/fake-nifi.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';

const resources = useResources();

async function sample() {
	const nifi = await resources.nifi();

	return { nifi, client: clientFor(nifi), ids: addSampleFlow(nifi) };
}

const groupCalled = (nifi: FakeNiFi, name: string) => [...nifi.flow.groups.values()].find(group => group.name === name);
const portCalled = (nifi: FakeNiFi, name: string) => [...nifi.flow.ports.values()].find(port => port.name === name);

describe('creating a process group', () => {
	it('places it on the named canvas, next to the others', async () => {
		const { nifi, client, ids } = await sample();
		const step = { do: 'create_group', name: 'Archive', parent: 'Deliver' };

		expect(await preview(client, step)).toEqual({ summaries: ['Create process group “Archive” in process group “Deliver” in NiFi Flow'], warnings: [] });
		expect(nifi.changes).toEqual([]);

		const { state, steps } = await carryOut(client, step);
		const created = groupCalled(nifi, 'Archive');

		expect(state).toBe('done');
		expect(created?.groupId).toBe(ids.deliverId);
		expect(steps[0]?.result).toBe(`Created process group “Archive” in NiFi Flow / Deliver, id ${created?.id}`);
	});

	it.each([
		{ do: 'create_group', name: 'Archive' },
		{ do: 'create_port', name: 'sent', direction: 'output' },
		{ do: 'import_flow', flow: 'audit-trail' },
	])('binds $do to the parent even if an earlier addition raised its revision', async step => {
		const { nifi, client, ids } = await sample();
		const check = async () => (await planSteps(client, parsed({ ...step, parent: ids.deliverId, group: ids.deliverId })))[0]!.basis;
		const before = await check();

		await carryOut(client, { do: 'create_group', name: 'Sibling', parent: ids.deliverId });
		// The fake only bumps a group revision on a rename.
		nifi.flow.renameGroup(ids.deliverId, 'Deliver');
		expect(await check()).toBe(before);
		nifi.flow.renameGroup(ids.deliverId, 'Moved');
		expect(await check()).not.toBe(before);
	});

	it('goes to the top level unless told otherwise, and warns about a taken name', async () => {
		const { nifi, client } = await sample();

		expect(await preview(client, { do: 'create_group', name: 'deliver' })).toEqual({
			summaries: ['Create process group “deliver” in process group “NiFi Flow”'], warnings: ['There already is a group called “deliver” there.'],
		});
		await carryOut(client, { do: 'create_group', name: 'deliver' });
		expect(groupCalled(nifi, 'deliver')?.groupId).toBe(nifi.flow.rootId);
	});
});

describe('creating a port', () => {
	it.each([['input', 'INPUT_PORT'], ['output', 'OUTPUT_PORT']])('makes an %s port', async (direction, kind) => {
		const { nifi, client, ids } = await sample();
		const { steps } = await carryOut(client, { do: 'create_port', direction, name: 'returns', group: 'Ingest' });

		expect(steps[0]?.summary).toBe(`Create ${direction} port “returns” in process group “Ingest” in NiFi Flow`);
		expect(portCalled(nifi, 'returns')).toMatchObject({ kind, groupId: ids.ingestId });
	});

	it('is refused when that port is there already, but an input may be called like an output', async () => {
		const { client } = await sample();
		const error = await failureOf(preview(client, { do: 'create_port', direction: 'output', name: 'Orders', group: 'Ingest' }));

		expect(error.message).toBe('There already is an output port called “Orders” in process group “Ingest” in NiFi Flow.');
		expect((await preview(client, { do: 'create_port', direction: 'input', name: 'orders', group: 'Ingest' })).summaries).toHaveLength(1);
	});
});

describe('a plan of several steps', () => {
	const PLAN = [
		{ do: 'create_group', as: 'archive', name: 'Archive' },
		{ do: 'create_port', as: 'door', direction: 'input', name: 'events', group: '$archive' },
		{ do: 'create_group', as: 'inner', name: 'Cold storage', parent: '$archive' },
		{ do: 'connect', from: 'Ingest', to: '$archive', from_port: 'orders', to_port: 'events' },
	] as const;

	it('lets later steps use what earlier ones create', async () => {
		const { nifi, client, ids } = await sample();

		expect((await preview(client, ...PLAN)).summaries).toEqual([
			'Create process group “Archive” in process group “NiFi Flow”',
			'Create input port “events” in the new “Archive”',
			'Create process group “Cold storage” in the new “Archive”',
			'Connect group “Ingest” (output port “orders”) to the new “Archive” (input port “events”) in NiFi Flow',
		]);

		const { state, steps } = await carryOut(client, ...PLAN);

		expect(steps.map(step => step.state)).toEqual(['done', 'done', 'done', 'done']);
		expect(state).toBe('done');
		const archive = groupCalled(nifi, 'Archive');

		expect(groupCalled(nifi, 'Cold storage')?.groupId).toBe(archive?.id);
		expect([...nifi.flow.connections.values()].at(-1)).toMatchObject({ sourceId: ids.ordersOutId, destinationId: portCalled(nifi, 'events')?.id, groupId: nifi.flow.rootId });
	});

	it('can change the state of what it created', async () => {
		const { nifi, client } = await sample();
		const { steps } = await carryOut(client, { do: 'import_flow', as: 'audit', flow: 'audit-trail' }, { do: 'set_state', component: '$audit', action: 'start' });

		expect(steps[1]).toMatchObject({ summary: 'Start everything in the new “audit-trail”', warnings: ['What the flow contains is only known after the import.'], state: 'done' });
		const audit = groupCalled(nifi, 'audit-trail');

		expect([...nifi.flow.processors.values()].filter(p => p.groupId === audit?.id).map(p => p.state)).toEqual(['RUNNING', 'RUNNING']);
	});

	it('knows imported content through a label, also when the import is nested', async () => {
		const { client } = await sample();
		const { summaries, warnings } = await preview(client,
			{ do: 'create_group', as: 'archive', name: 'Archive' },
			{ do: 'create_group', as: 'inner', name: 'Inner', parent: '$archive' },
			{ do: 'import_flow', flow: 'audit-trail', parent: '$inner' },
			{ do: 'set_state', component: '$archive', action: 'start' }
		);

		expect(summaries.at(-1)).toBe('Start everything in the new “Archive”');
		expect(warnings).toEqual(['What the flow contains is only known after the import.']);
	});

	it('tells everything that will be connected and created, also when one end is new', async () => {
		const { client } = await sample();
		const archive = { do: 'create_group', as: 'archive', name: 'Archive' };
		const connect = async (step: object, ...before: readonly object[]) => (await preview(client, archive, ...before, { do: 'connect', to: '$archive', ...step })).summaries.at(-1);

		expect(await connect({ from: 'Ingest', to_port: 'events', create_missing_ports: true }))
			.toBe('Connect group “Ingest” (output port “orders”) to the new “Archive” (new input port “events”) in NiFi Flow');
		expect(await connect({ from: 'Deliver', from_port: 'late', to_port: 'events', create_missing_ports: true }))
			.toContain('Connect group “Deliver” (new output port “late”) to the new “Archive” (new input port “events”)');
		expect(await connect(
			{ from: 'Deliver', to_port: 'events', create_missing_ports: true },
			{ do: 'create_port', direction: 'output', name: 'late', group: 'Deliver' }
		)).toBe('Connect group “Deliver” (output port “late”) to the new “Archive” (new input port “events”) in NiFi Flow');
		expect((await failureOf(connect({ from: 'Deliver' }))).message).toMatch(/has no (output|input) port/);
		// The relationship nobody named is chosen now, so that the summary can name it.
		const { summaries } = await preview(client, { do: 'create_port', as: 'out', direction: 'output', name: 'late', group: 'Deliver' }, { do: 'connect', from: 'Audit log', to: '$out' });

		expect(summaries[1]).toBe('Connect “Audit log” to the new “late” for “success” in NiFi Flow / Deliver');
	});

	it('explains labels to a caller who uses the name of something that is not there yet', async () => {
		const { client } = await sample();
		const port = { do: 'create_port', direction: 'output', name: 'invoices', group: 'Billing' };
		const connect = { do: 'connect', from: 'Billing / invoices', to: 'Deliver' };
		const messageOf = async (...steps: readonly object[]) => (await failureOf(preview(client, ...steps))).message;

		expect(await messageOf(port, connect)).toMatch(/^Step 2: There is no /);
		expect(await messageOf(port, connect)).toContain('Step 1 creates it: give that step "as": "new1" and write "$new1" here.');
		expect(await messageOf({ ...port, as: 'out' }, connect)).toContain('Step 1 creates it: write "$out" here.');
		expect(await messageOf(port, { ...connect, from: 'Billing / other' })).not.toContain('creates it');
	});

	it('only considers ports earlier steps create in the exact group and direction', async () => {
		const { client } = await sample();
		const planned = await preview(client,
			{ do: 'create_port', direction: 'input', name: 'zzz', group: 'Billing' },
			{ do: 'create_port', direction: 'input', name: 'also wrong', group: 'Ingest' },
			{ do: 'connect', from: 'Ingest', to: 'Deliver' }
		);

		expect(planned.summaries.at(-1)).toBe('Connect group “Ingest” (output port “orders”) to group “Deliver” (input port “in”) in NiFi Flow');
		expect(planned.warnings).toEqual(['There already is a connection between them (orders).']);
	});

	it('also considers ports that an earlier connection will create', async () => {
		const { client } = await sample();
		const planned = await preview(client,
			{ do: 'connect', from: 'Billing', to: 'Ingest', from_port: 'invoices', to_port: 'invoices', create_missing_ports: true },
			{ do: 'connect', from: 'Billing', to: 'Deliver' }
		);

		expect(planned.summaries[1]).toBe('Connect group “Billing” (output port “invoices”) to group “Deliver” (input port “in”) in NiFi Flow');
	});

	it('checks the canvas even when the connection would create a port', async () => {
		const { client } = await sample();

		await expect(preview(client, {
			do: 'connect', from: 'Audit log', to: 'Billing', to_port: 'new', create_missing_ports: true,
		})).rejects.toThrow('different process groups');
	});

	it('binds the existing port even when the other port is new', async () => {
		const { client, nifi, ids } = await sample();
		const check = () => planSteps(client, parsed({ do: 'connect', from: 'Ingest', to: 'Billing', to_port: 'new', create_missing_ports: true }));
		const [before] = await check();
		const port = portCalled(nifi, 'orders')!;

		nifi.flow.ports.delete(port.id);
		nifi.flow.addPort({ kind: 'OUTPUT_PORT', groupId: ids.ingestId, name: 'orders' });
		const [after] = await check();

		expect(after?.summary).toEqual(before?.summary);
		expect(after?.basis).not.toEqual(before?.basis);
	});

	it('does not redirect a confirmed connection to a port that appeared after the check', async () => {
		const { client, nifi, ids } = await sample();
		const [step] = await planSteps(client, parsed({ do: 'connect', from: 'Ingest', to: 'Billing', to_port: 'new', create_missing_ports: true }));

		nifi.flow.addPort({ kind: 'INPUT_PORT', groupId: ids.billingId, name: 'new' });
		await expect(step!.run(new Map(), true)).rejects.toThrow('appeared after the check');
		expect(nifi.changes).toEqual([]);
	});

	it('shows a duplicate group id when a connection will create its port', async () => {
		const { nifi, client } = await sample();
		const group = nifi.flow.addGroup({ name: 'Twin' });

		nifi.flow.addGroup({ name: 'Twin' });
		const { summaries } = await preview(client, {
			do: 'connect', from: group.id, to: 'Deliver', from_port: 'fresh', to_port: 'in', create_missing_ports: true,
		});

		expect(summaries[0]).toContain(`group “Twin” (id ${group.id}) (new output port “fresh”)`);
	});

	it('warns when an imported group is the only case whose port cannot be checked yet', async () => {
		const { client } = await sample();
		const imported = await preview(client,
			{ do: 'import_flow', as: 'audit', flow: 'audit-trail' },
			{ do: 'connect', from: 'Ingest', to: '$audit' }
		);

		expect(imported.summaries.at(-1)).toBe('Connect group “Ingest” (output port “orders”) to the new “audit-trail” in NiFi Flow');
		expect(imported.warnings).toEqual(['The port is only known after the import.']);
		const nested = preview(client,
			{ do: 'create_group', as: 'outer', name: 'Outer' },
			{ do: 'import_flow', flow: 'audit-trail', parent: '$outer' },
			{ do: 'connect', from: 'Ingest', to: '$outer' }
		);

		expect((await failureOf(nested)).message).toContain('Group “Outer” has no input port');
	});

	it('that starts a group says that new components are part of it', async () => {
		const { nifi, client, ids } = await sample();

		nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Waiting' });
		const start = { do: 'set_state', component: 'Deliver', action: 'start' };

		expect(await preview(client, start)).toEqual({ summaries: ['Start everything in process group “Deliver” in NiFi Flow: 1 component — “Waiting”'], warnings: [] });
		const warning = ['This depends on the steps before it.'];

		expect((await preview(client, { do: 'import_flow', flow: 'audit-trail', parent: 'Deliver' }, start)).warnings).toEqual(warning);
		const archive = { do: 'create_group', as: 'archive', name: 'Archive' };
		const toArchive = { do: 'import_flow', flow: 'audit-trail', parent: '$archive' };

		expect((await preview(client, { ...archive, parent: 'Deliver' }, toArchive, start)).warnings).toEqual(warning);
		// What ends up elsewhere, and a group without anything in it, do not matter here.
		expect((await preview(client, archive, toArchive, start)).warnings).toEqual([]);
		expect((await preview(client, { ...archive, parent: 'Deliver' }, start)).warnings).toEqual([]);
	});

	it('does not quote live group counts after an earlier step can change them', async () => {
		const { nifi, client, ids } = await sample();

		nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Idle' });
		const stopDisable = await carryOut(client,
			{ do: 'set_state', component: 'Deliver', action: 'stop' },
			{ do: 'set_state', component: 'Deliver', action: 'disable' }
		);

		expect(stopDisable.steps[1]).toMatchObject({
			summary: 'Disable everything in process group “Deliver” in NiFi Flow',
			warnings: ['This depends on the steps before it.'], state: 'done',
		});
		expect([...nifi.flow.processors.values(), ...nifi.flow.ports.values()].filter(item => item.groupId === ids.deliverId).map(item => item.state)).toEqual(['DISABLED', 'DISABLED', 'DISABLED', 'DISABLED']);
	});

	it('recomputes what a later group action affects after enabling a component', async () => {
		const { nifi, client, ids } = await sample();

		nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Idle' });

		for (let index = 0; index < 5; index++) nifi.flow.addProcessor({ groupId: ids.deliverId, name: `Off ${index}`, state: 'DISABLED' });

		const change = await carryOut(client,
			{ do: 'set_state', component: 'Deliver', action: 'enable' },
			{ do: 'set_state', component: 'Deliver', action: 'start' }
		);

		expect(change.steps[1]).toMatchObject({
			summary: 'Start everything in process group “Deliver” in NiFi Flow',
			warnings: ['This depends on the steps before it.'], state: 'done',
		});
		expect([...nifi.flow.processors.values(), ...nifi.flow.ports.values()].filter(item => item.groupId === ids.deliverId && item.state === 'RUNNING')).toHaveLength(9);
	});

	it('keeps exact counts for unrelated groups and says when disable will stop first', async () => {
		const { nifi, client, ids } = await sample();
		const idle = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Idle' });
		const unrelated = await preview(client,
			{ do: 'set_state', component: 'Ingest', action: 'stop' },
			{ do: 'set_state', component: 'Deliver', action: 'start' }
		);

		expect(unrelated.summaries[1]).toContain(': 1 component');
		expect(unrelated.warnings).toEqual([]);
		const change = await carryOut(client,
			{ do: 'set_state', component: idle.id, action: 'start' },
			{ do: 'set_state', component: idle.id, action: 'disable' }
		);

		expect(change.steps[1]?.summary).toContain('Stop if running, then disable processor “Idle”');
		expect(nifi.flow.processors.get(idle.id)?.state).toBe('DISABLED');
	});

	it('only stops the component that may still be running before disabling it', async () => {
		const { nifi, client, ids } = await sample();
		const idle = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Idle' });
		const sequence = await carryOut(client,
			{ do: 'set_state', component: idle.id, action: 'start' },
			{ do: 'set_state', component: idle.id, action: 'stop' },
			{ do: 'set_state', component: idle.id, action: 'disable' }
		);

		expect(sequence.steps.map(step => step.state)).toEqual(['done', 'done', 'done']);
		expect(sequence.steps[2]?.summary).toContain('Stop if running, then disable processor “Idle”');

		const first = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'First' });
		const second = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Second' });
		const siblings = await carryOut(client,
			{ do: 'set_state', component: first.id, action: 'start' },
			{ do: 'set_state', component: second.id, action: 'disable' }
		);

		expect(siblings.steps[1]).toMatchObject({ summary: expect.stringContaining('Disable processor “Second”'), warnings: [], state: 'done' });

		const user = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Service user' });
		const service = nifi.flow.addService({ name: 'Temporary service', state: 'ENABLED', usedBy: [{ id: user.id, name: user.name, state: 'STOPPED' }] });
		const serviceChange = await carryOut(client,
			{ do: 'set_state', component: user.id, action: 'start' },
			{ do: 'set_state', component: service.id, action: 'disable' }
		);

		expect(serviceChange.steps[1]).toMatchObject({ summary: expect.stringContaining('Disable controller service “Temporary service”'), state: 'done' });
		expect(serviceChange.steps[1]?.summary).not.toContain('Stop');
	});

	it('marks ancestor, service and connection effects as dependencies of later group state', async () => {
		const { nifi, client, ids } = await sample();
		const inner = nifi.flow.addGroup({ name: 'Inner', groupId: ids.deliverId });

		nifi.flow.addProcessor({ name: 'Nested waiting', groupId: inner.id });
		const nested = await preview(client,
			{ do: 'set_state', component: 'Deliver', action: 'start' },
			{ do: 'set_state', component: inner.id, action: 'stop' }
		);

		expect(nested.summaries[1]).toBe('Stop everything in process group “Inner” in NiFi Flow / Deliver');
		expect(nested.warnings).toEqual(['This depends on the steps before it.']);

		const waiting = nifi.flow.addProcessor({ name: 'Waiting on cache', groupId: ids.ingestId });

		nifi.flow.addService({ name: 'Cache', state: 'DISABLED', usedBy: [{ id: waiting.id, name: waiting.name, state: 'STOPPED' }] });
		const service = await preview(client,
			{ do: 'set_state', component: 'Cache', action: 'enable' },
			{ do: 'set_state', component: 'Ingest', action: 'start' }
		);

		expect(service.summaries[1]).not.toContain('component');
		expect(service.warnings).toEqual(['This depends on the steps before it.']);

		const idle = nifi.flow.addProcessor({ name: 'Idle after connect', groupId: ids.deliverId });
		const connection = await preview(client,
			{ do: 'connect', from: 'Audit log', to: idle.id },
			{ do: 'set_state', component: 'Deliver', action: 'start' }
		);

		expect(connection.summaries[1]).not.toContain('component');
		expect(connection.warnings).toEqual(['This depends on the steps before it.']);
	});

	it('is refused as a whole when one step cannot work, naming that step', async () => {
		const { nifi, client } = await sample();
		const good = { do: 'create_group', as: 'a', name: 'A' };
		const reason = async (...steps: readonly object[]) => (await failureOf(preview(client, ...steps))).message;

		expect(await reason(good, { do: 'set_state', component: 'Nowhere', action: 'stop' })).toMatch(/^Step 2: There is no .*“Nowhere”/);
		expect(await reason(good, { do: 'create_group', name: 'B', parent: '$b' })).toBe('Step 2: No earlier step creates “$b”.');
		expect(await reason({ do: 'create_group', name: 'B', parent: '$a' }, good)).toBe('Step 1: No earlier step creates “$a”.');
		expect(await reason(good, { ...good, name: 'C' })).toBe('Step 2: the label “a” is used twice.');
		expect(await reason({ do: 'set_state', component: 'Nowhere', action: 'stop' })).toMatch(/^There is no/);
		expect(nifi.changes).toEqual([]);
	});

	it('that fails half-way says what was done, what failed and what was not tried', async () => {
		const { nifi, client } = await sample();

		nifi.fail({ method: 'POST', path: /input-ports$/, status: 403, body: 'Unable to create Input Port. Contact the system administrator.' });
		const change = await carryOut(client, ...PLAN);

		expect(change.steps.map(step => step.state)).toEqual(['done', 'failed', 'skipped', 'skipped']);
		expect(change).toMatchObject({ state: 'failed', error: expect.stringContaining('Unable to create Input Port') });
		expect(change.steps[0]?.result).toContain(groupCalled(nifi, 'Archive')?.id);
		expect(change.steps[1]?.result).toBe(change.error);
		expect(nifi.changes).toHaveLength(2);
	});

	it.each([
		['the connection was cut', { reset: true }, true], ['a proxy gave up', { status: 504, body: 'Gateway timeout' }, true],
		['NiFi refused', { status: 409, body: 'Not now.' }, false],
	])('says when it may have worked although %s', async (_, fault, expected) => {
		const { nifi, client } = await sample();

		nifi.fail({ method: 'POST', path: /process-groups$/, ...fault });
		expect((await carryOut(client, { do: 'create_group', name: 'A' })).error?.includes('may have made this change all the same')).toBe(expected);
	});

	it('does not repeat a change whose answer got lost', async () => {
		const { nifi, client } = await sample();

		nifi.fail({ method: 'POST', path: /process-groups$/, times: 1, status: 503, body: 'busy' });
		expect((await carryOut(client, ...PLAN)).state).toBe('failed');
		expect(nifi.count('POST', /process-groups$/)).toBe(1);
	});

	it('sticks to the components that were planned, also when another gets the same name meanwhile', async () => {
		const { nifi, client, ids } = await sample();
		const [step] = await planSteps(client, [{ do: 'set_state', component: 'Slow enrich', action: 'stop' }]);
		const { id } = nifi.flow.addProcessor({ name: 'Slow enrich', state: 'RUNNING' });

		await step?.run(new Map());
		expect([ids.slowId, id].map(processorId => nifi.flow.processors.get(processorId)?.state)).toEqual(['STOPPED', 'RUNNING']);
	});

	it('never connects to another port than the one in the summary', async () => {
		const { nifi, client, ids } = await sample();
		const [step] = await planSteps(client, parsed({ do: 'connect', from: 'Ingest', to: 'Deliver' }));

		expect(step?.summary).toContain('(input port “in”)');
		nifi.flow.ports.delete(ids.ordersInId);
		const other = nifi.flow.addPort({ groupId: ids.deliverId, name: 'delete these', kind: 'INPUT_PORT' });

		await step?.run(new Map()).catch(() => {});
		expect([...nifi.flow.connections.values()].map(connection => connection.destinationId)).not.toContain(other.id);
	});

	it.each([
		['stop a processor and start it again', [['Slow enrich', 'stop'], ['Slow enrich', 'start']]],
		['enable a processor and start it', [['Off', 'enable'], ['Off', 'start']]],
		['stop a group and disable a service it uses', [['Ingest', 'stop'], ['Orders database', 'disable']]],
	])('can %s', async (_, actions) => {
		const { nifi, client } = await sample();

		nifi.flow.addProcessor({ name: 'Off', state: 'DISABLED' });
		expect((await preview(client, ...actions.map(([component, action]) => ({ do: 'set_state', component, action })))).summaries).toHaveLength(2);
	});
});
