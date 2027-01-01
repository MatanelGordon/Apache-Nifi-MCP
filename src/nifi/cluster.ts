import { NiFiError, type NiFiClient, type RequestOptions } from 'nifi-analyzer';

/**
 * What NiFi says about its cluster and the computers it runs on. Only reads: cluster settings
 * such as the size of the thread pools are changed in NiFi itself.
 */

export interface NodeRef { readonly id: string; readonly address: string; readonly apiPort: number }
export interface NodeEvent { readonly time: string; readonly category: string; readonly message: string }

export interface ClusterNode extends NodeRef {
	/** Such as CONNECTED, DISCONNECTED or OFFLOADING. */
	readonly status: string;
	readonly heartbeat: string | null;
	/** Such as `Primary Node` and `Cluster Coordinator`. */
	readonly roles: readonly string[];
	readonly activeThreads: number;
	/** As NiFi writes it: `12 / 3.4 MB`. */
	readonly queued: string;
	/** Newest first. */
	readonly events: readonly NodeEvent[];
	readonly startedAt: string | null;
}

/** The most threads each node may use. Null where this NiFi has no such pool or the user may not see it. */
export interface ThreadPools { readonly timerDriven: number | null; readonly eventDriven: number | null }

export interface Repository {
	readonly kind: 'FlowFile' | 'content' | 'provenance';
	/** Content and provenance can have several, each with a name. */
	readonly name: string | null;
	readonly usedBytes: number;
	readonly totalBytes: number;
}

export interface SystemSnapshot {
	readonly heapUsedBytes: number;
	/** Null when the heap has no fixed maximum. */
	readonly heapMaxBytes: number | null;
	readonly processors: number;
	/** Null when the operating system does not tell. */
	readonly loadAverage: number | null;
	readonly threads: number;
	/** As NiFi writes it: `36:12:01.123`. */
	readonly uptime: string;
	readonly repositories: readonly Repository[];
}

export interface SystemDiagnostics {
	readonly total: SystemSnapshot;
	/** Empty on a standalone NiFi. */
	readonly nodes: readonly (NodeRef & { readonly snapshot: SystemSnapshot })[];
}

/** One measure of a status history, as NiFi describes it. */
export interface MetricField {
	readonly field: string;
	readonly label: string;
	/** DATA_SIZE, COUNT, DURATION (milliseconds) or FRACTION (millionths). */
	readonly formatter: string;
}

export interface Reading { readonly timestamp: number; readonly metrics: Readonly<Record<string, number>> }

export interface MetricHistory {
	readonly fields: readonly MetricField[];
	/** Such as `Name`, `Source Name` and `Destination Name`, as NiFi gives them. */
	readonly details: Readonly<Record<string, string>>;
	/** Oldest first. On a cluster, all nodes together. */
	readonly total: readonly Reading[];
	/** Empty on a standalone NiFi. */
	readonly nodes: readonly (NodeRef & { readonly readings: readonly Reading[] })[];
}

/** The components NiFi keeps a status history for, by the word in their address. */
export type HistoryKind = 'processors' | 'process-groups' | 'connections';

type ReadOptions = Pick<RequestOptions, 'signal'>;
type Json = Readonly<Record<string, unknown>>;

/** The nodes of the cluster, or null on a standalone NiFi, which does not know this address. */
export async function getClusterNodes(client: NiFiClient, options?: ReadOptions): Promise<ClusterNode[] | null> {
	try {
		const answer = await client.get<unknown>('/controller/cluster', options);

		return objects(objectOr(objectOr(answer)?.cluster)?.nodes).map(toClusterNode);
	} catch (error) {
		if (error instanceof NiFiError && error.kind === 'not-found') return null;

		throw error;
	}
}

export async function getThreadPools(client: NiFiClient, options?: ReadOptions): Promise<ThreadPools> {
	const config = objectOr(objectOr(await client.get<unknown>('/controller/config', options))?.component);

	// NiFi 2 has no event driven pool.
	return { timerDriven: numberOr(config?.maxTimerDrivenThreadCount, null), eventDriven: numberOr(config?.maxEventDrivenThreadCount, null) };
}

export async function getSystemDiagnostics(client: NiFiClient, options?: ReadOptions): Promise<SystemDiagnostics> {
	const answer = await client.get<unknown>('/system-diagnostics', { ...options, query: { nodewise: true } });
	const diagnostics = objectOr(objectOr(answer)?.systemDiagnostics);

	return {
		total: toSystemSnapshot(objectOr(diagnostics?.aggregateSnapshot)),
		nodes: objects(diagnostics?.nodeSnapshots).map(node => ({ ...toNodeRef(node), snapshot: toSystemSnapshot(objectOr(node.snapshot)) })),
	};
}

/** Memory, load, threads and repositories of each node over the time NiFi keeps them. */
export async function getNodeStatusHistory(client: NiFiClient, options?: ReadOptions): Promise<MetricHistory> {
	return toMetricHistory(await client.get<unknown>('/controller/status/history', options));
}

/** Throughput of one processor, process group or connection over the time NiFi keeps it. */
export async function getComponentHistory(client: NiFiClient, kind: HistoryKind, id: string, options?: ReadOptions): Promise<MetricHistory> {
	return toMetricHistory(await client.get<unknown>(`/flow/${kind}/${encodeURIComponent(id)}/status/history`, options));
}

function toClusterNode(node: Json): ClusterNode {
	return {
		...toNodeRef(node),
		status: textOr(node.status, 'UNKNOWN'),
		heartbeat: textOr(node.heartbeat, null),
		roles: Array.isArray(node.roles) ? node.roles.filter(role => typeof role === 'string') : [],
		activeThreads: numberOr(node.activeThreadCount, 0),
		queued: textOr(node.queued, 'unknown'),
		events: objects(node.events).map(event => ({ time: textOr(event.timestamp, ''), category: textOr(event.category, 'INFO'), message: textOr(event.message, '') })),
		startedAt: textOr(node.nodeStartTime, null),
	};
}

function toNodeRef(node: Json): NodeRef {
	return { id: textOr(node.nodeId, ''), address: textOr(node.address, 'unknown'), apiPort: numberOr(node.apiPort, 0) };
}

function toSystemSnapshot(snapshot: Json | undefined): SystemSnapshot {
	const heapMax = numberOr(snapshot?.maxHeapBytes, -1);
	const load = numberOr(snapshot?.processorLoadAverage, -1);
	const repository = (kind: Repository['kind'], usage: Json, named: boolean): Repository => ({
		kind, name: named ? textOr(usage.identifier, null) : null, usedBytes: numberOr(usage.usedSpaceBytes, 0), totalBytes: numberOr(usage.totalSpaceBytes, 0),
	});
	const flowFiles = objectOr(snapshot?.flowFileRepositoryStorageUsage);

	return {
		heapUsedBytes: numberOr(snapshot?.usedHeapBytes, 0),
		heapMaxBytes: heapMax > 0 ? heapMax : null,
		processors: numberOr(snapshot?.availableProcessors, 0),
		loadAverage: load >= 0 ? load : null,
		threads: numberOr(snapshot?.totalThreads, 0),
		uptime: textOr(snapshot?.uptime, 'unknown'),
		repositories: [
			...(flowFiles ? [repository('FlowFile', flowFiles, false)] : []),
			...objects(snapshot?.contentRepositoryStorageUsage).map(usage => repository('content', usage, true)),
			...objects(snapshot?.provenanceRepositoryStorageUsage).map(usage => repository('provenance', usage, true)),
		],
	};
}

function toMetricHistory(answer: unknown): MetricHistory {
	const history = objectOr(objectOr(answer)?.statusHistory);
	const details = Object.entries(objectOr(history?.componentDetails) ?? {}).flatMap(([key, value]) => typeof value === 'string' ? [[key, value] as const] : []);

	return {
		fields: objects(history?.fieldDescriptors).flatMap(descriptor => {
			const field = textOr(descriptor.field, '');

			return field ? [{ field, label: textOr(descriptor.label, field), formatter: textOr(descriptor.formatter, 'COUNT') }] : [];
		}),
		details: Object.fromEntries(details),
		total: toReadings(history?.aggregateSnapshots),
		nodes: objects(history?.nodeSnapshots).map(node => ({ ...toNodeRef(node), readings: toReadings(node.statusSnapshots) })),
	};
}

function toReadings(snapshots: unknown): Reading[] {
	return objects(snapshots)
		.flatMap(snapshot => {
			const timestamp = numberOr(snapshot.timestamp, null);
			const metrics = Object.entries(objectOr(snapshot.statusMetrics) ?? {}).flatMap(([name, value]) => isNumber(value) ? [[name, value] as const] : []);

			return timestamp === null ? [] : [{ timestamp, metrics: Object.fromEntries(metrics) }];
		})
		.sort((a, b) => a.timestamp - b.timestamp);
}

function objectOr(value: unknown): Json | undefined {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The preceding checks establish a non-array object and keep its values unknown.
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined;
}

function objects(value: unknown): Json[] {
	return Array.isArray(value) ? value.flatMap((item: unknown): Json[] => {
		const object = objectOr(item);

		return object ? [object] : [];
	}) : [];
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function numberOr<T>(value: unknown, fallback: T): number | T {
	return isNumber(value) ? value : fallback;
}

function textOr<T>(value: unknown, fallback: T): string | T {
	return typeof value === 'string' ? value : fallback;
}
