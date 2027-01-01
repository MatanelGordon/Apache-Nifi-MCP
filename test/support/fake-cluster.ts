/**
 * The cluster endpoints of NiFi, for the fake NiFi: the nodes, the controller settings, system
 * diagnostics and the status histories of nodes and components, shaped as NiFi 1.28 and 2.2 answer them.
 *
 * Rules of NiFi that matter here: a standalone NiFi answers 404 for the nodes, has no node snapshots
 * anywhere, NiFi 2 has no event driven thread pool and one more garbage collector, and the load
 * average that a cluster gives for all nodes together is really the heap utilization.
 */
import { SAMPLE_NOW } from '../../nifi-analyzer/test/support/sample-flow.js';
import { HttpReply, json, type FakeNiFi, type RouteSet } from './fake-nifi-plus.js';

/** A value for every reading, or one for all of them. */
export type Metrics = Readonly<Record<string, number | readonly number[]>>;
type Dto = Readonly<Record<string, unknown>>;
type Node = FakeNiFi['nodes'][number];

export interface FakeClusterOptions {
	/** The same as the fake NiFi's. */
	readonly version?: string;
}

const MINUTE_MS = 60_000;
const MB = 1024 * 1024;
const GB = 1024 * MB;
const STANDALONE = 'Only a node connected to a cluster can process the request.';
const TIME_IN_NIFI = '12/14/2026 19:55:10 UTC';

const PROCESSOR_FIELDS = [
	['bytesRead', 'Bytes Read (5 mins)', 'DATA_SIZE'], ['bytesWritten', 'Bytes Written (5 mins)', 'DATA_SIZE'], ['bytesTransferred', 'Bytes Transferred (5 mins)', 'DATA_SIZE'],
	['inputBytes', 'Bytes In (5 mins)', 'DATA_SIZE'], ['inputCount', 'FlowFiles In (5 mins)', 'COUNT'], ['outputBytes', 'Bytes Out (5 mins)', 'DATA_SIZE'],
	['outputCount', 'FlowFiles Out (5 mins)', 'COUNT'], ['taskCount', 'Tasks (5 mins)', 'COUNT'], ['taskMillis', 'Total Task Duration (5 mins)', 'DURATION'],
	['taskNanos', 'Total Task Time (nanos)', 'COUNT'], ['flowFilesRemoved', 'FlowFiles Removed (5 mins)', 'COUNT'],
	['averageLineageDuration', 'Average Lineage Duration (5 mins)', 'DURATION'], ['averageTaskNanos', 'Average Task Duration (nanoseconds)', 'COUNT'],
] as const;
const GROUP_FIELDS = [
	['bytesRead', 'Bytes Read (5 mins)', 'DATA_SIZE'], ['bytesWritten', 'Bytes Written (5 mins)', 'DATA_SIZE'], ['bytesTransferred', 'Bytes Transferred (5 mins)', 'DATA_SIZE'],
	['inputBytes', 'Bytes In (5 mins)', 'DATA_SIZE'], ['inputCount', 'FlowFiles In (5 mins)', 'COUNT'], ['outputBytes', 'Bytes Out (5 mins)', 'DATA_SIZE'],
	['outputCount', 'FlowFiles Out (5 mins)', 'COUNT'], ['queuedBytes', 'Queued Bytes', 'DATA_SIZE'], ['queuedCount', 'Queued Count', 'COUNT'],
	['taskMillis', 'Total Task Duration (5 mins)', 'DURATION'],
] as const;
const CONNECTION_FIELDS = [
	['inputBytes', 'Bytes In (5 mins)', 'DATA_SIZE'], ['inputCount', 'FlowFiles In (5 mins)', 'COUNT'], ['outputBytes', 'Bytes Out (5 mins)', 'DATA_SIZE'],
	['outputCount', 'FlowFiles Out (5 mins)', 'COUNT'], ['queuedBytes', 'Queued Bytes', 'DATA_SIZE'], ['queuedCount', 'Queued Count', 'COUNT'],
	['totalQueuedDuration', 'Total Queued Duration (millis)', 'COUNT'], ['maxQueuedDuration', 'Max Queued Duration (hr:min:sec)', 'DURATION'],
	['averageQueuedDuration', 'Average Queued Duration (hr:min:sec)', 'DURATION'],
] as const;

/** The fields of the node status history, which differ between NiFi 1 and 2. */
function nodeFields(isNiFi1: boolean): readonly (readonly [string, string, string])[] {
	const collectors = isNiFi1 ? ['G1 Young Generation', 'G1 Old Generation'] : ['G1 Young Generation', 'G1 Concurrent GC', 'G1 Old Generation'];

	return [
		['freeHeap', 'Free Heap', 'DATA_SIZE'], ['usedHeap', 'Used Heap', 'DATA_SIZE'], ['heapUtilization', 'Heap Utilization', 'COUNT'],
		['freeNonHeap', 'Free Non Heap', 'DATA_SIZE'], ['usedNonHeap', 'Used Non Heap', 'DATA_SIZE'], ['openFileHandles', 'Open File Handles', 'COUNT'],
		['processorLoadAverage', 'Processor Load Average', 'FRACTION'], ['totalThreads', 'Number of total threads', 'COUNT'],
		...(isNiFi1 ? [['eventDrivenThreads', 'Number of event driven threads', 'COUNT'] as const] : []),
		['timeDrivenThreads', 'Number of time driven threads', 'COUNT'],
		['flowFileRepositoryFreeSpace', 'Flow File Repository Free Space', 'DATA_SIZE'], ['flowFileRepositoryUsedSpace', 'Flow File Repository Used Space', 'DATA_SIZE'],
		['contentRepositoryFreeSpace', 'Sum content Repository Free Space', 'DATA_SIZE'], ['contentRepositoryUsedSpace', 'Sum content Repository Used Space', 'DATA_SIZE'],
		['provenanceRepositoryFreeSpace', 'Sum provenance Repository Free Space', 'DATA_SIZE'], ['provenanceRepositoryUsedSpace', 'Sum provenance Repository Used Space', 'DATA_SIZE'],
		['contentStorage0Free', 'Content Repository (default) Free Space', 'DATA_SIZE'], ['contentStorage0Used', 'Content Repository (default) Used Space', 'DATA_SIZE'],
		['provenanceStorage0Free', 'Provenance Repository (default) Free Space', 'DATA_SIZE'], ['provenanceStorage0Used', 'Provenance Repository (default) Used Space', 'DATA_SIZE'],
		...collectors.flatMap((name, i) => [
			[`gc${i}Time`, `${name} Collection Time (milliseconds)`, 'COUNT'], [`gc${i}Count`, `${name} Collection Count`, 'COUNT'],
			[`gc${i}TimeDifference`, `${name} Collection Time (5 mins, in milliseconds)`, 'COUNT'], [`gc${i}CountDifference`, `${name} Collection Count (5 mins)`, 'COUNT'],
		] as const),
	];
}

const descriptors = (fields: readonly (readonly [string, string, string])[]): Dto[] =>
	fields.map(([field, label, formatter]) => ({ field, label, description: `About ${label}.`, formatter }));

/** Readings a minute apart, the last one at SAMPLE_NOW. Nodes measure a moment apart, as real ones do. */
function snapshots(metrics: Metrics, readings: number, offsetMs = 0): Dto[] {
	return Array.from({ length: readings }, (_, k) => ({
		timestamp: SAMPLE_NOW - (readings - 1 - k) * MINUTE_MS + offsetMs,
		statusMetrics: Object.fromEntries(Object.entries(metrics).map(([name, value]) => [name, typeof value === 'number' ? value : value[k] ?? 0])),
	}));
}

/** What NiFi shows for all nodes together: sums, but averages for percentages. */
function together(perNode: readonly Metrics[], readings: number, averaged: ReadonlySet<string>): Metrics {
	const names = [...new Set(perNode.flatMap(metrics => Object.keys(metrics)))];
	const at = (metrics: Metrics, name: string, k: number): number => {
		const value = metrics[name] ?? 0;

		return typeof value === 'number' ? value : value[k] ?? 0;
	};

	return Object.fromEntries(names.map(name => [name, Array.from({ length: readings }, (_, k) => {
		const total = perNode.reduce((sum, metrics) => sum + at(metrics, name, k), 0);

		return averaged.has(name) ? Math.round(total / perNode.length) : total;
	})]));
}

function systemSnapshot(i: number, version: string): Dto {
	const usedHeap = (300 + 100 * i) * MB;
	const repository = (identifier?: string): Dto => ({
		...(identifier && { identifier }), freeSpace: '30 GB', totalSpace: '100 GB', usedSpace: `${70 - 10 * i} GB`,
		freeSpaceBytes: (30 + 10 * i) * GB, totalSpaceBytes: 100 * GB, usedSpaceBytes: (70 - 10 * i) * GB, utilization: `${70 - 10 * i}.0%`,
	});

	return {
		usedHeap: `${300 + 100 * i} MB`, usedHeapBytes: usedHeap, maxHeap: '1 GB', maxHeapBytes: GB, totalHeapBytes: 512 * MB, heapUtilization: `${Math.round(usedHeap / GB * 100)}.0%`,
		availableProcessors: 8, processorLoadAverage: 1.5 + i, totalThreads: 120 + i, daemonThreads: 50, uptime: `${String(2 + 30 * i).padStart(2, '0')}:05:09.326`,
		flowFileRepositoryStorageUsage: repository(), contentRepositoryStorageUsage: [repository('default')], provenanceRepositoryStorageUsage: [repository('default')],
		garbageCollection: [{ name: 'G1 Young Generation', collectionCount: 43, collectionTime: '00:00:03.543', collectionMillis: 3543 }],
		statsLastRefreshed: '19:55:10 UTC', versionInfo: { niFiVersion: version },
	};
}

export function createFakeCluster(options: FakeClusterOptions = {}) {
	const version = options.version ?? '1.28.0';
	// oxlint-disable-next-line unicorn/prefer-number-coercion -- parseInt reads the major version from a dotted version string.
	const isNiFi1 = Number.parseInt(version, 10) === 1;
	let nodeChanges: ReadonlyMap<string, Dto> = new Map();
	let nodeHistory: { readonly perNode: readonly Metrics[]; readonly readings: number } | null = null;
	let componentHistories: ReadonlyMap<string, { readonly perNode: readonly Metrics[]; readonly readings: number }> = new Map();

	function nodeDto(node: Node, i: number): Dto {
		return {
			nodeId: node.id, address: node.address, apiPort: node.apiPort, status: 'CONNECTED', heartbeat: TIME_IN_NIFI,
			roles: i === 0 ? ['Primary Node', 'Cluster Coordinator'] : [], activeThreadCount: i, queued: `${i * 10} / ${i * 10} KB`,
			events: [
				{ timestamp: '12/14/2026 19:01:48 UTC', category: 'INFO', message: 'Received first heartbeat from connecting node. Node connected.' },
				{ timestamp: '12/14/2026 19:01:46 UTC', category: 'INFO', message: 'Connection requested from existing node. Setting status to connecting.' },
			],
			nodeStartTime: '12/14/2026 19:01:12 UTC',
			...nodeChanges.get(node.address),
		};
	}

	/** On a cluster one entry per node, with the history of all nodes together too; on a standalone NiFi only that. */
	function history(nifi: FakeNiFi, fields: readonly (readonly [string, string, string])[], details: Dto, kept: typeof nodeHistory, averaged: ReadonlySet<string>, fixTotal: (total: Metrics) => Metrics = total => total): Dto {
		const perNode = kept?.perNode ?? [];
		const readings = kept?.readings ?? 0;
		const isCluster = nifi.nodes.length > 0;
		const total = isCluster ? fixTotal(together(perNode, readings, averaged)) : perNode[0] ?? {};

		return {
			statusHistory: {
				generated: '19:55:10 UTC', componentDetails: details, fieldDescriptors: descriptors(fields),
				aggregateSnapshots: kept ? snapshots(total, readings) : [],
				...(isCluster && {
					nodeSnapshots: nifi.nodes.map((node, i) => ({
						nodeId: node.id, address: node.address, apiPort: node.apiPort,
						statusSnapshots: kept && perNode[i] ? snapshots(perNode[i], readings, i * 1500) : [],
					})),
				}),
			},
			canRead: true,
		};
	}

	function componentDetails(nifi: FakeNiFi, kind: string, id: string): readonly [Dto, readonly (readonly [string, string, string])[]] {
		const { flow } = nifi;

		if (kind === 'processors') {
			const processor = flow.find(flow.processors, id, 'processor');

			if (!processor.readable) throw new HttpReply(403, `Unable to view Processor with ID ${id}. Contact the system administrator.`);

			return [{ Id: id, 'Group Id': processor.groupId, Name: processor.name, Type: processor.type.split('.').at(-1) }, PROCESSOR_FIELDS];
		}

		if (kind === 'process-groups') {
			const group = flow.find(flow.groups, id, 'process group');

			return [{ Id: id, Name: group.name, ...(group.groupId && { 'Group Id': group.groupId }) }, GROUP_FIELDS];
		}

		const connection = flow.find(flow.connections, id, 'connection');
		const ends = { 'Source Name': flow.endOf(connection.sourceId)?.name, 'Destination Name': flow.endOf(connection.destinationId)?.name };

		return [{ Id: id, 'Group Id': connection.groupId, Name: connection.name, ...ends }, CONNECTION_FIELDS];
	}

	const routes: RouteSet = nifi => [
		{
			method: 'GET', path: /^\/controller\/cluster$/,
			reply: () => {
				if (nifi.nodes.length === 0) throw new HttpReply(404, STANDALONE);

				return json({ cluster: { nodes: nifi.nodes.map(nodeDto), generated: '19:55:10 UTC' } });
			},
		},
		{
			method: 'GET', path: /^\/controller\/config$/,
			reply: () => json({
				revision: { version: 0 }, permissions: { canRead: true, canWrite: true },
				component: { maxTimerDrivenThreadCount: 10, ...(isNiFi1 && { maxEventDrivenThreadCount: 1 }) },
			}),
		},
		{
			method: 'GET', path: /^\/system-diagnostics$/,
			reply: request => {
				const isNodewise = request.query.nodewise === 'true' && nifi.nodes.length > 0;
				const aggregate = nifi.nodes.length > 1
					? { ...systemSnapshot(0, version), usedHeapBytes: nifi.nodes.reduce((sum, _, i) => sum + (300 + 100 * i) * MB, 0), maxHeapBytes: nifi.nodes.length * GB }
					: systemSnapshot(0, version);

				return json({
					systemDiagnostics: {
						aggregateSnapshot: aggregate,
						...(isNodewise && { nodeSnapshots: nifi.nodes.map((node, i) => ({ nodeId: node.id, address: node.address, apiPort: node.apiPort, snapshot: systemSnapshot(i, version) })) }),
					},
				});
			},
		},
		{
			method: 'GET', path: /^\/controller\/status\/history$/,
			// NiFi's sum over the nodes puts the heap utilization where the load average belongs.
			reply: () => json(history(nifi, nodeFields(isNiFi1), {}, nodeHistory, new Set(['heapUtilization']), total => ({ ...total, processorLoadAverage: total.heapUtilization ?? 0 }))),
		},
		{
			method: 'GET', path: /^\/flow\/(processors|process-groups|connections)\/([^/]+)\/status\/history$/,
			reply: (_, kind = '', id = '') => {
				const [details, fields] = componentDetails(nifi, kind, id);

				return json(history(nifi, fields, details, componentHistories.get(id) ?? null, new Set()));
			},
		},
	];

	return {
		routes,
		/** Changes the answer for one node, by its address. Anything can be given, also what NiFi would not send. */
		setNode: (address: string, change: Dto): void => { nodeChanges = new Map([...nodeChanges, [address, { ...nodeChanges.get(address), ...change }]]); },
		/** One entry per node, or one for a standalone NiFi. */
		setNodeHistory: (perNode: readonly Metrics[], readings = 10): void => { nodeHistory = { perNode, readings }; },
		setComponentHistory: (id: string, perNode: readonly Metrics[], readings = 10): void => {
			componentHistories = new Map([...componentHistories, [id, { perNode, readings }]]);
		},
	};
}
