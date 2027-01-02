/**
 * Reads one level of a NiFi canvas: all components, connections, labels, revisions, and
 * write permissions. Returns the Level type used by the layout algorithms.
 *
 * We read the canvas ourselves (instead of using getGroupFlow) so we have revisions and
 * canWrite flags that getGroupFlow leaves out.
 */
import { createHash } from 'node:crypto';
import { NiFiError, type NiFiClient } from 'nifi-analyzer';
import type { Edge, Level, Node, Note } from '../layout/model.js';
import { SIZES } from '../layout/geometry.js';

interface FlowResponse {
	readonly processGroupFlow?: {
		readonly id?: string;
		readonly breadcrumb?: Breadcrumb;
		readonly flow?: {
			readonly processors?: readonly ProcessorDto[];
			readonly processGroups?: readonly GroupDto[];
			readonly inputPorts?: readonly PortDto[];
			readonly outputPorts?: readonly PortDto[];
			readonly funnels?: readonly FunnelDto[];
			readonly remoteProcessGroups?: readonly RemoteGroupDto[];
			readonly labels?: readonly LabelDto[];
			readonly connections?: readonly ConnectionDto[];
		};
	};
}

/** A group on the way up to the top level. */
interface Breadcrumb {
	/** Only there under version control. */
	readonly versionedFlowState?: string;
	readonly breadcrumb?: { readonly id?: string; readonly name?: string; readonly versionControlInformation?: unknown };
	readonly parentBreadcrumb?: Breadcrumb;
}

interface EntityBase {
	readonly id?: string;
	readonly revision?: { readonly version?: number };
	readonly permissions?: { readonly canRead?: boolean; readonly canWrite?: boolean };
	readonly status?: { readonly runStatus?: string };
	/** Also there when this user may not read the component, which then has no `component`. */
	readonly position?: Partial<Position>;
}

interface ProcessorDto extends EntityBase {
	readonly component?: {
		readonly id?: string;
		readonly name?: string;
		readonly position?: Partial<Position>;
	};
}

interface GroupDto extends EntityBase {
	readonly component?: {
		readonly id?: string;
		readonly name?: string;
		readonly position?: Partial<Position>;
	};
}

interface PortDto extends EntityBase {
	readonly component?: {
		readonly id?: string;
		readonly name?: string;
		readonly position?: Partial<Position>;
		readonly type?: string;
	};
}

interface FunnelDto extends EntityBase {
	readonly component?: {
		readonly id?: string;
		readonly position?: Partial<Position>;
	};
}

interface RemoteGroupDto extends EntityBase {
	readonly component?: {
		readonly id?: string;
		readonly name?: string;
		readonly position?: Partial<Position>;
	};
}

interface LabelDto extends EntityBase {
	readonly component?: {
		readonly id?: string;
		readonly label?: string;
		readonly position?: Partial<Position>;
		readonly width?: number;
		readonly height?: number;
	};
}

interface ConnectionDto {
	readonly id?: string;
	readonly revision?: { readonly version?: number };
	readonly permissions?: { readonly canRead?: boolean; readonly canWrite?: boolean };
	/** The ends are also there when this user may not read the connection, which then has no `component`. */
	readonly sourceId?: string;
	readonly sourceGroupId?: string;
	readonly destinationId?: string;
	readonly destinationGroupId?: string;
	/** In the same way. */
	readonly bends?: readonly Partial<Position>[];
	readonly component?: {
		readonly id?: string;
		readonly bends?: readonly Partial<Position>[];
		readonly labelIndex?: number;
	};
}

interface Position { readonly x: number; readonly y: number }

const toPos = (p?: Partial<Position>): { x: number; y: number } => ({ x: p?.x ?? 0, y: p?.y ?? 0 });

/** A change has to read the component first. NiFi has a policy of its own for each, so somebody may be allowed to write and not to read. */
const canChange = ({ permissions }: Pick<EntityBase, 'permissions'>): boolean => permissions?.canRead === true && permissions.canWrite === true;

function buildKey(kind: string, index: number): string {
	const prefix: Partial<Record<string, string>> = {
		PROCESSOR: 'p', PROCESS_GROUP: 'g', INPUT_PORT: 'ip', OUTPUT_PORT: 'op', FUNNEL: 'f', REMOTE_GROUP: 'r', LABEL: 'l',
	};

	return `${prefix[kind] ?? 'x'}${index + 1}`;
}

function connectionKey(index: number): string {
	return `c${index + 1}`;
}

/** Reads one canvas level from NiFi. Throws NiFiError when the group is not found. */
export async function readCanvas(client: NiFiClient, groupId: string): Promise<Level> {
	const groupIdToUse = groupId === 'root' ? 'root' : groupId;
	const { processGroupFlow } = await client.get<FlowResponse>(`/flow/process-groups/${encodeURIComponent(groupIdToUse)}`);
	const flow = processGroupFlow?.flow ?? {};
	const id = processGroupFlow?.id ?? groupId;
	const name = processGroupFlow?.breadcrumb?.breadcrumb?.name ?? '';

	if (!id) throw new NiFiError('not-found', `Process group ${groupId} was not found.`);

	// Build path string from breadcrumb
	const crumb = processGroupFlow?.breadcrumb;
	const path = crumb?.breadcrumb?.name ?? name;

	// Collect nodes in a deterministic order (by position y then x, then id)
	const processors = [...(flow.processors ?? [])].sort(byPosition);
	const groups = [...(flow.processGroups ?? [])].sort(byPosition);
	const inputPorts = [...(flow.inputPorts ?? [])].sort(byPosition);
	const outputPorts = [...(flow.outputPorts ?? [])].sort(byPosition);
	const funnels = [...(flow.funnels ?? [])].sort(byPosition);
	const remoteGroups = [...(flow.remoteProcessGroups ?? [])].sort(byPosition);
	const labels = [...(flow.labels ?? [])].sort(byPosition);
	const connections = [...(flow.connections ?? [])].sort(byConnectionId);

	let nodeIndex = 0;

	const nodes: Node[] = [
		...processors.map((e): Node => ({
			key: buildKey('PROCESSOR', nodeIndex++),
			id: e.component?.id ?? e.id ?? '',
			kind: 'PROCESSOR',
			name: e.component?.name ?? '',
			...toPos(e.position ?? e.component?.position),
			width: SIZES.PROCESSOR.width,
			height: SIZES.PROCESSOR.height,
			version: e.revision?.version ?? 0,
			canWrite: canChange(e),
		})),
		...groups.map((e): Node => ({
			key: buildKey('PROCESS_GROUP', nodeIndex++),
			id: e.component?.id ?? e.id ?? '',
			kind: 'PROCESS_GROUP',
			name: e.component?.name ?? '',
			...toPos(e.position ?? e.component?.position),
			width: SIZES.PROCESS_GROUP.width,
			height: SIZES.PROCESS_GROUP.height,
			version: e.revision?.version ?? 0,
			canWrite: canChange(e),
		})),
		...inputPorts.map((e): Node => ({
			key: buildKey('INPUT_PORT', nodeIndex++),
			id: e.component?.id ?? e.id ?? '',
			kind: 'INPUT_PORT',
			name: e.component?.name ?? '',
			...toPos(e.position ?? e.component?.position),
			width: SIZES.INPUT_PORT.width,
			height: SIZES.INPUT_PORT.height,
			version: e.revision?.version ?? 0,
			canWrite: canChange(e),
		})),
		...outputPorts.map((e): Node => ({
			key: buildKey('OUTPUT_PORT', nodeIndex++),
			id: e.component?.id ?? e.id ?? '',
			kind: 'OUTPUT_PORT',
			name: e.component?.name ?? '',
			...toPos(e.position ?? e.component?.position),
			width: SIZES.OUTPUT_PORT.width,
			height: SIZES.OUTPUT_PORT.height,
			version: e.revision?.version ?? 0,
			canWrite: canChange(e),
		})),
		...funnels.map((e): Node => ({
			key: buildKey('FUNNEL', nodeIndex++),
			id: e.component?.id ?? e.id ?? '',
			kind: 'FUNNEL',
			name: '',
			...toPos(e.position ?? e.component?.position),
			width: SIZES.FUNNEL.width,
			height: SIZES.FUNNEL.height,
			version: e.revision?.version ?? 0,
			canWrite: canChange(e),
		})),
		...remoteGroups.map((e): Node => ({
			key: buildKey('REMOTE_GROUP', nodeIndex++),
			id: e.component?.id ?? e.id ?? '',
			kind: 'REMOTE_GROUP',
			name: e.component?.name ?? '',
			...toPos(e.position ?? e.component?.position),
			width: SIZES.REMOTE_GROUP.width,
			height: SIZES.REMOTE_GROUP.height,
			version: e.revision?.version ?? 0,
			canWrite: canChange(e),
		})),
	];

	// All node IDs on this canvas (to resolve connection endpoints)
	const nodeIdSet = new Set(nodes.map(n => n.id));
	/** A port of a child group is not on this level. The group that holds it is. */
	const endOnLevel = (componentId = '', holderId = ''): string => !nodeIdSet.has(componentId) && nodeIdSet.has(holderId) ? holderId : componentId;

	const notes: Note[] = labels.map((e, i): Note => ({
		key: buildKey('LABEL', i),
		id: e.component?.id ?? e.id ?? '',
		text: e.component?.label ?? '',
		...toPos(e.position ?? e.component?.position),
		width: e.component?.width ?? 148,
		height: e.component?.height ?? 148,
		version: e.revision?.version ?? 0,
		canWrite: canChange(e),
	}));

	const edges: Edge[] = connections.map((e, i): Edge => {
		const bendPoints = (e.bends ?? e.component?.bends ?? []).map(b => ({ x: b.x ?? 0, y: b.y ?? 0 }));

		return {
			key: connectionKey(i),
			id: e.component?.id ?? e.id ?? '',
			from: endOnLevel(e.sourceId, e.sourceGroupId),
			to: endOnLevel(e.destinationId, e.destinationGroupId),
			bends: bendPoints,
			labelIndex: e.component?.labelIndex ?? 0,
			version: e.revision?.version ?? 0,
			canWrite: canChange(e),
		};
	});

	// Fingerprint: hash of all component positions, sizes, IDs, connection endpoints, and what this user may move
	const fingerprint = computeFingerprint(nodes, edges, notes);

	return { groupId: id, name, path, fingerprint, isVersioned: isVersionControlled(processGroupFlow?.breadcrumb), nodes, edges, notes };
}

/** The group itself, or one around it: a move counts as a local change of either. */
function isVersionControlled(crumb: Breadcrumb | undefined): boolean {
	if (!crumb) return false;

	return Boolean(crumb.versionedFlowState ?? crumb.breadcrumb?.versionControlInformation) || isVersionControlled(crumb.parentBreadcrumb);
}

function computeFingerprint(nodes: readonly Node[], edges: readonly Edge[], notes: readonly Note[]): string {
	const hash = createHash('sha256');

	for (const n of nodes) hash.update(`N:${n.id}:${n.x}:${n.y}:${n.width}:${n.height}:${n.canWrite}`);

	for (const e of edges) hash.update(`E:${e.id}:${e.from}:${e.to}:${JSON.stringify(e.bends)}:${e.canWrite}`);

	for (const n of notes) hash.update(`L:${n.id}:${n.x}:${n.y}:${n.width}:${n.height}:${n.canWrite}`);

	return hash.digest('hex');
}

interface SortableComponent { readonly position?: Partial<Position>; readonly component?: { readonly position?: Partial<Position> }; readonly id?: string }

function byPosition(a: SortableComponent, b: SortableComponent): number {
	const ay = toPos(a.position ?? a.component?.position).y, bY = toPos(b.position ?? b.component?.position).y;
	const ax = toPos(a.position ?? a.component?.position).x, bX = toPos(b.position ?? b.component?.position).x;

	return ay === bY ? ax - bX : ay - bY;
}

function byConnectionId(a: { readonly id?: string }, b: { readonly id?: string }): number {
	return (a.id ?? '').localeCompare(b.id ?? '');
}
