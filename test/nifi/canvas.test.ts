/** Reading one level of the canvas for a layout. */
import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor } from '../../nifi-analyzer/test/support/client.js';
import { readCanvas } from '../../src/nifi/canvas.js';
import { startFakeBuildingNiFi } from '../support/fake-building.js';

const resources = useResources();

describe('the ends of a connection', () => {
	it('are the child groups that hold its ports, and components of the level itself', async () => {
		const nifi = await startFakeBuildingNiFi(resources);
		const { flow } = nifi;
		const [first, second] = [flow.addGroup({ name: 'First' }), flow.addGroup({ name: 'Second', x: 600 })];
		const out = flow.addPort({ groupId: first.id, name: 'out', kind: 'OUTPUT_PORT' });
		const into = flow.addPort({ groupId: second.id, name: 'in', kind: 'INPUT_PORT' });
		const back = flow.addPort({ groupId: second.id, name: 'back', kind: 'OUTPUT_PORT' });
		const [one, two] = [flow.addProcessor({ name: 'One', y: 400 }), flow.addProcessor({ name: 'Two', y: 800 })];
		const groupId = flow.rootId;
		const expected = new Map([
			[flow.addConnection({ sourceId: out.id, destinationId: into.id, groupId }).id, [first.id, second.id]],
			// Without the right to read a connection, NiFi leaves out its `component`.
			[flow.addConnection({ sourceId: out.id, destinationId: into.id, groupId, readable: false }).id, [first.id, second.id]],
			[flow.addConnection({ sourceId: back.id, destinationId: into.id, groupId }).id, [second.id, second.id]],
			[flow.addConnection({ sourceId: back.id, destinationId: one.id, groupId }).id, [second.id, one.id]],
			[flow.addConnection({ sourceId: one.id, destinationId: two.id }).id, [one.id, two.id]],
		]);
		const { edges } = await readCanvas(clientFor(nifi), 'root');

		expect(new Map(edges.map(({ id, from, to }) => [id, [from, to]]))).toEqual(expected);
	});
});
