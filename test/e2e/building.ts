/** Creating groups and ports, importing a flow from the registry, and connecting, found in NiFi afterwards. */
import { expect, it } from 'vitest';
import { flowOf, named, versionOf } from './rest.js';
import type { Stage } from './stage.js';

export const ARCHIVE = 'Archive';
export const IMPORTED = 'Audit of orders';

export function buildingTests(stage: () => Stage): void {
	it('creates a process group', async () => {
		const { own, http, call, path } = stage();
		const { text, changes } = await call('create_group', { name: ARCHIVE, parent: path() });
		const archive = named((await flowOf(http, own.id)).processGroups, ARCHIVE);

		expect(text).toBe(`Done: ${changes[0]}`);
		expect(changes).toEqual([expect.stringContaining(`“${ARCHIVE}”`)]);
		expect(changes[0]).toContain(archive.id);
	});

	it('creates an input port in a group', async () => {
		const { own, http, call, path } = stage();
		const { changes } = await call('create_port', { direction: 'input', name: 'orders', group: path(ARCHIVE) });
		const archive = named((await flowOf(http, own.id)).processGroups, ARCHIVE);
		const port = named((await flowOf(http, archive.id)).inputPorts, 'orders');

		expect(changes).toEqual([expect.stringContaining('input port “orders”')]);
		expect(changes[0]).toContain(port.id);
	});

	it('imports version 1 of the seeded flow from the registry, although version 2 is there', async () => {
		const { own, http, call, path } = stage();
		const { text, changes } = await call('import_flow', {
			flow: 'audit-trail', bucket: own.seeded.bucketId, registry: own.registryName, version: 1, parent: path(ARCHIVE), name: IMPORTED,
		});
		const archive = named((await flowOf(http, own.id)).processGroups, ARCHIVE);
		const imported = named((await flowOf(http, archive.id)).processGroups, IMPORTED);
		const control = await versionOf(http, imported.id);

		expect(control).toMatchObject({ flowId: own.seeded.flowId, bucketId: own.seeded.bucketId, flowName: 'audit-trail' });
		expect(String(control.version)).toBe('1');
		expect(changes).toHaveLength(1);
		expect(text).toContain(IMPORTED);
		// Nothing in it is started.
		expect(imported.runningCount).toBe(0);
	});

	it('connects two processors with the relationship asked for', async () => {
		const { own, http, call, path } = stage();
		const { changes } = await call('connect', { from: path('Billing', 'Billing tick'), to: path('Billing', 'Call billing API'), relationships: ['success'] });
		const connection = (await flowOf(http, own.seeded.billingId)).connections.find(c => c.component.destination.id === own.seeded.invalidId);

		expect(connection?.component).toMatchObject({ source: { name: 'Billing tick' }, selectedRelationships: ['success'] });
		expect(changes).toEqual([expect.stringMatching(/“Billing tick”.*“Call billing API”/)]);
	});

	it('connects two groups through the ports they have', async () => {
		const { own, http, call, path } = stage();
		const { changes } = await call('connect', { from: path('Ingest'), to: path(ARCHIVE) });
		const flow = await flowOf(http, own.id);
		const archive = named(flow.processGroups, ARCHIVE);
		const connection = flow.connections.find(c => c.component.destination.groupId === archive.id);

		expect(connection?.component).toMatchObject({ source: { name: 'orders', groupId: own.seeded.ingestId }, destination: { name: 'orders' } });
		expect(changes).toHaveLength(1);
	});

	it('connects a port to the imported group, whose port it picks', async () => {
		const { own, http, call, path } = stage();

		await call('connect', { from: path(ARCHIVE, 'orders'), to: path(ARCHIVE, IMPORTED) });
		const archive = named((await flowOf(http, own.id)).processGroups, ARCHIVE);
		const imported = named((await flowOf(http, archive.id)).processGroups, IMPORTED);
		const [connection, ...others] = (await flowOf(http, archive.id)).connections;

		expect(others).toEqual([]);
		expect(connection?.component).toMatchObject({ source: { name: 'orders' }, destination: { name: 'events', groupId: imported.id } });
	});

	it('connects two groups through ports it creates', async () => {
		const { own, http, call, path } = stage();
		const { changes } = await call('connect', { from: path(ARCHIVE), to: path('Billing'), from_port: 'done', to_port: 'archived', create_missing_ports: true });
		const flow = await flowOf(http, own.id);
		const archive = named(flow.processGroups, ARCHIVE);

		named((await flowOf(http, archive.id)).outputPorts, 'done');
		named((await flowOf(http, own.seeded.billingId)).inputPorts, 'archived');
		const connection = flow.connections.find(c => c.component.source.groupId === archive.id);

		expect(connection?.component).toMatchObject({ source: { name: 'done' }, destination: { name: 'archived', groupId: own.seeded.billingId } });
		expect(changes).toHaveLength(1);
	});
}
