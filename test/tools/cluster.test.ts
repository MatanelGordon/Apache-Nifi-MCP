import { describe, expect, it } from 'vitest';
import { toolsFor } from '../../src/agent/registry.js';
import { clusterTools } from '../../src/tools/cluster.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { createFakeCluster, type FakeClusterOptions } from '../support/fake-cluster.js';
import { startFakeNiFiPlus } from '../support/fake-nifi-plus.js';
import { toolResults, toolsOffered } from '../support/fake-vllm.js';
import { lookUp, setUpCall } from '../support/nifi-call.js';
import { runTool, toolContextFor, toolNamed } from '../support/tool-context.js';

const resources = useResources();
const GB = 1024 ** 3;
const HOUR = 3_600_000;
const SETTINGS_NOTE = 'The thread pools and other cluster settings can only be changed in NiFi itself, not through these tools.';
const answer = (body: unknown) => ({ times: 1, body: JSON.stringify(body), contentType: 'application/json' });

async function setUp(options: FakeClusterOptions & { readonly nodes?: readonly string[] } = {}) {
	const cluster = createFakeCluster(options);
	const nifi = await startFakeNiFiPlus(resources, { ...options, routes: [cluster.routes] });
	const ids = addSampleFlow(nifi);
	const context = await toolContextFor(resources, nifi);
	/** What the model reads. */
	const read = (tool: string, input: Readonly<Record<string, unknown>> = {}): Promise<string> => runTool(toolNamed(tool), input, context);

	return { nifi, cluster, ids, context, read };
}

describe('the cluster tools', () => {
	it('are registered, only read, and are there even on a read-only server', () => {
		expect(clusterTools.map(tool => tool.name)).toEqual(['show_cluster', 'node_status_history', 'component_history_by_node']);
		expect(clusterTools.every(tool => !tool.changesNiFi)).toBe(true);
		expect(toolsFor({ allowChanges: false, readOnly: true }).map(tool => tool.name)).toEqual(expect.arrayContaining(['show_cluster', 'node_status_history', 'component_history_by_node']));

		for (const tool of clusterTools) expect(toolNamed(tool.name)).toBe(tool);
	});
});

describe('show_cluster', () => {
	it('describes a standalone NiFi 1 with both thread pools, and says where settings are changed', async () => {
		const { nifi, context, read } = await setUp({ version: '1.28.0' });

		expect(await read('show_cluster')).toBe([
			'This NiFi is standalone, not a cluster.',
			'## Thread pools\nTimer driven: at most 10 threads\nEvent driven: at most 1 thread',
			'## System\n- This NiFi: heap 300.0 MB used of 1.0 GB (29 %) · load average 1.50 on 8 processors · 120 threads · up 2 h 5 min · '
			+ 'disks of the repositories: FlowFile 70 % full (70.0 GB of 100.0 GB), content “default” 70 % full (70.0 GB of 100.0 GB), provenance “default” 70 % full (70.0 GB of 100.0 GB)',
			SETTINGS_NOTE,
		].join('\n\n'));
		expect(nifi.changes).toEqual([]);
		expect(context.changes.lines()).toEqual([]);
	});

	it('leaves out the event driven pool, which NiFi 2 does not have', async () => {
		const text = await (await setUp({ version: '2.2.0' })).read('show_cluster');

		expect(text).toContain('## Thread pools\nTimer driven: at most 10 threads\n\n## System');
		expect(text).not.toContain('Event driven');
	});

	it('describes each node of a cluster in plain words, with its roles and latest events', async () => {
		const { nifi, cluster, read } = await setUp({ nodes: ['node-2', 'node-1', 'node-3'] });

		cluster.setNode('node-1', { status: 'DISCONNECTED', heartbeat: null, nodeStartTime: null });
		cluster.setNode('node-3', {
			status: 'REJOINING', roles: ['Weird\nRole'],
			events: [1, 2, 3, 4].map(i => ({ timestamp: `t${i}`, category: 'WARNING', message: i === 1 ? `Line one\nline two ${'x'.repeat(400)}` : `event ${i}` })),
		});
		const text = await read('show_cluster');

		expect(text).toContain('A cluster of 3 nodes, 1 connected.\n\n## Nodes\n- “node-1:8080”: disconnected, it does no work for the cluster · last heartbeat never · 1 active thread · queued 10 / 10 KB · id ');
		expect(text).toContain(`- “node-2:8080”: connected · primary node and cluster coordinator · last heartbeat 12/14/2026 19:55:10 UTC · 0 active threads · queued 0 / 0 KB · started 12/14/2026 19:01:12 UTC · id ${nifi.nodes[0]?.id}\n`
			+ '  - event 12/14/2026 19:01:48 UTC, info: Received first heartbeat from connecting node. Node connected.\n');
		expect(text).toContain('- “node-3:8080”: rejoining · weird role · ');
		expect(text).toContain(`  - event t1, warning: Line one line two ${'x'.repeat(282)}…\n  - event t2, warning: event 2\n  - event t3, warning: event 3\n\n## Thread pools`);
		expect(text).not.toContain('event 4');
		expect(text).toContain('## Thread pools\nTimer driven: at most 10 threads on each node\nEvent driven: at most 1 thread on each node');
		const system = text.split('## System\n')[1] ?? '';

		expect(system.split('\n').slice(0, 3).map(line => line.split(' · ').slice(0, 4).join(' · '))).toEqual([
			'- “node-1:8080”: heap 400.0 MB used of 1.0 GB (39 %) · load average 2.50 on 8 processors · 121 threads · up 1 d 8 h',
			'- “node-2:8080”: heap 300.0 MB used of 1.0 GB (29 %) · load average 1.50 on 8 processors · 120 threads · up 2 h 5 min',
			'- “node-3:8080”: heap 500.0 MB used of 1.0 GB (49 %) · load average 3.50 on 8 processors · 122 threads · up 2 d 14 h',
		]);
		expect(system).toContain('FlowFile 60 % full (60.0 GB of 100.0 GB)');
	});

	it('says what the NiFi user may not see, and shows the rest', async () => {
		const { nifi, read } = await setUp({ nodes: ['node-1'] });

		nifi.fail({ path: /^\/controller\//, status: 403, body: 'Unable to view the controller.' }, { path: /^\/system-diagnostics$/, status: 403, body: 'Unable to view system diagnostics.' });
		expect(await read('show_cluster')).toBe([
			'Whether this NiFi is a cluster could not be read: Unable to view the controller.',
			'## Thread pools\nCould not be read: Unable to view the controller.',
			'## System\nCould not be read: Unable to view system diagnostics.',
			SETTINGS_NOTE,
		].join('\n\n'));
	});

	it('passes on other failures', async () => {
		const { nifi, read } = await setUp();

		nifi.fail({ path: /^\/system-diagnostics$/, status: 500, body: 'Out of memory' });
		await expect(read('show_cluster')).rejects.toMatchObject({ name: 'NiFiError', message: 'Out of memory' });
	});

	it('says what it does not know', async () => {
		const { nifi, read } = await setUp();

		nifi.fail({ path: /^\/system-diagnostics$/, ...answer({ systemDiagnostics: { aggregateSnapshot: { maxHeapBytes: -1, processorLoadAverage: -1, uptime: 'a\nwhile', contentRepositoryStorageUsage: [{ identifier: 'x' }] } } }) });
		nifi.fail({ path: /^\/controller\/config$/, ...answer({}) });
		const text = await read('show_cluster');

		expect(text).toContain('- This NiFi: heap 0 B used, no fixed maximum · load average unknown on 0 processors · 0 threads · up a while · disks of the repositories: content “x” unknown');
		expect(text).toContain('Timer driven: unknown');
	});
});

describe('node_status_history', () => {
	it('gives the latest, lowest, highest and average value of the usual fields of a standalone NiFi, with units', async () => {
		const { cluster, read } = await setUp({ version: '1.28.0' });

		cluster.setNodeHistory([{
			heapUtilization: [30, 40, 35], processorLoadAverage: [980_000, 250_000, 760_000], totalThreads: [70, 72, 71],
			flowFileRepositoryUsedSpace: [GB, 2 * GB, 3 * GB], contentRepositoryUsedSpace: 67 * GB, openFileHandles: 3000,
		}], 3);
		expect(await read('node_status_history')).toBe([
			'Status history of this NiFi: 3 readings from 2026-12-14 19:53 to 2026-12-14 19:55 UTC, 2 min.',
			'| field | latest | lowest | highest | average |\n|---|---|---|---|---|\n'
			+ '| Heap Utilization (heapUtilization) | 35 % | 30 % | 40 % | 35 % |\n'
			+ '| Processor Load Average (processorLoadAverage) | 0.76 | 0.25 | 0.98 | 0.66 |\n'
			+ '| Number of total threads (totalThreads) | 71 | 70 | 72 | 71 |\n'
			+ '| Flow File Repository Used Space (flowFileRepositoryUsedSpace) | 3.0 GB | 1.0 GB | 3.0 GB | 2.0 GB |\n'
			+ '| Sum content Repository Used Space (contentRepositoryUsedSpace) | 67.0 GB | 67.0 GB | 67.0 GB | 67.0 GB |',
		].join('\n\n'));
	});

	it('takes fields by name or label, and names the fields there are for one that NiFi 2 does not have', async () => {
		const { cluster, read } = await setUp({ version: '2.2.0' });

		cluster.setNodeHistory([{ usedHeap: [100 * 1024 ** 2, 300 * 1024 ** 2], gc2Time: [500, 61_500] }], 2);
		const text = await read('node_status_history', { fields: ['used heap', 'G1 Old Generation Collection Time (milliseconds)', 'OPENFILEHANDLES'], node: 'node-1' });

		expect(text).toContain('This NiFi is not a cluster, so this is the history of the one NiFi.\n\nStatus history of this NiFi: 2 readings from 2026-12-14 19:54 to 2026-12-14 19:55 UTC, 1 min.');
		expect(text).toContain('| Used Heap (usedHeap) | 300.0 MB | 100.0 MB | 300.0 MB | 200.0 MB |');
		expect(text).toContain('| G1 Old Generation Collection Time (milliseconds) (gc2Time) | 1 min 1 s | 500 ms | 1 min 1 s | 31.0 s |');
		expect(text).toContain('| Open File Handles (openFileHandles) | no readings |  |  |  |');
		const refusal = read('node_status_history', { fields: ['eventDrivenThreads'] });

		await expect(refusal).rejects.toMatchObject({ name: 'ChangeError' });
		await expect(refusal).rejects.toThrow(/^The status history of this NiFi has no field “eventDrivenThreads”\. These are the fields it has: freeHeap \(Free Heap\), usedHeap \(Used Heap\), .*gc2CountDifference \(G1 Old Generation Collection Count \(5 mins\)\)\.$/);
	});

	it('shows each node of a cluster on its own, from the values of the nodes', async () => {
		const { nifi, cluster, read } = await setUp({ nodes: ['node-2', 'node-1'] });

		cluster.setNodeHistory([
			{ heapUtilization: [60, 70], processorLoadAverage: 1_500_000, totalThreads: 150 },
			{ heapUtilization: [40, 50], processorLoadAverage: 500_000, totalThreads: 100 },
		], 2);
		const text = await read('node_status_history', { fields: ['processorLoadAverage', 'heapUtilization'] });

		expect(text).toBe([
			'Status history of 2 nodes: 2 readings per node from 2026-12-14 19:54 to 2026-12-14 19:55 UTC, 1 min 1 s.',
			'| node | field | latest | lowest | highest | average |\n|---|---|---|---|---|---|\n'
			+ '| “node-1:8080” | Processor Load Average (processorLoadAverage) | 0.50 | 0.50 | 0.50 | 0.50 |\n'
			+ '| “node-1:8080” | Heap Utilization (heapUtilization) | 50 % | 40 % | 50 % | 45 % |\n'
			+ '| “node-2:8080” | Processor Load Average (processorLoadAverage) | 1.50 | 1.50 | 1.50 | 1.50 |\n'
			+ '| “node-2:8080” | Heap Utilization (heapUtilization) | 70 % | 60 % | 70 % | 65 % |',
		].join('\n\n'));
		expect(await read('node_status_history', { node: 'NODE-1:8080' })).toContain('Status history of 1 node: 2 readings per node');
		expect(await read('node_status_history', { node: nifi.nodes[0]?.id ?? '' })).toContain('| “node-2:8080” | Number of total threads (totalThreads) | 150 |');
		await expect(read('node_status_history', { node: 'node-9' })).rejects.toThrow('This cluster has no node “node-9”. Its nodes are “node-1:8080”, “node-2:8080”.');
	});

	it('says when NiFi has no readings yet', async () => {
		expect(await (await setUp({ nodes: ['node-1'] })).read('node_status_history')).toBe('NiFi has no status history yet. It takes a reading about every minute.');
		expect(await (await setUp()).read('node_status_history', { fields: ['anything'] })).toBe('NiFi has no status history yet. It takes a reading about every minute.');
	});

	it('shows durations NiFi marks as such, and rejects input the schema does not allow', async () => {
		const { nifi, read } = await setUp();

		nifi.fail({
			path: /^\/controller\/status\/history$/,
			...answer({ statusHistory: { fieldDescriptors: [{ field: 'wait', label: 'Wait', formatter: 'DURATION' }], aggregateSnapshots: [{ timestamp: 0, statusMetrics: { wait: 3 * HOUR } }] } }),
		});
		expect(await read('node_status_history', { fields: ['wait'] })).toContain('| Wait (wait) | 3 h | 3 h | 3 h | 3 h |');
		await expect(read('node_status_history', { fields: [] })).rejects.toThrow();
	});
});

describe('component_history_by_node', () => {
	it('gives the totals of the one node of a standalone NiFi', async () => {
		const { cluster, ids, read } = await setUp();

		cluster.setComponentHistory(ids.slowId, [{ inputCount: [100, 200], inputBytes: 102_400, outputCount: [90, 210], outputBytes: 2048, taskCount: 30, taskMillis: [500, 1500] }], 2);
		expect(await read('component_history_by_node', { component: 'Slow enrich' })).toBe([
			'This NiFi is not a cluster, so there is only one node. History of processor “Slow enrich” in NiFi Flow / Deliver: 2 readings from 2026-12-14 19:54 to 2026-12-14 19:55 UTC, 1 min. '
			+ 'Each reading covers the 5 minutes before it, so the numbers are averages per 5 minutes. Queued is what waited at the last reading, and in brackets the most at any reading.',
			'| FlowFiles in | bytes in | FlowFiles out | bytes out | tasks | task time |\n|---|---|---|---|---|---|\n| 150 | 100.0 KB | 150 | 2.0 KB | 30 | 1.0 s |',
		].join('\n\n'));
	});

	it('shows each node of a cluster, and which does the most and the least', async () => {
		const { cluster, ids, read } = await setUp({ nodes: ['node-1', 'node-2', 'node-3'] });

		cluster.setComponentHistory(ids.deliverId, [{ taskMillis: 90_000, queuedCount: [50, 5] }, { taskMillis: 2 * HOUR, queuedCount: 0 }], 2);
		const text = await read('component_history_by_node', { component: 'Deliver' });

		expect(text).toContain('History of process group “Deliver” in NiFi Flow by node: 2 readings per node from ');
		expect(text).toContain('| node | FlowFiles in | bytes in | FlowFiles out | bytes out | queued now (most) | task time |');
		expect(text).toContain('| “node-1:8080” | 0 | 0 B | 0 | 0 B | 5 (50) | 1 min 30 s |');
		expect(text).toContain('| “node-2:8080” | 0 | 0 B | 0 | 0 B | 0 (0) | 2 h |');
		expect(text).toContain('| “node-3:8080” | no readings | no readings | no readings | no readings | no readings | no readings |');
		expect(text).toContain('| all nodes | 0 | 0 B | 0 | 0 B | 5 (50) | 2 h 1 min |');
		expect(text).toMatch(/\n\nShare of the task time: “node-1:8080” 1 %, “node-2:8080” 99 %, “node-3:8080” 0 %\. “node-2:8080” does the most, “node-3:8080” the least\.$/);
	});

	it('finds connections by id, name or group and name, and names them by their ends', async () => {
		const { nifi, cluster, ids, read } = await setUp({ nodes: ['node-1', 'node-2'] });
		const unnamed = [...nifi.flow.connections.values()].find(connection => connection.sourceId === ids.generateId)?.id ?? '';

		cluster.setComponentHistory(unnamed, [{ outputCount: 10, queuedBytes: [2048, 1024] }, { outputCount: 11 }], 2);
		const text = await read('component_history_by_node', { component: unnamed });

		expect(text).toContain('History of connection from “Generate orders” to “Tag order” by node');
		expect(text).toContain('| queued now (most) | queued bytes now (most) |');
		expect(text).toContain('| “node-1:8080” | 0 | 0 B | 10 | 0 B | 0 (0) | 1.0 KB (2.0 KB) |');
		expect(text).toMatch(/Share of the FlowFiles taken from the queue: “node-1:8080” 48 %, “node-2:8080” 52 %\. The nodes share the work evenly\.$/);
		cluster.setComponentHistory(ids.toSlowId, [{ outputCount: 0 }, { outputCount: 0 }], 1);
		expect(await read('component_history_by_node', { component: 'to enrich' })).toMatch(/^History of connection “to enrich” from “in” to “Slow enrich” by node: 1 reading per node from .*, 1\.5 s\. .*None of the nodes had any FlowFiles taken from the queue in this time\.$/s);
		expect(await read('component_history_by_node', { component: 'deliver / TO ENRICH' })).toContain('History of connection “to enrich”');
		expect(await read('component_history_by_node', { component: 'orders' })).toBe('NiFi has no history for connection “orders” from “orders” to “in” yet.');
	});

	it('asks which one is meant, and says when nothing fits', async () => {
		const { nifi, ids, read } = await setUp();

		for (const groupId of [ids.ingestId, ids.billingId]) nifi.flow.addConnection({ sourceId: ids.tickId, destinationId: ids.failingId, groupId, name: 'retry' });

		await expect(read('component_history_by_node', { component: 'retry' })).rejects.toThrow(/^“retry” matches several connections\. .*\n- connection in “Ingest”, id .*\n- connection in “Billing”, id /s);
		const missing = read('component_history_by_node', { component: 'Deliver / nothing' });

		await expect(missing).rejects.toMatchObject({ name: 'ChangeError' });
		await expect(missing).rejects.toThrow(/^There is no .*“Deliver \/ nothing”.*\nNo connection has this name or id either\.$/s);
		nifi.flow.addProcessor({ name: 'Slow enrich' });
		await expect(read('component_history_by_node', { component: 'Slow enrich' })).rejects.toThrow(/matches several components/);
	});

	it('names a connection NiFi says nothing about plainly, and passes on failures of NiFi', async () => {
		const { nifi, ids, read } = await setUp();

		nifi.fail({ path: /\/status\/history$/, ...answer({ statusHistory: { aggregateSnapshots: [{ timestamp: 0, statusMetrics: { outputCount: 4 } }] } }) });
		expect(await read('component_history_by_node', { component: ids.betweenId })).toContain('History of connection “orders”: 1 reading from 1970-01-01 00:00');
		nifi.fail({ path: /\/status\/history$/, ...answer({ statusHistory: { aggregateSnapshots: [{ timestamp: 0 }] } }) });
		const unnamed = [...nifi.flow.connections.values()].find(connection => connection.sourceId === ids.tickId)?.id ?? '';

		expect(await read('component_history_by_node', { component: unnamed })).toContain('History of connection: 1 reading');
		nifi.fail({ path: /\/status\/history$/, status: 403, body: 'Unable to view Processor.' });
		await expect(read('component_history_by_node', { component: 'Slow enrich' })).rejects.toMatchObject({ name: 'NiFiError', kind: 'forbidden' });
	});
});

describe('the cluster tools through the model', () => {
	it('answer a question about the nodes without a change, also when changes are not allowed', async () => {
		const { vllm, ai, inputFor } = await setUpCall(resources, {}, [lookUp({ name: 'show_cluster' }), lookUp({ name: 'show_cluster' })]);
		const cluster = createFakeCluster();
		const nifi = await startFakeNiFiPlus(resources, { login: LOGIN, nodes: ['node-1', 'node-2'], routes: [cluster.routes] });
		const reply = await ai.ask(inputFor(nifi, { request: 'Are all cluster nodes connected?' }));

		expect(reply.isError).toBe(false);
		expect(reply.text).toMatch(/^Found: A cluster of 2 nodes, 2 connected\./);
		expect(reply.text).toMatch(/\n\nNothing was changed in NiFi\.$/);
		expect(toolsOffered(vllm.requests[0])).toEqual(expect.arrayContaining(['show_cluster', 'node_status_history', 'component_history_by_node']));
		expect(toolResults(vllm.requests[1])[0]).toContain(SETTINGS_NOTE);
		expect(nifi.changes).toEqual([]);
	});
});
