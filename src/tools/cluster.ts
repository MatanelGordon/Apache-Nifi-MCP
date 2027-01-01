import { NiFiError, searchFlow, type NiFiClient, type SearchHit } from 'nifi-analyzer';
import { z } from 'zod';
import { defineTool, type AgentTool, type ToolContext } from '../agent/tool.js';
import { ChangeError, describe as describeComponent, findComponent, NOT_FOUND, quoteName, singleLine } from '../changes/resolve.js';
import { componentReference } from '../changes/steps.js';
import {
	getClusterNodes, getComponentHistory, getNodeStatusHistory, getSystemDiagnostics, getThreadPools,
	type ClusterNode, type HistoryKind, type MetricField, type NodeRef, type Reading, type SystemDiagnostics, type SystemSnapshot, type ThreadPools,
} from '../nifi/cluster.js';
import { bytes, table } from './format.js';

/** What node_status_history shows when no fields are asked for. */
const DEFAULT_FIELDS: readonly string[] = ['heapUtilization', 'processorLoadAverage', 'totalThreads', 'contentRepositoryUsedSpace', 'flowFileRepositoryUsedSpace'];
const MAX_EVENTS = 3;
const MAX_EVENT_LENGTH = 300;
/** NiFi gives fractions, such as the load average in a status history, in millionths. */
const FRACTION = 1_000_000;
/** Shares of the work closer together than this, in percentage points, count as even. */
const EVEN_SHARES = 5;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SETTINGS_NOTE = 'The thread pools and other cluster settings can only be changed in NiFi itself, not through these tools.';
const READING_NOTE = 'Each reading covers the 5 minutes before it, so the numbers are averages per 5 minutes. Queued is what waited at the last reading, and in brackets the most at any reading.';
const STATUS_WORDS: Readonly<Record<string, string>> = {
	CONNECTED: 'connected',
	CONNECTING: 'connecting, it is joining the cluster',
	DISCONNECTING: 'disconnecting',
	DISCONNECTED: 'disconnected, it does no work for the cluster',
	OFFLOADING: 'offloading, it hands its FlowFiles to the other nodes',
	OFFLOADED: 'offloaded, its FlowFiles were moved to the other nodes',
};

type NodeReadings = NodeRef & { readonly readings: readonly Reading[] };
interface Series { readonly label: string; readonly readings: readonly Reading[] }
interface Target { readonly kind: HistoryKind; readonly id: string; readonly title: (details: Readonly<Record<string, string>>) => string }
interface Column { readonly title: string; readonly field: string; readonly show: (value: number) => string; readonly isGauge?: boolean }
interface Work { readonly field: string; readonly words: string }

const IN: readonly Column[] = [{ title: 'FlowFiles in', field: 'inputCount', show: count }, { title: 'bytes in', field: 'inputBytes', show: size }];
const OUT: readonly Column[] = [{ title: 'FlowFiles out', field: 'outputCount', show: count }, { title: 'bytes out', field: 'outputBytes', show: size }];
const QUEUED: Column = { title: 'queued now (most)', field: 'queuedCount', show: count, isGauge: true };
const TASK_TIME: Column = { title: 'task time', field: 'taskMillis', show: duration };
/** The numbers that matter for each kind of component. Fields of the status history of NiFi 1 and 2 alike. */
const KEY_NUMBERS: Readonly<Record<HistoryKind, readonly Column[]>> = {
	processors: [...IN, ...OUT, { title: 'tasks', field: 'taskCount', show: count }, TASK_TIME],
	'process-groups': [...IN, ...OUT, QUEUED, TASK_TIME],
	connections: [...IN, ...OUT, QUEUED, { title: 'queued bytes now (most)', field: 'queuedBytes', show: size, isGauge: true }],
};
/** What tells how much of the work a node does. */
const WORK: Readonly<Record<HistoryKind, Work>> = {
	processors: { field: 'taskMillis', words: 'task time' },
	'process-groups': { field: 'taskMillis', words: 'task time' },
	connections: { field: 'outputCount', words: 'FlowFiles taken from the queue' },
};

export const clusterTools: readonly AgentTool[] = [
	defineTool({
		name: 'show_cluster',
		description: 'Whether NiFi runs as a cluster, and how each node is: connected or not, primary node or coordinator, last heartbeat, active threads, queued FlowFiles, start time and latest events. '
			+ 'Also the thread pool sizes, and per node the heap, load average, threads, uptime and how full the disks of the repositories are. Use it for questions about nodes, memory, disk space or capacity.',
		input: {},
		changesNiFi: false,
		run: (_args, context) => showCluster(context),
	}),
	defineTool({
		name: 'node_status_history',
		description: 'How memory, load, threads and repository space of each node changed over the time NiFi keeps, usually a reading a minute: the latest, lowest, highest and average value of each field. '
			+ 'Without fields it shows heap utilization, processor load average, total threads and the used space of the content and FlowFile repositories.',
		input: {
			fields: z.array(z.string().trim().min(1).max(100)).min(1).max(20).optional()
				.describe('Field names such as usedHeap, heapUtilization, processorLoadAverage, totalThreads, openFileHandles, contentRepositoryFreeSpace. Leave it out for the usual ones. An unknown name gets a list of the names there are.'),
			node: z.string().trim().min(1).max(300).optional().describe('Only this cluster node: its address, address:port or id. Every node when left out.'),
		},
		changesNiFi: false,
		run: (args, context) => nodeStatusHistory(args, context),
	}),
	defineTool({
		name: 'component_history_by_node',
		description: 'How the work of one processor, process group or connection is spread over the cluster nodes: per node the FlowFiles and bytes in and out, queued FlowFiles, tasks and task time over the time NiFi keeps, '
			+ 'and which node does the most and the least. Use it to find a node that does too much or nothing.',
		input: { component: componentReference.describe('Processor, process group or connection: name, id, or path such as "Deliver / Slow enrich".') },
		changesNiFi: false,
		run: ({ component }, context) => componentHistoryByNode(component, context),
	}),
];

async function showCluster({ client, signal }: ToolContext): Promise<string> {
	const [nodes, pools, system] = await Promise.all([
		unlessForbidden(getClusterNodes(client, { signal })),
		unlessForbidden(getThreadPools(client, { signal })),
		unlessForbidden(getSystemDiagnostics(client, { signal })),
	]);

	return [nodeSection(nodes), poolSection(pools, Array.isArray(nodes)), systemSection(system), SETTINGS_NOTE].join('\n\n');
}

/** A NiFi user may be allowed to see some of these and not others. What is refused is said, and the rest still shown. */
async function unlessForbidden<T>(work: Promise<T>): Promise<T | NiFiError> {
	try {
		return await work;
	} catch (error) {
		if (error instanceof NiFiError && error.kind === 'forbidden') return error;

		throw error;
	}
}

function nodeSection(nodes: readonly ClusterNode[] | null | NiFiError): string {
	if (nodes instanceof NiFiError) return `Whether this NiFi is a cluster could not be read: ${nodes.message}`;

	if (nodes === null) return 'This NiFi is standalone, not a cluster.';

	const connected = nodes.filter(node => node.status === 'CONNECTED').length;
	const lines = sortByAddress(nodes).map(node => {
		const facts = [
			STATUS_WORDS[node.status] ?? singleLine(node.status).toLowerCase(),
			...(node.roles.length > 0 ? [node.roles.map(role => singleLine(role).toLowerCase()).join(' and ')] : []),
			`last heartbeat ${node.heartbeat === null ? 'never' : singleLine(node.heartbeat)}`,
			`${node.activeThreads} active ${plural(node.activeThreads, 'thread')}`,
			`queued ${singleLine(node.queued)}`,
			...(node.startedAt === null ? [] : [`started ${singleLine(node.startedAt)}`]),
			`id ${singleLine(node.id)}`,
		];
		const events = node.events.slice(0, MAX_EVENTS).map(event => `\n  - event ${singleLine(event.time)}, ${singleLine(event.category).toLowerCase()}: ${clip(event.message)}`);

		return `- ${nodeName(node)}: ${facts.join(' · ')}${events.join('')}`;
	});

	return `A cluster of ${nodes.length} ${plural(nodes.length, 'node')}, ${connected} connected.\n\n## Nodes\n${lines.join('\n')}`;
}

function poolSection(pools: ThreadPools | NiFiError, isCluster: boolean): string {
	if (pools instanceof NiFiError) return `## Thread pools\nCould not be read: ${pools.message}`;

	const pool = (name: string, threads: number | null): string =>
		`${name}: ${threads === null ? 'unknown' : `at most ${threads} ${plural(threads, 'thread')}`}${isCluster ? ' on each node' : ''}`;
	// NiFi 2 has no event driven pool.
	const lines = [pool('Timer driven', pools.timerDriven), ...(pools.eventDriven === null ? [] : [pool('Event driven', pools.eventDriven)])];

	return `## Thread pools\n${lines.join('\n')}`;
}

function systemSection(system: SystemDiagnostics | NiFiError): string {
	if (system instanceof NiFiError) return `## System\nCould not be read: ${system.message}`;

	const lines = system.nodes.length === 0
		? [`- This NiFi: ${systemLine(system.total)}`]
		: sortByAddress(system.nodes).map(node => `- ${nodeName(node)}: ${systemLine(node.snapshot)}`);

	return `## System\n${lines.join('\n')}`;
}

function systemLine(snapshot: SystemSnapshot): string {
	const { heapUsedBytes: used, heapMaxBytes: max, loadAverage, processors } = snapshot;
	const disks = snapshot.repositories.map(({ kind, name, usedBytes, totalBytes }) =>
		`${kind}${name === null ? '' : ` ${quoteName(name)}`} ${totalBytes > 0 ? `${percent(usedBytes, totalBytes)} full (${bytes(usedBytes)} of ${bytes(totalBytes)})` : 'unknown'}`);

	return [
		max === null ? `heap ${bytes(used)} used, no fixed maximum` : `heap ${bytes(used)} used of ${bytes(max)} (${percent(used, max)})`,
		`load average ${loadAverage === null ? 'unknown' : loadAverage.toFixed(2)} on ${processors} processors`,
		`${snapshot.threads} threads`,
		`up ${uptime(snapshot.uptime)}`,
		`disks of the repositories: ${disks.join(', ') || 'unknown'}`,
	].join(' · ');
}

async function nodeStatusHistory(args: { readonly fields?: readonly string[] | undefined; readonly node?: string | undefined }, { client, signal }: ToolContext): Promise<string> {
	const history = await getNodeStatusHistory(client, { signal });
	const isCluster = history.nodes.length > 0;
	const series = isCluster ? pickNodes(history.nodes, args.node) : [{ label: 'this NiFi', readings: history.total }];

	if (series.every(one => one.readings.length === 0)) return 'NiFi has no status history yet. It takes a reading about every minute.';

	const fields = pickFields(history.fields, args.fields);
	const rows = series.flatMap(one => fields.map(field => [...(isCluster ? [one.label] : []), ...statistics(field, one.readings)]));

	return [
		...(!isCluster && args.node ? ['This NiFi is not a cluster, so this is the history of the one NiFi.'] : []),
		`Status history of ${isCluster ? `${series.length} ${plural(series.length, 'node')}` : 'this NiFi'}: ${span(series, isCluster)}.`,
		table([...(isCluster ? ['node'] : []), 'field', 'latest', 'lowest', 'highest', 'average'], rows),
	].join('\n\n');
}

function pickNodes(nodes: readonly NodeReadings[], wanted: string | undefined): Series[] {
	const toSeries = (node: NodeReadings): Series => ({ label: nodeName(node), readings: node.readings });

	if (!wanted) return sortByAddress(nodes).map(toSeries);

	const chosen = nodes.filter(node => [node.id, node.address, `${node.address}:${node.apiPort}`].some(name => same(name, wanted)));

	if (chosen.length === 0) throw new ChangeError(`This cluster has no node ${quoteName(wanted)}. Its nodes are ${sortByAddress(nodes).map(nodeName).join(', ')}.`);

	return chosen.map(toSeries);
}

/** By the name NiFi gives a field or by its label, written in any case and with or without spaces. */
function pickFields(available: readonly MetricField[], wanted: readonly string[] | undefined): MetricField[] {
	if (!wanted) return available.filter(field => DEFAULT_FIELDS.includes(field.field));

	return wanted.map(name => {
		const found = available.find(field => squash(field.field) === squash(name) || squash(field.label) === squash(name));

		if (found) return found;

		const names = available.map(field => `${singleLine(field.field)} (${singleLine(field.label)})`).join(', ');

		throw new ChangeError(`The status history of this NiFi has no field ${quoteName(name)}. These are the fields it has: ${names}.`);
	});
}

function statistics(field: MetricField, readings: readonly Reading[]): string[] {
	const name = `${singleLine(field.label)} (${singleLine(field.field)})`;
	const values = readings.flatMap(reading => reading.metrics[field.field] ?? []);

	if (values.length === 0) return [name, 'no readings', '', '', ''];

	const show = unitOf(field);

	return [name, show(values.at(-1) as number), show(Math.min(...values)), show(Math.max(...values)), show(mean(values))];
}

/** Numbers with the unit NiFi means. */
function unitOf({ field, label, formatter }: MetricField): (value: number) => string {
	if (formatter === 'DATA_SIZE') return size;

	if (formatter === 'FRACTION') return value => (value / FRACTION).toFixed(2);

	// Garbage collection times are counts whose label says that they are milliseconds.
	if (formatter === 'DURATION' || /millis/i.test(label)) return duration;

	if (field === 'heapUtilization') return value => `${round(value)} %`;

	return count;
}

async function componentHistoryByNode(reference: string, { client, signal }: ToolContext): Promise<string> {
	const target = await findTarget(client, reference);
	const history = await getComponentHistory(client, target.kind, target.id, { signal });
	const title = target.title(history.details);
	const isCluster = history.nodes.length > 0;
	const nodes = sortByAddress(history.nodes).map(node => ({ label: nodeName(node), readings: node.readings }));
	const series = [...nodes, { label: 'all nodes', readings: history.total }];

	if (series.every(one => one.readings.length === 0)) return `NiFi has no history for ${title} yet.`;

	const columns = KEY_NUMBERS[target.kind];
	const rows = series.map(one => [...(isCluster ? [one.label] : []), ...columns.map(column => cell(column, one.readings))]);
	const intro = isCluster ? `History of ${title} by node` : `This NiFi is not a cluster, so there is only one node. History of ${title}`;

	return [
		`${intro}: ${span(series, isCluster)}. ${READING_NOTE}`,
		table([...(isCluster ? ['node'] : []), ...columns.map(column => column.title)], rows),
		...(isCluster ? [shares(WORK[target.kind], history.nodes)] : []),
	].join('\n\n');
}

function cell({ field, show, isGauge }: Column, readings: readonly Reading[]): string {
	const values = readings.map(reading => reading.metrics[field] ?? 0);

	if (values.length === 0) return 'no readings';

	return isGauge ? `${show(values.at(-1) as number)} (${show(Math.max(...values))})` : show(mean(values));
}

function shares({ field, words }: Work, nodes: readonly NodeReadings[]): string {
	const work = sortByAddress(nodes).map(node => ({ name: nodeName(node), amount: sum(node.readings.map(reading => reading.metrics[field] ?? 0)) }));
	const all = sum(work.map(node => node.amount));

	if (all === 0) return `None of the nodes had any ${words} in this time.`;

	const list = `Share of the ${words}: ${work.map(node => `${node.name} ${percent(node.amount, all)}`).join(', ')}.`;
	const ranked = [...work].sort((a, b) => b.amount - a.amount);
	const [most, least] = [ranked[0], ranked.at(-1)] as [typeof work[number], typeof work[number]];
	const isEven = (most.amount - least.amount) / all * 100 < EVEN_SHARES;

	return isEven ? `${list} The nodes share the work evenly.` : `${list} ${most.name} does the most, ${least.name} the least.`;
}

/** A processor or process group as `findComponent` finds them, or a connection by its id, name, or group and name. */
async function findTarget(client: NiFiClient, reference: string): Promise<Target> {
	try {
		const found = await findComponent(client, reference, ['PROCESSOR', 'PROCESS_GROUP']);

		return { kind: found.kind === 'PROCESSOR' ? 'processors' : 'process-groups', id: found.id, title: () => describeComponent(found) };
	} catch (error) {
		if (!(error instanceof ChangeError && error.message.startsWith(NOT_FOUND))) throw error;

		const connections = await findConnections(client, reference.trim());
		const [connection] = connections;

		if (!connection) throw new ChangeError(`${error.message}\nNo connection has this name or id either.`);

		if (connections.length > 1) {
			const list = connections.map(hit => `- connection in ${quoteName(hit.groupName ?? 'an unknown group')}, id ${hit.id}`).join('\n');

			throw new ChangeError(`${quoteName(reference)} matches several connections. Unless the user said which, ask which one is meant. Then use its id:\n${list}`);
		}

		return { kind: 'connections', id: connection.id, title: details => connectionTitle(details, connection.name) };
	}
}

async function findConnections(client: NiFiClient, text: string): Promise<SearchHit[]> {
	const hits = (await searchFlow(client, text)).filter(hit => hit.kind === 'CONNECTION');
	const exact = hits.filter(hit => hit.id === text.toLowerCase() || same(hit.name, text));

	if (exact.length > 0 || !text.includes('/')) return exact;

	const parts = text.split(/\s*\/\s*/);
	const [group, name] = [parts.at(-2), parts.at(-1)] as [string, string];

	return (await searchFlow(client, name)).filter(hit => hit.kind === 'CONNECTION' && same(hit.name, name) && same(hit.groupName ?? '', group));
}

/** Connections often have no name of their own, so their ends tell which one it is. */
function connectionTitle(details: Readonly<Record<string, string>>, foundName: string): string {
	const name = details.Name || foundName;
	const source = details['Source Name'];
	const destination = details['Destination Name'];
	const ends = source && destination ? ` from ${quoteName(source)} to ${quoteName(destination)}` : '';

	return `connection${name ? ` ${quoteName(name)}` : ''}${ends}`;
}

function span(series: readonly Series[], isCluster: boolean): string {
	const times = series.flatMap(one => one.readings.map(reading => reading.timestamp));
	const [first, last] = [Math.min(...times), Math.max(...times)];
	const readings = Math.max(...series.map(one => one.readings.length));

	return `${readings} ${plural(readings, 'reading')}${isCluster ? ' per node' : ''} from ${clock(first)} to ${clock(last)} UTC, ${duration(last - first)}`;
}

/** NiFi writes how long it has been up as `36:12:01.123`. */
function uptime(text: string): string {
	const match = /^(\d+):(\d{2}):(\d{2})/.exec(text);

	if (!match) return singleLine(text);

	const [hours, minutes, seconds] = match.slice(1).map(Number) as [number, number, number];

	return duration(hours * HOUR + minutes * MINUTE + seconds * SECOND);
}

function duration(ms: number): string {
	if (ms < SECOND) return `${Math.round(ms)} ms`;

	if (ms < MINUTE) return `${(ms / SECOND).toFixed(1)} s`;

	if (ms < HOUR) return twoUnits(ms, [MINUTE, 'min'], [SECOND, 's']);

	if (ms < DAY) return twoUnits(ms, [HOUR, 'h'], [MINUTE, 'min']);

	return twoUnits(ms, [DAY, 'd'], [HOUR, 'h']);
}

function twoUnits(ms: number, [big, bigName]: readonly [number, string], [small, smallName]: readonly [number, string]): string {
	const rest = Math.floor((ms % big) / small);

	return `${Math.floor(ms / big)} ${bigName}${rest > 0 ? ` ${rest} ${smallName}` : ''}`;
}

function count(value: number): string {
	return String(round(value));
}

function size(value: number): string {
	return bytes(Math.round(value));
}

function clip(text: string): string {
	const line = singleLine(text);

	return line.length > MAX_EVENT_LENGTH ? `${line.slice(0, MAX_EVENT_LENGTH)}…` : line;
}

/** `“node-1:8080”`. Addresses come from NiFi, so they are shown like names. */
const nodeName = (node: NodeRef): string => quoteName(`${node.address}:${node.apiPort}`);
const sortByAddress = <T extends NodeRef>(nodes: readonly T[]): T[] => [...nodes].sort((a, b) => `${a.address}:${a.apiPort}`.localeCompare(`${b.address}:${b.apiPort}`));
const clock = (time: number): string => new Date(time).toISOString().slice(0, 16).replace('T', ' ');
const percent = (part: number, whole: number): string => `${Math.round(part / whole * 100)} %`;
const plural = (amount: number, word: string): string => amount === 1 ? word : `${word}s`;
const round = (value: number): number => Math.round(value * 10) / 10;
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
const mean = (values: readonly number[]): number => sum(values) / values.length;
const squash = (text: string): string => text.toLowerCase().replaceAll(/[^a-z0-9]/g, '');
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
