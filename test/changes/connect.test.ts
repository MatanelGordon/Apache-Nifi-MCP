import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { carryOut, preview } from '../support/changes.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';

const resources = useResources();

async function sample() {
	const nifi = await resources.nifi();
	const ids = addSampleFlow(nifi);
	const client = clientFor(nifi);

	return {
		nifi, ids, client,
		connect: async (step: object) => ({ change: await carryOut(client, { do: 'connect', ...step }), connection: [...nifi.flow.connections.values()].at(-1) }),
		look: (step: object) => preview(client, { do: 'connect', ...step }),
		refusal: async (step: object) => (await failureOf(preview(client, { do: 'connect', ...step }))).message,
	};
}

describe('connecting two processors', () => {
	it('uses the relationships asked for, in any letters', async () => {
		const { connect, ids } = await sample();
		const { change, connection } = await connect({ from: 'Slow enrich', to: 'Audit log', relationships: ['failure'] });

		expect(change.steps[0]).toMatchObject({ summary: 'Connect “Slow enrich” to “Audit log” for “Failure” in NiFi Flow / Deliver', state: 'done' });
		expect(connection).toMatchObject({ groupId: ids.deliverId, sourceId: ids.slowId, destinationId: ids.auditId, relationships: ['Failure'] });
		expect(change.steps[0]?.result).toBe(`Connected “Slow enrich” to “Audit log” (Failure), id ${connection?.id}`);
	});

	it('picks “success” on its own, or the only one there is, and otherwise asks', async () => {
		const { nifi, ids, look, refusal } = await sample();

		nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Odd', relationships: [{ name: 'only' }] });
		expect((await look({ from: 'Odd', to: 'Audit log' })).summaries).toEqual(['Connect “Odd” to “Audit log” for “only” in NiFi Flow / Deliver']);
		expect((await look({ from: 'Audit log', to: 'Odd' })).summaries[0]).toContain('for “success”');
		expect(await refusal({ from: 'Slow enrich', to: 'Odd' })).toBe('Say which relationships of “Slow enrich” to connect. It has: “Response”, “Failure” (auto-terminated).');
		expect(await refusal({ from: 'Slow enrich', to: 'Odd', relationships: ['nope'] })).toContain('has no relationship “nope”. It has: “Response”');
	});

	it('is refused for one without any relationship', async () => {
		const { nifi, ids, refusal } = await sample();

		nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Sink', relationships: [] });
		expect(await refusal({ from: 'Sink', to: 'Audit log' })).toBe('“Sink” has no relationships to connect.');
	});

	it('warns when they are connected already', async () => {
		const { look } = await sample();

		expect((await look({ from: 'Generate orders', to: 'Tag order' })).warnings).toEqual([expect.stringContaining('There already is a connection between them')]);
	});

	it('does not let an existing connection name imitate or dominate its warning', async () => {
		const { nifi, ids, look } = await sample();
		const connection = nifi.flow.connections.get(ids.betweenId);

		if (!connection) throw new Error('The sample connection is missing.');

		nifi.flow.connections.set(connection.id, { ...connection, name: `approved” version 9 “${'x'.repeat(220)}` });
		const [warning = ''] = (await look({ from: 'Ingest', to: 'Deliver' })).warnings;

		expect(warning).toContain("approved' version 9 '");
		expect(warning).not.toMatch(/[“”]/u);
		expect(warning).toContain('…).');
	});

	it('shows ids for otherwise identical endpoints selected by id', async () => {
		const { nifi, ids, look } = await sample();
		const twin = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Slow enrich', relationships: [{ name: 'Response' }] });

		expect((await look({ from: twin.id, to: 'Audit log', relationships: ['Response'] })).summaries[0]).toContain(`“Slow enrich” (id ${twin.id})`);
	});

	it('in different groups is refused, with the way that works', async () => {
		const { refusal } = await sample();

		expect(await refusal({ from: 'Tag order', to: 'Slow enrich' })).toMatch(/different process groups.*Connect them through ports/);
	});
});

describe('connecting process groups', () => {
	it('uses their only fitting ports', async () => {
		const { nifi, ids, connect } = await sample();
		const { change, connection } = await connect({ from: 'Ingest', to: 'Deliver' });

		expect(change.steps[0]).toMatchObject({ summary: 'Connect group “Ingest” (output port “orders”) to group “Deliver” (input port “in”) in NiFi Flow', warnings: ['There already is a connection between them (orders).'], state: 'done' });
		expect(connection).toMatchObject({ groupId: nifi.flow.rootId, sourceId: ids.ordersOutId, destinationId: ids.ordersInId });
	});

	it('asks which port is meant when there are several', async () => {
		const { nifi, ids, look, refusal } = await sample();

		nifi.flow.addPort({ groupId: ids.deliverId, name: 'urgent', kind: 'INPUT_PORT' });
		expect(await refusal({ from: 'Ingest', to: 'Deliver' })).toBe('Group “Deliver” has several input ports. Set to_port to one of: “in”, “urgent”.');
		expect((await look({ from: 'Ingest', to: 'Deliver', to_port: 'Urgent' })).summaries[0]).toContain('group “Deliver” (input port “urgent”)');
		expect(await refusal({ from: 'Ingest', to: 'Deliver', to_port: 'slow' })).toBe('Group “Deliver” has no input port called “slow”. It has: “in”, “urgent”.');
	});

	it('is refused when several ports have the name asked for', async () => {
		const { nifi, ids, refusal } = await sample();

		nifi.flow.addPort({ groupId: ids.deliverId, name: 'IN', kind: 'INPUT_PORT' });
		expect(await refusal({ from: 'Ingest', to: 'Deliver', to_port: 'in' })).toBe('Group “Deliver” has several input ports called “in”. Set to_port to exactly one port.');
	});

	it('says how to add a missing port, and adds both when told to', async () => {
		const { nifi, ids, connect, refusal } = await sample();

		expect(await refusal({ from: 'Billing', to: 'Ingest' })).toBe('Group “Billing” has no output port. Set from_port to a name and create_missing_ports to true to add one.');

		const { change, connection } = await connect({ from: 'Billing', to: 'Ingest', from_port: 'invoices', to_port: 'invoices', create_missing_ports: true });

		expect(change.steps[0]).toMatchObject({ summary: 'Connect group “Billing” (new output port “invoices”) to group “Ingest” (new input port “invoices”) in NiFi Flow', state: 'done' });
		const [source, destination] = [nifi.flow.ports.get(connection?.sourceId ?? ''), nifi.flow.ports.get(connection?.destinationId ?? '')];

		expect(source).toMatchObject({ groupId: ids.billingId, kind: 'OUTPUT_PORT', name: 'invoices' });
		expect(destination).toMatchObject({ groupId: ids.ingestId, kind: 'INPUT_PORT', name: 'invoices' });
	});

	it('says when nothing can flow through it yet', async () => {
		const { nifi, ids, connect } = await sample();
		const created = await connect({ from: 'Billing', to: 'Ingest', from_port: 'invoices', to_port: 'invoices', create_missing_ports: true });

		expect(created.change.steps[0]?.result).toContain('Nothing inside group “Billing” leads to its port “invoices” yet, so nothing comes out of it.');
		expect(created.change.steps[0]?.result).toContain('Inside group “Ingest” the port “invoices” leads nowhere yet, so FlowFiles will wait in front of it.');
		expect((await connect({ from: 'Ingest', to: 'Deliver', from_port: 'orders' })).change.steps[0]?.result).not.toContain('yet');
		// Not knowing is no reason to call a connection that is there a failure.
		const { connection, change } = await connect({ from: 'Ingest', to: 'Billing', from_port: 'orders', to_port: 'late', create_missing_ports: true });

		expect(change.state).toBe('done');
		expect(nifi.flow.connections.get(connection?.id ?? '')?.sourceId).toBe(ids.ordersOutId);
	});

	it('reports a created port that remains when NiFi refuses the connection', async () => {
		const { nifi, connect } = await sample();

		nifi.fail({ method: 'POST', path: /connections$/, status: 409, body: 'Not now.' });
		const { change } = await connect({ from: 'Ingest', to: 'Deliver', to_port: 'late', create_missing_ports: true });

		expect(change).toMatchObject({ state: 'failed', error: expect.stringMatching(/Not now\. The input port “late” in group “Deliver” was created and is still there\./) });
		expect([...nifi.flow.ports.values()].some(port => port.name === 'late')).toBe(true);
	});

	it('accepts the ports themselves, seen from the canvas around the groups', async () => {
		const { nifi, connect } = await sample();
		const { change, connection } = await connect({ from: 'Ingest / orders', to: 'Deliver / in' });

		expect(change.steps[0]).toMatchObject({ summary: 'Connect “orders” of group “Ingest” to “in” of group “Deliver” in NiFi Flow', state: 'done' });
		expect(connection?.groupId).toBe(nifi.flow.rootId);
	});

	it('links a group to a processor beside it', async () => {
		const { nifi, connect } = await sample();
		const { id } = nifi.flow.addProcessor({ name: 'Watch' });

		expect((await connect({ from: 'Ingest', to: 'Watch' })).connection).toMatchObject({ destinationId: id, groupId: nifi.flow.rootId });
	});

	it('is refused for the top level, which has no outside', async () => {
		const { refusal } = await sample();

		expect(await refusal({ from: 'root', to: 'Ingest', from_port: 'x', create_missing_ports: true })).toBe('The top level of NiFi has no outside to connect to.');
	});
});

describe('connecting other components', () => {
	it('works from the inside of a port and through a funnel', async () => {
		const { nifi, ids, connect } = await sample();
		const funnel = nifi.flow.addFunnel({ groupId: ids.deliverId });

		expect((await connect({ from: 'Deliver / in', to: funnel.id })).connection).toMatchObject({ sourceId: ids.ordersInId, destinationId: funnel.id, groupId: ids.deliverId });
		const through = await connect({ from: funnel.id, to: 'Audit log' });

		expect(through.connection).toMatchObject({ sourceId: funnel.id, destinationId: ids.auditId });
		expect(through.change.steps[0]?.summary).toContain(`funnel (id ${funnel.id})`);
	});

	it('is not offered for controller services', async () => {
		const { refusal } = await sample();

		expect(await refusal({ from: 'Orders database', to: 'Audit log' })).toContain('But there is controller service “Orders database”');
	});
});
