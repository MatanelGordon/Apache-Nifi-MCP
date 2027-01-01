import { describe, expect, it } from 'vitest';
import { CLIENT_ID } from '../../src/nifi/revision.js';
import { countRunning, findVersionedGroups, listLocalChanges, listVersionsOf, readVersioning, updateGroupVersion, type GroupVersioning, type VersionControl } from '../../src/nifi/versions.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import { startFakeNiFiPlus } from '../support/fake-nifi-plus.js';
import { addVersionedFlow, COMMITS, createFakeVersions, type UpdateBehaviour } from '../support/fake-versions.js';

const resources = useResources();
const QUICK = { timeoutMs: 2000, firstWaitMs: 5, longestWaitMs: 20 };

async function setUp(version = '1.28.0', behaviour: UpdateBehaviour = {}) {
	const versions = createFakeVersions(behaviour);
	const nifi = await startFakeNiFiPlus(resources, { version, routes: [versions.routes] });
	const ids = addVersionedFlow(nifi, versions, version.startsWith('2') ? 'git' : 'registry');

	return { nifi, versions, ids, client: clientFor(nifi) };
}

/** The version control of a group that has it. */
async function versionedAt(client: ReturnType<typeof clientFor>, id: string): Promise<GroupVersioning & { readonly control: VersionControl }> {
	const read = await readVersioning(client, id);

	if (!read.control) throw new Error(`Group ${id} is not under version control.`);

	return { ...read, control: read.control };
}

describe('version control of a group', () => {
	it('is read with the revision that a change needs, on NiFi 1', async () => {
		const { client, ids } = await setUp();

		expect(await readVersioning(client, ids.salesId)).toEqual({
			revision: { version: 0, clientId: CLIENT_ID },
			control: {
				registryId: 'registry-1', registryName: 'Shared registry', bucketId: 'bucket-1', bucketName: 'shared-flows', flowId: 'sales', flowName: 'sales',
				version: 3, branch: null, state: 'STALE', explanation: '',
				sent: { groupId: ids.salesId, ...ids.salesControl },
			},
		});
	});

	it('has a branch and versions that are commit ids on NiFi 2 with a Git repository', async () => {
		const { client, ids } = await setUp('2.2.0');
		const { control } = await versionedAt(client, ids.salesId);

		expect(control).toMatchObject({ version: COMMITS[2], branch: 'main', sent: { storageLocation: 'sales/sales.json', branch: 'main' } });
	});

	it('is missing for a group that is not versioned', async () => {
		const { client, ids } = await setUp();

		expect((await readVersioning(client, ids.reportsId)).control).toBeNull();
	});

	it('takes names from the ids when NiFi leaves them out, and the state from the group', async () => {
		const { nifi, client, ids } = await setUp();
		const children = [
			{ id: 'g', versionedFlowState: 'SYNC_FAILURE', component: { versionControlInformation: { flowId: 'f', version: 1 } } },
			{ id: 'h', component: { name: 'H', versionControlInformation: { flowId: 'f', version: 2 } } },
		];

		nifi.fail(
			{ path: /^\/flow\/process-groups\/[^/]+$/, times: 1, contentType: 'application/json', body: JSON.stringify({ processGroupFlow: { flow: { processGroups: children } } }) },
			{ path: /^\/flow\/process-groups\/[^/]+$/, contentType: 'application/json', body: '{}' },
		);
		const scan = await findVersionedGroups(client, { id: ids.salesId, path: 'Sales' }, 10);
		const bare = { registryId: '', registryName: '', bucketId: '', bucketName: '', flowId: 'f', flowName: 'f', branch: null, explanation: '' };

		expect(scan).toEqual({
			groups: [
				{ id: 'g', path: 'Sales / g', control: { ...bare, version: 1, state: 'SYNC_FAILURE', sent: { flowId: 'f', version: 1 } } },
				{ id: 'h', path: 'Sales / H', control: { ...bare, version: 2, state: '', sent: { flowId: 'f', version: 2 } } },
			],
			groupsRead: 3, isCut: false, hidden: 0,
		});
	});

	it('has the first revision when NiFi does not name one', async () => {
		const { nifi, client, ids } = await setUp();

		nifi.fail({ path: /^\/versions\/process-groups\//, contentType: 'application/json', body: '{}' });
		expect(await readVersioning(client, ids.salesId)).toEqual({ revision: { version: 0, clientId: CLIENT_ID }, control: null });
	});
});

describe('versioned groups below a group', () => {
	it('are found at every level, also inside versioned groups, without the ones this user cannot see into', async () => {
		const { client, nifi, ids } = await setUp();
		const scan = await findVersionedGroups(client, { id: nifi.flow.rootId, path: 'NiFi Flow' }, 100);

		expect(scan.groups.map(group => [group.path, group.id, group.control.state])).toEqual([
			['NiFi Flow / Sales', ids.salesId, 'STALE'],
			['NiFi Flow / Sales / Orders', ids.ordersId, 'UP_TO_DATE'],
			['NiFi Flow / Ingest / Archive', ids.archiveId, 'LOCALLY_MODIFIED'],
		]);
		expect(scan).toMatchObject({ groupsRead: 6, isCut: false, hidden: 1 });
		expect(nifi.count('GET', new RegExp(`/flow/process-groups/${ids.secretId}`))).toBe(0);
	});

	it('are read up to a limit, and say when it was reached', async () => {
		const { client, nifi } = await setUp();
		const scan = await findVersionedGroups(client, { id: nifi.flow.rootId, path: 'NiFi Flow' }, 3);

		expect(scan).toMatchObject({ groupsRead: 3, isCut: true });
		expect(scan.groups.map(group => group.path)).toEqual(['NiFi Flow / Sales', 'NiFi Flow / Sales / Orders', 'NiFi Flow / Ingest / Archive']);
		expect(nifi.count('GET', /^\/flow\/process-groups\//)).toBe(3);
	});

	it('are none in a group without any', async () => {
		const { client, ids } = await setUp();

		expect(await findVersionedGroups(client, { id: ids.reportsId, path: 'NiFi Flow / Sales / Reports' }, 10)).toEqual({ groups: [], groupsRead: 1, isCut: false, hidden: 0 });
	});
});

describe('local changes', () => {
	it('are listed per component with each difference', async () => {
		const { client, ids } = await setUp();

		expect(await listLocalChanges(client, ids.archiveId)).toEqual([{
			componentType: 'Processor', componentId: ids.storeId, componentName: 'Store order',
			differences: [
				{ type: 'Property Value Changed', text: "From '/data/archive' to '/mnt/archive'" },
				{ type: 'Scheduling Period Changed', text: "From '0 sec' to '5 sec'" },
			],
		}]);
	});

	it('are none for a group as it is in the registry, and leave out components without a difference', async () => {
		const { client, versions, ids } = await setUp();

		expect(await listLocalChanges(client, ids.salesId)).toEqual([]);
		versions.setLocalChanges(ids.salesId, [{ componentType: 'Funnel', componentId: 'f', componentName: '', differences: [] }]);
		expect(await listLocalChanges(client, ids.salesId)).toEqual([]);
	});

	it('fill in what NiFi leaves out', async () => {
		const { client, nifi, ids } = await setUp();

		nifi.fail({ path: /local-modifications$/, times: 1, contentType: 'application/json', body: JSON.stringify({ componentDifferences: [{ differences: [{ differenceType: 'Component Added' }, {}] }] }) });
		expect(await listLocalChanges(client, ids.salesId)).toEqual([{
			componentType: 'Component', componentId: '', componentName: '', differences: [{ type: 'Component Added', text: 'Component Added' }, { type: '', text: '' }],
		}]);
		nifi.fail({ path: /local-modifications$/, contentType: 'application/json', body: '{}' });
		expect(await listLocalChanges(client, ids.salesId)).toEqual([]);
	});

	it('cannot be read for a group that is not versioned', async () => {
		const { client, ids } = await setUp();

		expect((await failureOf(listLocalChanges(client, ids.reportsId))).message).toContain('not currently under Version Control');
	});
});

describe('the versions of the flow a group tracks', () => {
	it('are listed newest first from a NiFi Registry, without asking for a branch', async () => {
		const { client, nifi, ids } = await setUp();
		const { control } = await versionedAt(client, ids.salesId);

		expect((await listVersionsOf(client, control)).map(v => v.version)).toEqual([5, 4, 3, 2, 1]);
		expect(nifi.requests.filter(r => r.path.endsWith('/versions')).map(r => r.query)).toEqual([{}]);
	});

	it('are those of the group’s own branch in a Git repository', async () => {
		const { client, nifi, ids } = await setUp('2.2.0');
		const { control } = await versionedAt(client, ids.salesId);

		expect((await listVersionsOf(client, control)).map(v => v.version)).toEqual([...COMMITS].reverse());
		expect(nifi.requests.filter(r => r.path.endsWith('/versions')).map(r => r.query)).toEqual([{ branch: 'main' }]);
	});
});

describe('the components that run in a group', () => {
	it('are counted at every level inside it', async () => {
		const { client, nifi, ids } = await setUp();

		expect(await countRunning(client, ids.salesId)).toBe(1);
		expect(await countRunning(client, ids.archiveId)).toBe(0);
		nifi.fail({ path: /^\/process-groups\/[^/]+$/, contentType: 'application/json', body: '{}' });
		expect(await countRunning(client, ids.salesId)).toBe(0);
	});
});

describe('changing the version of a group', () => {
	it('sends the revision and what NiFi gave, waits for the update and removes the request', async () => {
		const { client, nifi, versions, ids } = await setUp();
		const current = await versionedAt(client, ids.salesId);

		expect(await updateGroupVersion(client, ids.salesId, current, 5, QUICK)).toEqual({ state: 'done', leftover: null });
		expect(nifi.changes).toEqual([`POST /versions/update-requests/process-groups/${ids.salesId}`, 'DELETE /versions/update-requests/update-1']);
		expect(nifi.count('GET', /^\/versions\/update-requests\//)).toBe(2);
		expect(versions.updates[0]?.body).toEqual({
			processGroupRevision: { version: 0, clientId: CLIENT_ID },
			versionControlInformation: { ...current.control.sent, version: 5 },
		});
		expect((await versionedAt(client, ids.salesId)).control).toMatchObject({ version: 5, state: 'UP_TO_DATE' });
		expect(nifi.flow.processors.get(ids.splitId)?.state).toBe('RUNNING');
	});

	it('keeps the branch and storage location of NiFi 2 and changes only the version', async () => {
		const { client, versions, ids } = await setUp('2.2.0');
		const current = await versionedAt(client, ids.salesId);

		await updateGroupVersion(client, ids.salesId, current, COMMITS[4], QUICK);
		expect(versions.updates[0]?.body).toMatchObject({
			versionControlInformation: { ...ids.salesControl, groupId: ids.salesId, version: COMMITS[4], branch: 'main', storageLocation: 'sales/sales.json' },
		});
		expect((await versionedAt(client, ids.salesId)).control).toMatchObject({ version: COMMITS[4], state: 'UP_TO_DATE', branch: 'main' });
	});

	it('needs no polling when NiFi is done at once', async () => {
		const { client, nifi, ids } = await setUp('1.28.0', { pollsToFinish: 0 });

		expect(await updateGroupVersion(client, ids.salesId, await versionedAt(client, ids.salesId), 4, QUICK)).toEqual({ state: 'done', leftover: null });
		expect(nifi.count('GET', /^\/versions\/update-requests\//)).toBe(0);
		expect(nifi.count('DELETE', /^\/versions\/update-requests\//)).toBe(1);
	});

	it('reports why NiFi failed, and still removes the request', async () => {
		const { client, nifi, ids } = await setUp('1.28.0', { failure: 'Unable to stop processor Split orders' });
		const outcome = await updateGroupVersion(client, ids.salesId, await versionedAt(client, ids.salesId), 5, QUICK);

		expect(outcome).toEqual({ state: 'failed', reason: 'Unable to stop processor Split orders', leftover: null });
		expect(nifi.changes).toContain('DELETE /versions/update-requests/update-1');
		expect((await versionedAt(client, ids.salesId)).control.version).toBe(3);
		// As NiFi, the fake does not start again what it stopped for an update that failed.
		expect(nifi.flow.processors.get(ids.splitId)?.state).toBe('STOPPED');
	});

	it('gives up after the time-out and removes the request, which cancels the update', async () => {
		const { client, nifi, versions, ids } = await setUp('1.28.0', { hangs: true });
		const outcome = await updateGroupVersion(client, ids.salesId, await versionedAt(client, ids.salesId), 5, { ...QUICK, timeoutMs: 100 });

		expect(outcome).toEqual({ state: 'timed-out', leftover: null });
		expect(nifi.changes.at(-1)).toBe('DELETE /versions/update-requests/update-1');
		expect(versions.updates[0]).toMatchObject({ complete: false, deleted: true });
		expect((await versionedAt(client, ids.salesId)).control.version).toBe(3);
	});

	it('removes the request when NiFi cannot say how the update went', async () => {
		const { client, nifi, ids } = await setUp();

		nifi.fail({ method: 'GET', path: /^\/versions\/update-requests\//, status: 500, body: 'Node disconnected' });
		const outcome = await updateGroupVersion(client, ids.salesId, await versionedAt(client, ids.salesId), 5, QUICK);

		expect(outcome).toEqual({ state: 'lost', reason: 'NiFi could not say how the change went: Node disconnected', leftover: null });
		expect(nifi.changes.at(-1)).toBe('DELETE /versions/update-requests/update-1');
	});

	it('says when the request could not be removed', async () => {
		const { client, nifi, ids } = await setUp();

		nifi.fail({ method: 'DELETE', path: /^\/versions\/update-requests\//, status: 403, body: 'Not allowed to delete this request' });
		const outcome = await updateGroupVersion(client, ids.salesId, await versionedAt(client, ids.salesId), 5, QUICK);

		expect(outcome).toEqual({ state: 'done', leftover: 'Not allowed to delete this request' });
	});

	it('warns that a lost answer may still have started the update', async () => {
		const { client, nifi, ids } = await setUp();

		nifi.fail({ method: 'POST', path: /^\/versions\/update-requests\//, reset: true });
		const error = await failureOf(updateGroupVersion(client, ids.salesId, await versionedAt(client, ids.salesId), 5, QUICK));

		expect(error.message).toContain('NiFi may have made this change all the same');
		expect(nifi.count('DELETE', /^\/versions\/update-requests\//)).toBe(0);
	});

	it('can neither follow nor cancel an update when NiFi does not name its request', async () => {
		const { client, nifi, ids } = await setUp();

		nifi.fail({ method: 'POST', path: /^\/versions\/update-requests\//, contentType: 'application/json', body: '{}' });
		expect(await updateGroupVersion(client, ids.salesId, await versionedAt(client, ids.salesId), 5, QUICK))
			.toEqual({ state: 'lost', reason: 'NiFi started the change without naming the request to follow it.', leftover: 'it has no request id.' });
		expect(nifi.count('DELETE', /^\/versions\/update-requests\//)).toBe(0);
	});

	it('is refused by NiFi with an old revision', async () => {
		const { client, nifi, ids } = await setUp();
		const current = await versionedAt(client, ids.salesId);

		nifi.flow.renameGroup(ids.salesId, 'Sales EU');
		const error = await failureOf(updateGroupVersion(client, ids.salesId, current, 5, QUICK));

		expect(error.message).toContain('is not the most up-to-date revision');
		expect(nifi.count('DELETE', /^\/versions\/update-requests\//)).toBe(0);
	});
});
