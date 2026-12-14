import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { getBulletinsWithin } from '../../src/nifi/messages.js';
import { getControllerServices } from '../../src/nifi/services.js';

const resources = useResources();

describe('controller services', () => {
	it('come with who uses them, from the groups around and inside', async () => {
		const nifi = await resources.nifi();
		const { deliverId } = addSampleFlow(nifi);
		nifi.flow.addService({ name: 'Hidden', readable: true, groupId: deliverId, validationErrors: ['URL is required'] });
		const services = await getControllerServices(clientFor(nifi), 'root', { includeAncestors: true, includeDescendants: true });
		expect(services).toMatchObject([
			{ name: 'Orders database', type: 'DBCPConnectionPool', state: 'ENABLED', usedBy: [{ name: 'Tag order', state: 'RUNNING' }] },
			{ name: 'Hidden', state: 'DISABLED', validationErrors: ['URL is required'] },
		]);
		expect(await getControllerServices(clientFor(nifi), 'root', { includeAncestors: true, includeDescendants: false })).toHaveLength(1);
	});

	it('survive an answer that leaves everything out', async () => {
		const nifi = await resources.nifi();
		nifi.fail({ path: /controller-services/, status: 200, body: '{}', contentType: 'application/json' });
		expect(await getControllerServices(clientFor(nifi), 'root', { includeAncestors: true, includeDescendants: true })).toEqual([]);
	});
});

describe('the messages of a group', () => {
	it('include those of everything inside it, and no others', async () => {
		const nifi = await resources.nifi();
		const { deliverId } = addSampleFlow(nifi);
		const client = clientFor(nifi);
		const root = [...nifi.flow.groups.values()].find(group => group.name === 'NiFi Flow');
		expect((await getBulletinsWithin(client, root?.id ?? '', 10)).length).toBeGreaterThan(0);
		expect((await getBulletinsWithin(client, root?.id ?? '', 1))).toHaveLength(1);
		expect((await getBulletinsWithin(client, deliverId, 10)).map(bulletin => bulletin.sourceName)).not.toContain('Write invoice');
	});
});
