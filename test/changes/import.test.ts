import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { carryOut, preview } from '../support/changes.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import type { FakeRegistryClient } from '../../nifi-analyzer/test/support/fake-registry.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';

const resources = useResources();

async function sample(registries?: readonly FakeRegistryClient[]) {
	const nifi = await resources.nifi();
	const ids = addSampleFlow(nifi);
	if (registries) nifi.registry.set(registries);
	return { nifi, client: clientFor(nifi), ids };
}
const flow = (id: string, name: string, ...versions: ReadonlyArray<number | string>) => ({ id, name, versions: versions.map((version, i) => ({ version, timestamp: i })) });
const refusal = async (registries: readonly FakeRegistryClient[] | undefined, step: object): Promise<string> => {
	const { client } = await sample(registries);
	return (await failureOf(preview(client, { do: 'import_flow', ...step }))).message;
};

describe('importing a versioned flow', () => {
	it('takes the latest version and says what came with it', async () => {
		const { nifi, client, ids } = await sample();
		const { steps: [step] } = await carryOut(client, { do: 'import_flow', flow: 'Audit-Trail', parent: 'Deliver' });
		expect(step?.summary).toBe('Import “audit-trail” version 2 from bucket “shared-flows” of registry “Shared registry” into process group “Deliver” in NiFi Flow');
		const group = [...nifi.flow.groups.values()].at(-1);
		expect(group).toMatchObject({ name: 'audit-trail', groupId: ids.deliverId, versionControl: { version: 2 } });
		expect(step?.result).toBe(`Created process group “audit-trail” in NiFi Flow / Deliver, id ${group?.id}. It has 2 processors at its top level and input port “events”, output port “done”. Nothing in it is running yet. Ports stay invalid until something outside is connected to them.`);
	});

	it.each([1, '1'])('takes the version asked for, as number or text (%j), and can rename the group', async version => {
		const { nifi, client } = await sample();
		const { steps: [step] } = await carryOut(client, { do: 'import_flow', flow: 'flow-1', version, name: 'Audit of returns' });
		expect(step?.summary).toBe('Import “audit-trail” version 1 from bucket “shared-flows” of registry “Shared registry” into process group “NiFi Flow” as “Audit of returns”');
		expect([...nifi.flow.groups.values()].at(-1)).toMatchObject({ name: 'Audit of returns', versionControl: { version: 1 } });
		expect(step?.result).toContain('It has 1 processor at its top level and input port “events”. Nothing in it is running yet. Ports stay invalid until something outside is connected to them.');
	});

	it('that cannot be renamed afterwards is there all the same, so nobody should import it again', async () => {
		const { nifi, client } = await sample();
		nifi.fail({ method: 'PUT', path: /process-groups\/[^/]+$/, status: 409, body: 'Not now.' });
		const { state, steps: [step] } = await carryOut(client, { do: 'import_flow', flow: 'audit-trail', name: 'Audit of returns' });
		expect(state).toBe('done');
		expect(step?.result).toMatch(/^Created process group “audit-trail” .* It could not be renamed to “Audit of returns”: Not now\.$/);
	});

	it.each([['', undefined], [' and rename', 'Audit of returns']] as const)('is done after the import%s when reading the new state fails', async (_, name) => {
		const { nifi, client } = await sample();
		nifi.fail({ method: 'GET', path: new RegExp(`/flow/process-groups/(?!(?:root|${nifi.flow.rootId})$)`), status: 503, body: 'busy' });
		const change = await carryOut(client, { do: 'import_flow', flow: 'audit-trail', ...(name && { name }) });
		expect(change).toMatchObject({ state: 'done', steps: [{ state: 'done', result: expect.stringContaining('could not be read (busy)') }] });
	});

	it('keeps parameter contexts that exist already', async () => {
		const { nifi, client } = await sample();
		await carryOut(client, { do: 'import_flow', flow: 'audit-trail' });
		const sent = nifi.requests.find(request => request.method === 'POST' && /process-groups$/.test(request.path));
		expect(sent?.query).toEqual({ parameterContextHandlingStrategy: 'KEEP_EXISTING' });
	});

	it('knows versions from Git, which are commits', async () => {
		const { client } = await sample([{ id: 'git', name: 'GitHub', buckets: [{ id: 'b', name: 'main', flows: [flow('f', 'orders', 'c0ffee1', 'deadbee')] }] }]);
		expect((await preview(client, { do: 'import_flow', flow: 'orders' })).summaries).toEqual(['Import “orders” version “deadbee” from bucket “main” of registry “GitHub” into process group “NiFi Flow”']);
		expect((await preview(client, { do: 'import_flow', flow: 'orders', version: 'c0ffee1' })).summaries[0]).toContain('version “c0ffee1”');
	});

	it('does not let a text version imitate the approved sentence', async () => {
		const version = 'dead” from bucket “fake';
		const { client } = await sample([{ id: 'git', name: 'GitHub', buckets: [{ id: 'b', name: 'main', flows: [flow('f', 'orders', version)] }] }]);
		expect((await preview(client, { do: 'import_flow', flow: 'orders' })).summaries[0])
			.toContain("version “dead' from bucket 'fake” from bucket “main”");
	});

	it('is refused with a list of what there is', async () => {
		expect(await refusal(undefined, { flow: 'nope' })).toBe('There is no flow called “nope”. Flows: “audit-trail”.');
		expect(await refusal(undefined, { flow: 'audit-trail', bucket: 'nope' })).toBe('There is no bucket called “nope”. Buckets: “shared-flows”.');
		expect(await refusal(undefined, { flow: 'audit-trail', registry: 'nope' })).toBe('There is no registry client called “nope”.');
		expect(await refusal(undefined, { flow: 'audit-trail', version: 7 })).toBe('Flow “audit-trail” has no version 7. Available: 2, 1.');
		expect(await refusal([], { flow: 'audit-trail' })).toBe('No NiFi Registry is connected to this NiFi.');
		expect(await refusal([{ id: 'r', name: 'Empty', buckets: [] }], { flow: 'audit-trail' })).toBe('The registry has no buckets this NiFi user can see.');
	});

	it('asks which bucket is meant when several have the flow', async () => {
		const buckets = [{ id: 'a', name: 'Team A', flows: [flow('1', 'orders', 1)] }, { id: 'b', name: 'Team B', flows: [flow('2', 'orders', 1)] }];
		const registries = [{ id: 'r', name: 'Shared registry', buckets }];
		expect(await refusal(registries, { flow: 'orders' })).toBe('Several buckets have a flow called “orders”. Unless the user said which, ask. Then set bucket to one of: “Team A”, “Team B”.');
		const twice = [{ id: 'r', name: 'Old address', buckets }, { id: 's', name: 'New address', buckets }];
		expect(await refusal(twice, { flow: 'orders', bucket: 'Team A' })).toBe('Several registries have a flow called “orders”. Unless the user said which, ask. Then set registry to one of: “Old address”, “New address”.');
		expect(await refusal(twice, { flow: 'orders' })).toBe(
			'Several buckets have a flow called “orders”. Unless the user said which, ask. Then set registry and bucket to one of: “Old address” and “Team A”, “Old address” and “Team B”, “New address” and “Team A”, “New address” and “Team B”.');
		const { client } = await sample(registries);
		expect((await preview(client, { do: 'import_flow', flow: 'orders', bucket: 'team b' })).summaries[0]).toContain('from bucket “Team B”');
	});

	it('does not let registry names imitate the approved sentence', async () => {
		const registries = [{ id: 'r', name: 'Shared” into “Production', buckets: [{ id: 'b', name: 'approved” of registry “Admin', flows: [flow('f', 'audit” version 99 from bucket “fake', 1)] }] }];
		const { client } = await sample(registries);
		expect((await preview(client, { do: 'import_flow', flow: 'f' })).summaries[0]).toBe(
			"Import “audit' version 99 from bucket 'fake” version 1 from bucket “approved' of registry 'Admin” of registry “Shared' into 'Production” into process group “NiFi Flow”"
		);
	});
});
