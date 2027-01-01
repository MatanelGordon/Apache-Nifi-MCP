import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor } from '../../nifi-analyzer/test/support/client.js';
import { affectedByState } from '../../src/changes/state-dependency.js';

const resources = useResources();

describe('what changing the state of a service affects', () => {
	it('is the service and the processors and services that use it, as far as NiFi tells', async () => {
		const nifi = await resources.nifi();

		nifi.fail({ path: /^\/controller-services\/pool$/, contentType: 'application/json', body: JSON.stringify({ component: { referencingComponents: [
			{ id: 'p', component: { groupId: 'g', referenceType: 'Processor' } },
			{ id: 's', component: { referenceType: 'ControllerService' } },
			{ id: 'task', component: { referenceType: 'ReportingTask' } },
			{ component: { referenceType: 'Processor' } },
			{ id: 'unknown' },
		] } }) });
		const service = { kind: 'CONTROLLER_SERVICE', id: 'pool', groupId: 'g' } as const;

		expect(await affectedByState(clientFor(nifi), service)).toEqual([
			service,
			{ kind: 'PROCESSOR', id: 'p', groupId: 'g' },
			{ kind: 'CONTROLLER_SERVICE', id: 's', groupId: null },
		]);
	});

	it('is the service alone when NiFi names nothing that uses it', async () => {
		const nifi = await resources.nifi();

		nifi.fail({ path: /^\/controller-services\/pool$/, contentType: 'application/json', body: '{}' });
		const service = { kind: 'CONTROLLER_SERVICE', id: 'pool', groupId: null } as const;

		expect(await affectedByState(clientFor(nifi), service)).toEqual([service]);
	});
});
