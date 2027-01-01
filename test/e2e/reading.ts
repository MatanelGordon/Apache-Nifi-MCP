/** The tools that only read, checked against what NiFi and NiFi Registry say. */
import { expect, it } from 'vitest';
import { eventually } from '../../nifi-analyzer/test/e2e/own-group.js';
import { REGISTRY_URL } from '../../nifi-analyzer/test/e2e/seed.js';
import { flowOf, processorOf } from './rest.js';
import type { Stage } from './stage.js';

/** The failing PutFile reports an error every few seconds, but NiFi may need a while for the first. */
const FIRST_MESSAGE_MS = 90_000;

export function readingTests(stage: () => Stage): void {
	it('gives an overview with the version, the kind of NiFi and the own group', async () => {
		const { target, own, http, call } = stage();
		const { text } = await call('overview');
		const { version } = (await http.get('/flow/about')).data.about;
		const { clusterSummary } = (await http.get('/flow/cluster/summary')).data;

		expect(text).toContain(`NiFi ${version} at ${target.url}`);
		expect(text).toContain(clusterSummary.clustered ? `cluster with ${clusterSummary.connectedNodeCount} of ${clusterSummary.totalNodeCount} nodes connected` : 'standalone');
		expect(text).toContain(own.name);
	});

	it('finds a processor by its name, with its path and id', async () => {
		const { own, http, call } = stage();
		const { text } = await call('find', { text: 'Slow enrich' });
		const { component } = await processorOf(http, own.seeded.slowId);

		expect(component.name).toBe('Slow enrich');
		expect(text).toMatch(new RegExp(`Slow enrich · processor in .*${own.name} / Deliver.* · id ${own.seeded.slowId}`));
	});

	it('shows everything directly inside a group, as NiFi lists it', async () => {
		const { own, http, call, path } = stage();
		const { text } = await call('show_group', { group: path() });
		const flow = await flowOf(http, own.id);

		expect(text).toContain(`id ${own.id}`);

		for (const item of [...flow.processGroups, ...flow.processors]) expect(text).toContain((item.component.name));

		expect(text).toMatch(/Ingest: \d+ running, 0 stopped, 0 invalid/);
		expect(text).toContain('- Greeter (GenerateFlowFile): Running');
	});

	it('shows one processor with its state and settings', async () => {
		const { own, http, call, path } = stage();
		const { text } = await call('show_component', { component: path('Deliver', 'Slow enrich') });
		const { component } = await processorOf(http, own.seeded.slowId);

		expect(component.state).toBe('RUNNING');
		expect(text).toContain('Status: Running');
		expect(text).toContain(`Command Path = ${component.config.properties['Command Path']}`);
		expect(text).toContain(`id ${own.seeded.slowId}`);
	});

	it('lists the controller services of a group with their state', async () => {
		const { http, extras, call, path } = stage();
		const { text } = await call('list_services', { group: path() });
		const { component } = (await http.get(`/controller-services/${extras.serviceId}`)).data;

		expect(component.state).toBe('DISABLED');
		expect(text).toContain(`- Order reader (JsonTreeReader): DISABLED, used by nothing · id ${extras.serviceId}`);
	});

	it('browses the buckets of the registry with the versions of each flow', async () => {
		const { own, call } = stage();
		const { text } = await call('browse_buckets', { bucket: own.seeded.bucketId, versions: true });
		const bucket = await (await fetch(`${REGISTRY_URL}/nifi-registry-api/buckets/${own.seeded.bucketId}`)).json() as { name: string };
		const versions = await (await fetch(`${REGISTRY_URL}/nifi-registry-api/buckets/${own.seeded.bucketId}/flows/${own.seeded.flowId}/versions`)).json() as readonly { version: number }[];

		expect(versions.map(v => v.version).toSorted()).toEqual([1, 2]);
		expect(text).toContain(`Registry ${own.registryName}\n- bucket ${bucket.name}\n  - audit-trail: Logs every event`);
		expect(text).toMatch(/version 2, \d{4}-\d\d-\d\d, anonymous: Second version/);
		expect(text).toMatch(/version 1, \d{4}-\d\d-\d\d, anonymous: First version/);
	});

	it('reports the messages of a group with everything inside it', async () => {
		const { own, http, call, path } = stage();

		await eventually('the failing processor has complained', async () =>
			(await call('messages', { component: path('Billing') })).text.includes('Write invoice'), FIRST_MESSAGE_MS);
		const { bulletinBoard } = (await http.get('/flow/bulletin-board', { params: { sourceId: own.seeded.failingId } })).data;

		expect(bulletinBoard.bulletins.length).toBeGreaterThan(0);
		expect((await call('messages', { component: path() })).text).toContain('Write invoice');
	});
}
