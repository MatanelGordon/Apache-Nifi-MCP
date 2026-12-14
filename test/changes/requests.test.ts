import { describe, expect, it } from 'vitest';
import { findComponent } from '../../src/changes/resolve.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor } from '../../nifi-analyzer/test/support/client.js';
import { carryOut, preview } from '../support/changes.js';

/** A production NiFi has thousands of components. What a question to it costs must not grow with them. */
const resources = useResources();

async function bigFlow() {
	const nifi = await resources.nifi();
	const teams = Array.from({ length: 20 }, (_, index) => nifi.flow.addGroup({ name: `Team ${index}` }));
	const processors = teams.flatMap(team => Array.from({ length: 50 }, (_, index) => nifi.flow.addProcessor({ groupId: team.id, name: `Work ${index}`, state: 'RUNNING' })));
	const cost = async <T>(work: Promise<T>): Promise<number> => {
		const before = nifi.requests.length;
		await work;
		return nifi.requests.length - before;
	};
	return { nifi, client: clientFor(nifi), teams, processors, cost };
}

describe('the number of requests to NiFi', () => {
	it('does not depend on the size of the flow when a component is looked up', async () => {
		const { client, processors, cost } = await bigFlow();
		expect(await cost(findComponent(client, processors[500]?.id ?? ''))).toBeLessThan(8);
		expect(await cost(findComponent(client, 'Team 7 / Work 3'))).toBeLessThan(8);
	});

	it('is about one for each group when a whole flow is stopped', async () => {
		const { nifi, client, cost } = await bigFlow();
		const stopAll = { do: 'set_state', component: 'root', action: 'stop' };
		expect(await cost(preview(client, stopAll))).toBeLessThan(25);
		// Planned, planned again after the approval, carried out, and read until everything has stopped.
		expect(await cost(carryOut(client, stopAll))).toBeLessThan(55);
		expect([...nifi.flow.processors.values()].every(processor => processor.state === 'STOPPED')).toBe(true);
	});

	it('does not grow with the components that use a service', async () => {
		const { nifi, client, processors, cost } = await bigFlow();
		nifi.flow.addService({ name: 'Pool', usedBy: processors.map(({ id, name }) => ({ id, name, state: 'STOPPED' })) });
		expect(await cost(preview(client, { do: 'set_state', component: 'Pool', action: 'enable' }))).toBeLessThan(8);
	});

	it('grows with the steps of a plan, and not with every pair of them', async () => {
		const { client, teams, cost } = await bigFlow();
		const plan = teams.map(team => ({ do: 'set_state', component: team.id, action: 'stop' }));
		expect(await cost(preview(client, ...plan))).toBeLessThan(plan.length * 8);
	});
});
