import { describe, expect, it } from 'vitest';
import { getClusterNodes, getComponentHistory, getNodeStatusHistory, getSystemDiagnostics, getThreadPools } from '../../src/nifi/cluster.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow, SAMPLE_NOW } from '../../nifi-analyzer/test/support/sample-flow.js';
import { createFakeCluster, type FakeClusterOptions } from '../support/fake-cluster.js';
import { startFakeNiFiPlus } from '../support/fake-nifi-plus.js';

const resources = useResources();
const GB = 1024 ** 3;
const answer = (body: unknown) => ({ body: JSON.stringify(body), contentType: 'application/json' });

async function setUp(options: FakeClusterOptions & { readonly nodes?: readonly string[] } = {}) {
	const cluster = createFakeCluster(options);
	const nifi = await startFakeNiFiPlus(resources, { ...options, routes: [cluster.routes] });

	return { nifi, cluster, ids: addSampleFlow(nifi), client: clientFor(nifi) };
}

describe('the nodes of a cluster', () => {
	it.each(['1.28.0', '2.2.0'])('are none on a standalone NiFi %s, which does not know the address', async version => {
		const { client } = await setUp({ version });

		expect(await getClusterNodes(client)).toBeNull();
	});

	it('are listed with their state, roles and latest events', async () => {
		const { nifi, cluster, client } = await setUp({ nodes: ['node-1', 'node-2'] });

		cluster.setNode('node-2', { status: 'DISCONNECTED', heartbeat: undefined });
		const [first, second] = await getClusterNodes(client) ?? [];

		expect(first).toEqual({
			id: nifi.nodes[0]?.id, address: 'node-1', apiPort: 8080, status: 'CONNECTED', heartbeat: '12/14/2026 19:55:10 UTC',
			roles: ['Primary Node', 'Cluster Coordinator'], activeThreads: 0, queued: '0 / 0 KB', startedAt: '12/14/2026 19:01:12 UTC',
			events: [
				{ time: '12/14/2026 19:01:48 UTC', category: 'INFO', message: 'Received first heartbeat from connecting node. Node connected.' },
				{ time: '12/14/2026 19:01:46 UTC', category: 'INFO', message: 'Connection requested from existing node. Setting status to connecting.' },
			],
		});
		expect(second).toMatchObject({ address: 'node-2', status: 'DISCONNECTED', heartbeat: null, roles: [], activeThreads: 1 });
	});

	it('keep what NiFi leaves out or garbles from breaking the rest', async () => {
		const { nifi, client } = await setUp();

		nifi.fail({ path: /^\/controller\/cluster$/, times: 1, ...answer({ cluster: { nodes: [null, { roles: ['Primary Node', 7], events: [{}, 'not an event'] }] } }) });
		expect(await getClusterNodes(client)).toEqual([{
			id: '', address: 'unknown', apiPort: 0, status: 'UNKNOWN', heartbeat: null, roles: ['Primary Node'], activeThreads: 0, queued: 'unknown',
			events: [{ time: '', category: 'INFO', message: '' }], startedAt: null,
		}]);
		nifi.fail({ path: /^\/controller\/cluster$/, ...answer({}) });
		expect(await getClusterNodes(client)).toEqual([]);
	});

	it('pass on that the user may not see them, and other failures', async () => {
		const { nifi, client } = await setUp({ nodes: ['node-1'] });

		nifi.fail({ path: /^\/controller\/cluster$/, status: 403, body: 'Unable to view the controller.', times: 1 });
		expect(await failureOf(getClusterNodes(client))).toMatchObject({ name: 'NiFiError', kind: 'forbidden', message: 'Unable to view the controller.' });
		nifi.fail({ path: /^\/controller\/cluster$/, status: 409, body: 'Only a node connected to a cluster can process the request.' });
		expect(await failureOf(getClusterNodes(client))).toMatchObject({ kind: 'conflict' });
	});
});

describe('the thread pools', () => {
	it('include the event driven pool on NiFi 1 only', async () => {
		expect(await getThreadPools((await setUp({ version: '1.28.0' })).client)).toEqual({ timerDriven: 10, eventDriven: 1 });
		expect(await getThreadPools((await setUp({ version: '2.2.0' })).client)).toEqual({ timerDriven: 10, eventDriven: null });
	});

	it('are unknown when NiFi leaves out the settings', async () => {
		const { nifi, client } = await setUp();

		nifi.fail({ path: /^\/controller\/config$/, ...answer({ permissions: { canRead: false } }) });
		expect(await getThreadPools(client)).toEqual({ timerDriven: null, eventDriven: null });
	});
});

describe('the system diagnostics', () => {
	it.each(['1.28.0', '2.2.0'])('of a standalone NiFi %s have no nodes', async version => {
		const { nifi, client } = await setUp({ version });
		const diagnostics = await getSystemDiagnostics(client);

		expect(diagnostics.nodes).toEqual([]);
		expect(diagnostics.total).toEqual({
			heapUsedBytes: 300 * 1024 ** 2, heapMaxBytes: GB, processors: 8, loadAverage: 1.5, threads: 120, uptime: '02:05:09.326',
			repositories: [
				{ kind: 'FlowFile', name: null, usedBytes: 70 * GB, totalBytes: 100 * GB },
				{ kind: 'content', name: 'default', usedBytes: 70 * GB, totalBytes: 100 * GB },
				{ kind: 'provenance', name: 'default', usedBytes: 70 * GB, totalBytes: 100 * GB },
			],
		});
		expect(nifi.requests.find(request => request.path === '/system-diagnostics')?.query).toEqual({ nodewise: 'true' });
	});

	it('of a cluster are given for each node', async () => {
		const { nifi, client } = await setUp({ nodes: ['node-1', 'node-2'] });
		const diagnostics = await getSystemDiagnostics(client);

		expect(diagnostics.total.heapUsedBytes).toBe(700 * 1024 ** 2);
		expect(diagnostics.nodes.map(node => [node.id, node.address, node.apiPort, node.snapshot.heapUsedBytes, node.snapshot.loadAverage])).toEqual([
			[nifi.nodes[0]?.id, 'node-1', 8080, 300 * 1024 ** 2, 1.5],
			[nifi.nodes[1]?.id, 'node-2', 8080, 400 * 1024 ** 2, 2.5],
		]);
	});

	it('say when the heap has no maximum, the load is not known, or the repositories are missing', async () => {
		const { nifi, client } = await setUp();

		nifi.fail({ path: /^\/system-diagnostics$/, times: 1, ...answer({ systemDiagnostics: { aggregateSnapshot: { maxHeapBytes: -1, processorLoadAverage: -1, contentRepositoryStorageUsage: [{}] } } }) });
		expect((await getSystemDiagnostics(client)).total).toEqual({
			heapUsedBytes: 0, heapMaxBytes: null, processors: 0, loadAverage: null, threads: 0, uptime: 'unknown',
			repositories: [{ kind: 'content', name: null, usedBytes: 0, totalBytes: 0 }],
		});
		nifi.fail({ path: /^\/system-diagnostics$/, ...answer('nothing') });
		expect(await getSystemDiagnostics(client)).toMatchObject({ total: { repositories: [] }, nodes: [] });
	});
});

describe('the status history of the nodes', () => {
	it('has the fields of NiFi 1, with event driven threads and two garbage collectors', async () => {
		const { cluster, client } = await setUp({ version: '1.28.0' });

		cluster.setNodeHistory([{ heapUtilization: [30, 40, 35], processorLoadAverage: 980_000 }], 3);
		const history = await getNodeStatusHistory(client);
		const names = history.fields.map(field => field.field);

		expect(names).toContain('eventDrivenThreads');
		expect(names).not.toContain('gc2Time');
		expect(history.fields).toContainEqual({ field: 'processorLoadAverage', label: 'Processor Load Average', formatter: 'FRACTION' });
		expect(history.total.map(reading => [reading.timestamp, reading.metrics.heapUtilization])).toEqual([[SAMPLE_NOW - 120_000, 30], [SAMPLE_NOW - 60_000, 40], [SAMPLE_NOW, 35]]);
		expect(history.nodes).toEqual([]);
	});

	it('has the fields of NiFi 2, without event driven threads and with a third garbage collector', async () => {
		const { client } = await setUp({ version: '2.2.0' });
		const history = await getNodeStatusHistory(client);
		const names = history.fields.map(field => field.field);

		expect(names).not.toContain('eventDrivenThreads');
		expect(names).toContain('gc2Time');
		expect(history.total).toEqual([]);
	});

	it('has the readings of each node of a cluster', async () => {
		const { nifi, cluster, client } = await setUp({ nodes: ['node-1', 'node-2'] });

		cluster.setNodeHistory([{ totalThreads: 100 }, { totalThreads: 150 }], 2);
		const history = await getNodeStatusHistory(client);

		expect(history.total.map(reading => reading.metrics.totalThreads)).toEqual([250, 250]);
		expect(history.nodes.map(node => [node.id, node.address, node.readings.map(reading => reading.metrics.totalThreads)])).toEqual([
			[nifi.nodes[0]?.id, 'node-1', [100, 100]],
			[nifi.nodes[1]?.id, 'node-2', [150, 150]],
		]);
	});

	it('leaves out readings without a time and values that are no numbers, and puts the oldest first', async () => {
		const { nifi, client } = await setUp();

		nifi.fail({
			path: /^\/controller\/status\/history$/,
			...answer({ statusHistory: {
				fieldDescriptors: [{ field: 'usedHeap' }, { label: 'no field' }],
				componentDetails: { Name: 'x', Count: 3 },
				aggregateSnapshots: [{ timestamp: 20, statusMetrics: { usedHeap: 2, text: 'a', infinite: null } }, { statusMetrics: { usedHeap: 9 } }, { timestamp: 10 }],
			} }),
		});
		expect(await getNodeStatusHistory(client)).toEqual({
			fields: [{ field: 'usedHeap', label: 'usedHeap', formatter: 'COUNT' }],
			details: { Name: 'x' },
			total: [{ timestamp: 10, metrics: {} }, { timestamp: 20, metrics: { usedHeap: 2 } }],
			nodes: [],
		});
	});

	it('is given up when NiFi does not answer in time', async () => {
		const { nifi } = await setUp();

		nifi.fail({ path: /^\/controller\/status\/history$/, delayMs: 2000 });
		expect(await failureOf(getNodeStatusHistory(clientFor(nifi, { timeoutMs: 50 })))).toMatchObject({ kind: 'timeout' });
	});

	it('is not asked for once the call is cancelled', async () => {
		const { nifi, client } = await setUp();
		const stop = new AbortController();

		stop.abort();
		await expect(getNodeStatusHistory(client, { signal: stop.signal })).rejects.toThrow();
		expect(nifi.count('GET', /status\/history/)).toBe(0);
	});
});

describe('the status history of a component', () => {
	it.each(['1.28.0', '2.2.0'])('of a processor, process group or connection on NiFi %s', async version => {
		const { cluster, ids, client } = await setUp({ version });

		cluster.setComponentHistory(ids.slowId, [{ taskMillis: [100, 300], inputCount: 5 }], 2);
		const processor = await getComponentHistory(client, 'processors', ids.slowId);

		expect(processor.details).toEqual({ Id: ids.slowId, 'Group Id': ids.deliverId, Name: 'Slow enrich', Type: 'InvokeHTTP' });
		expect(processor.fields.map(field => field.field)).toContain('taskMillis');
		expect(processor.total.map(reading => reading.metrics)).toEqual([{ taskMillis: 100, inputCount: 5 }, { taskMillis: 300, inputCount: 5 }]);
		expect((await getComponentHistory(client, 'process-groups', ids.deliverId)).details).toEqual({ Id: ids.deliverId, Name: 'Deliver', 'Group Id': expect.any(String) });
		const connection = await getComponentHistory(client, 'connections', ids.toSlowId);

		expect(connection.details).toMatchObject({ Name: 'to enrich', 'Source Name': 'in', 'Destination Name': 'Slow enrich' });
		expect(connection.fields.map(field => field.field)).toContain('queuedCount');
		expect(connection.total).toEqual([]);
	});

	it('per node on a cluster', async () => {
		const { cluster, ids, client } = await setUp({ nodes: ['node-1', 'node-2', 'node-3'] });

		cluster.setComponentHistory(ids.toSlowId, [{ outputCount: 10 }, { outputCount: 30 }, { outputCount: 0 }], 3);
		const history = await getComponentHistory(client, 'connections', ids.toSlowId);

		expect(history.nodes.map(node => [node.address, node.readings.length, node.readings[0]?.metrics.outputCount])).toEqual([['node-1', 3, 10], ['node-2', 3, 30], ['node-3', 3, 0]]);
		expect(history.total.map(reading => reading.metrics.outputCount)).toEqual([40, 40, 40]);
	});

	it('fails for a component that is gone or may not be seen', async () => {
		const { nifi, ids, client } = await setUp();

		expect(await failureOf(getComponentHistory(client, 'connections', 'gone/../x'))).toMatchObject({ kind: 'not-found' });
		nifi.flow.updateProcessor(ids.slowId, { readable: false });
		expect(await failureOf(getComponentHistory(client, 'processors', ids.slowId))).toMatchObject({ kind: 'forbidden' });
		expect(nifi.requests.at(-1)?.path).toBe(`/flow/processors/${ids.slowId}/status/history`);
	});
});
