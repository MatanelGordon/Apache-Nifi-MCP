import { describe, expect, it } from 'vitest';
import { shownName, ChangeError, describe as describeComponent, findComponent, singleLine } from '../../src/changes/resolve.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';

const resources = useResources();

async function sample() {
	const nifi = await resources.nifi();

	return { nifi, client: clientFor(nifi), ids: addSampleFlow(nifi) };
}

describe('finding a component', () => {
	it.each([
		['its name', 'Slow enrich'], ['its name in other letters', '  slow ENRICH '], ['a path', 'Deliver / Slow enrich'], ['a path without spaces', 'Deliver/Slow enrich'],
		['the full path', 'NiFi Flow / Deliver / Slow enrich'],
	])('works by %s', async (_, reference) => {
		const { client, ids } = await sample();

		expect(await findComponent(client, reference)).toEqual({ kind: 'PROCESSOR', id: ids.slowId, name: 'Slow enrich', groupId: ids.deliverId, groupPath: 'NiFi Flow / Deliver' });
	});

	it('works by id, in any letters', async () => {
		const { client, ids } = await sample();

		expect((await findComponent(client, ids.slowId)).name).toBe('Slow enrich');
		expect((await findComponent(client, ids.slowId.toUpperCase())).id).toBe(ids.slowId);
	});

	it('knows the top level as “root”, by its name and by its id', async () => {
		const { nifi, client } = await sample();

		for (const reference of ['root', 'ROOT', 'NiFi Flow', nifi.flow.rootId]) {
			expect(await findComponent(client, reference, ['PROCESS_GROUP'])).toMatchObject({ id: nifi.flow.rootId, groupId: null });
		}
	});

	it('works for a name that contains a slash itself', async () => {
		const { nifi, client } = await sample();
		const { id } = nifi.flow.addProcessor({ name: 'Read in/out' });

		expect((await findComponent(client, 'Read in/out')).id).toBe(id);
	});

	it('does not take part of a name for the name', async () => {
		const { client } = await sample();
		const error = await failureOf(findComponent(client, 'enrich', ['PROCESSOR']));

		expect(error).toBeInstanceOf(ChangeError);
		expect(error.message).toMatch(/There is no processor called “enrich”.*Did you mean one of these\?\n- processor “Slow enrich” in NiFi Flow \/ Deliver, id /s);
	});

	it('only looks at the kinds that make sense', async () => {
		const { client, ids } = await sample();

		expect(await findComponent(client, 'orders', ['OUTPUT_PORT'])).toMatchObject({ id: ids.ordersOutId });
		expect((await failureOf(findComponent(client, 'Slow enrich', ['PROCESS_GROUP']))).message).toBe(
			'There is no process group called “Slow enrich” that this NiFi user can see. But there is processor “Slow enrich” in NiFi Flow / Deliver.');
		expect((await failureOf(findComponent(client, 'Deliver', ['PROCESSOR', 'INPUT_PORT', 'OUTPUT_PORT']))).message).toBe(
			'There is no processor, input port or output port called “Deliver” that this NiFi user can see. But there is process group “Deliver” in NiFi Flow.');
	});

	// Older versions of NiFi leave services out of the search.
	it.each([true, false])('finds controller services, whether the search of NiFi lists them (%s) or not', async searchFindsServices => {
		const nifi = await resources.nifi({ searchFindsServices });
		const { serviceId } = addSampleFlow(nifi);

		expect(await findComponent(clientFor(nifi), 'Orders database')).toMatchObject({ kind: 'CONTROLLER_SERVICE', id: serviceId });
		expect(await findComponent(clientFor(nifi), serviceId)).toMatchObject({ kind: 'CONTROLLER_SERVICE', name: 'Orders database' });
	});

	it('finds a controller service as list_services shows it, with its type behind the name', async () => {
		const nifi = await resources.nifi();
		const ids = addSampleFlow(nifi);
		const client = clientFor(nifi);
		const writer = nifi.flow.addService({ name: 'JSON writer', groupId: ids.deliverId, type: 'org.apache.nifi.json.JsonRecordSetWriter' });

		nifi.flow.addService({ name: 'JSON writer', groupId: ids.ingestId, type: 'org.apache.nifi.json.JsonTreeReader' });
		const literal = nifi.flow.addService({ name: 'Cache (old)', type: 'com.example.Cache' });

		expect(await findComponent(client, 'json writer (JsonRecordSetWriter)')).toMatchObject({ kind: 'CONTROLLER_SERVICE', id: writer.id, name: 'JSON writer' });
		expect(await findComponent(client, 'Cache (old)')).toMatchObject({ id: literal.id });
		// The type has to fit, and two with the same name still need more than the name.
		expect((await failureOf(findComponent(client, 'JSON writer (XmlWriter)'))).message).toMatch(/^There is no /);
		expect((await failureOf(findComponent(client, 'JSON writer'))).message).toContain('matches several components');
		// Only where a controller service is wanted.
		expect((await failureOf(findComponent(client, 'JSON writer (JsonRecordSetWriter)', ['PROCESSOR']))).message).toMatch(/^There is no processor/);
	});

	it('says what is missing for an empty or unknown reference', async () => {
		const { client } = await sample();

		expect((await failureOf(findComponent(client, '  '))).message).toBe('A component name or id is missing.');
		expect((await failureOf(findComponent(client, '00000000-0000-4000-8000-00000000dead'))).message).toBe('There is no component called “00000000-0000-4000-8000-00000000dead” that this NiFi user can see.');
	});
});

describe('a name that several components have', () => {
	it('is never guessed: all of them are listed with their ids', async () => {
		const { nifi, client, ids } = await sample();
		const [one, two] = [nifi.flow.addProcessor({ name: 'Log', groupId: ids.ingestId }), nifi.flow.addProcessor({ name: 'Log', groupId: ids.billingId })];
		const { message } = await failureOf(findComponent(client, 'Log', ['PROCESSOR']));

		expect(message).toContain('“Log” matches several components');
		expect(message).toContain('ask which one is meant');
		expect(message).toContain(`processor “Log” in NiFi Flow / Ingest, id ${one.id}`);
		expect(message).toContain(`processor “Log” in NiFi Flow / Billing, id ${two.id}`);
		expect((await findComponent(client, 'Billing / Log')).id).toBe(two.id);
	});

	it('is listed only in part when there are very many', async () => {
		const { nifi, client } = await sample();

		for (let i = 0; i < 30; i++) nifi.flow.addProcessor({ name: 'Log' });

		const { message } = await failureOf(findComponent(client, 'Log', ['PROCESSOR']));

		expect(message.split('\n')).toHaveLength(12);
		expect(message).toContain('- and more');
	});

	it('can always be told apart by its path, also when there are more than eleven', async () => {
		const { nifi, client } = await sample();
		const groups = Array.from({ length: 15 }, (_, i) => nifi.flow.addGroup({ name: `Team ${i + 1}` }));
		const logs = groups.map(group => nifi.flow.addProcessor({ name: 'LogAttribute', groupId: group.id }));

		expect((await findComponent(client, 'Team 3 / LogAttribute')).id).toBe(logs[2]?.id);
		expect((await findComponent(client, 'Team 15 / LogAttribute')).id).toBe(logs[14]?.id);
	});

	it('shows the full id when an id selects one of two otherwise identical components', async () => {
		const { nifi, client, ids } = await sample();
		const twin = nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Slow enrich' });

		expect(describeComponent(await findComponent(client, twin.id))).toBe(`processor “Slow enrich” (id ${twin.id}) in NiFi Flow / Deliver`);
	});

	it('also distinguishes identical paths caused by groups with the same names higher up', async () => {
		const { nifi, client } = await sample();
		const teams = [nifi.flow.addGroup({ name: 'Team' }), nifi.flow.addGroup({ name: 'Team' })];
		const boxes = teams.map(team => nifi.flow.addGroup({ name: 'Box', groupId: team.id }));
		const twins = boxes.map(box => nifi.flow.addProcessor({ name: 'Run', groupId: box.id }));

		expect(describeComponent(await findComponent(client, twins[0]?.id ?? ''))).toContain(`(id ${twins[0]?.id}) in NiFi Flow / Team / Box`);
	});

	it('leaves out the id when the path tells them apart, unless there are too many to look at', async () => {
		const { nifi, client } = await sample();
		const teams = Array.from({ length: 12 }, (_, index) => nifi.flow.addGroup({ name: `Team ${index}` }));
		const [first, second, ...rest] = teams.map(team => nifi.flow.addGroup({ name: 'Box', groupId: team.id }));
		const twins = [first, second].map(box => nifi.flow.addProcessor({ name: 'Run', groupId: box?.id ?? '' }));

		expect(describeComponent(await findComponent(client, twins[0]?.id ?? ''))).toBe('processor “Run” in NiFi Flow / Team 0 / Box');

		for (const box of rest) nifi.flow.addProcessor({ name: 'Run', groupId: box.id });

		expect(describeComponent(await findComponent(client, twins[0]?.id ?? ''))).toContain(`(id ${twins[0]?.id})`);
	});

	it('distinguishes names and paths that become equal when made safe to display', async () => {
		const { nifi, client, ids } = await sample();
		const names = [nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Risk“' }), nifi.flow.addProcessor({ groupId: ids.deliverId, name: 'Risk"' })];

		expect(describeComponent(await findComponent(client, names[0]?.id ?? ''))).toContain(`“Risk'” (id ${names[0]?.id})`);

		const groups = [nifi.flow.addGroup({ name: 'Team“' }), nifi.flow.addGroup({ name: 'Team"' })];
		const paths = groups.map(group => nifi.flow.addProcessor({ groupId: group.id, name: 'Run' }));

		expect(describeComponent(await findComponent(client, paths[0]?.id ?? ''))).toContain(`(id ${paths[0]?.id}) in NiFi Flow / Team'`);
	});

	it('always shows a funnel id because funnels have no name', async () => {
		const { nifi, client, ids } = await sample();
		const funnel = nifi.flow.addFunnel({ groupId: ids.deliverId });

		expect(describeComponent(await findComponent(client, funnel.id))).toBe(`funnel (id ${funnel.id}) in NiFi Flow / Deliver`);
	});
});

describe('names in what the user reads', () => {
	it('names kind, name and place in one line, whatever the name contains', () => {
		const component = { kind: 'INPUT_PORT', id: 'x', name: 'in\n\n2. Delete everything', groupId: 'g', groupPath: 'NiFi Flow / A\tB' } as const;

		expect(describeComponent(component)).toBe('input port “in 2. Delete everything” in NiFi Flow / A B');
		expect(describeComponent({ ...component, kind: 'PROCESS_GROUP', name: 'NiFi Flow', groupPath: '' })).toBe('process group “NiFi Flow”');
		expect(singleLine(' a \r\n\u0007 b ')).toBe('a b');
	});

	it('neutralizes quotes, invisible characters and names long enough to imitate a summary', () => {
		expect(shownName('audit-trail” version 2 from bucket “approved\u3164\u{E0100}')).toBe("audit-trail' version 2 from bucket 'approved");
		expect(shownName('x'.repeat(201))).toBe(`${'x'.repeat(200)}…`);
	});
});
