/**
 * Version control of process groups: which groups are versioned, what changed locally, and
 * changing a group to another version through NiFi's update requests.
 */
import { describeError, mapLimit, type NiFiClient, type RequestOptions, sleep } from 'nifi-analyzer';
import { type FlowVersion, type FlowVersionInfo, listFlowVersions } from './registry.js';
import { change, CLIENT_ID, type Revision } from './revision.js';

/**
 * As NiFi sends it. NiFi 2 adds `branch` and `storageLocation` and sends versions as text. It is
 * kept whole, so that a change sends back exactly what NiFi gave, with only the version changed.
 */
export interface VersionControlDto {
	readonly groupId?: string;
	readonly registryId?: string;
	readonly registryName?: string;
	readonly bucketId?: string;
	readonly bucketName?: string;
	readonly flowId?: string;
	readonly flowName?: string;
	readonly version?: FlowVersion;
	readonly branch?: string;
	readonly storageLocation?: string;
	readonly state?: string;
	readonly stateExplanation?: string;
}

export interface VersionControl {
	readonly registryId: string;
	readonly registryName: string;
	readonly bucketId: string;
	readonly bucketName: string;
	readonly flowId: string;
	readonly flowName: string;
	readonly version: FlowVersion;
	/** Only on NiFi 2 with a Git-based registry. */
	readonly branch: string | null;
	/** Such as UP_TO_DATE or STALE. */
	readonly state: string;
	/** Why, in NiFi's words. Mostly for SYNC_FAILURE. */
	readonly explanation: string;
	readonly sent: VersionControlDto;
}

export interface GroupVersioning {
	readonly revision: Revision;
	/** Null when the group is not under version control. */
	readonly control: VersionControl | null;
}

export interface VersionedGroup { readonly id: string; readonly path: string; readonly control: VersionControl }

export interface VersionedGroupScan {
	readonly groups: readonly VersionedGroup[];
	/** How many groups were read, one request each. */
	readonly groupsRead: number;
	/** The limit was reached: groups further down were not looked at. */
	readonly isCut: boolean;
	/** Groups this NiFi user may not see into. */
	readonly hidden: number;
}

export interface ComponentChanges {
	readonly componentType: string;
	readonly componentId: string;
	readonly componentName: string;
	readonly differences: readonly { readonly type: string; readonly text: string }[];
}

/**
 * `failed`: NiFi gave up, with its reason. `lost`: it could not be followed, so it was cancelled.
 * Only a change that runs to its end starts again what NiFi stopped for it: a cancelled one, or
 * one that failed while stopping, leaves components stopped.
 */
export type UpdateOutcome =
	| { readonly state: 'done' }
	| { readonly state: 'failed'; readonly reason: string }
	| { readonly state: 'timed-out' }
	| { readonly state: 'lost'; readonly reason: string };

/**
 * What came of an update request. `leftover` says why it could not be removed from NiFi afterwards.
 * An unfinished request that could not be removed was not cancelled, and may still change the group.
 */
export type UpdateResult = UpdateOutcome & { readonly leftover: string | null };

export interface UpdateTiming {
	/** NiFi cancels the update when its request is deleted before then. */
	readonly timeoutMs: number;
	readonly firstWaitMs: number;
	readonly longestWaitMs: number;
}

export const UPDATE_TIMING: UpdateTiming = { timeoutMs: 5 * 60_000, firstWaitMs: 200, longestWaitMs: 2000 };

const MAX_PARALLEL_READS = 5;
const segment = encodeURIComponent;

interface ChildGroupDto {
	readonly id?: string;
	readonly versionedFlowState?: string;
	readonly component?: { readonly name?: string; readonly versionControlInformation?: VersionControlDto };
}

interface UpdateRequestDto {
	readonly request?: { readonly requestId?: string; readonly complete?: boolean; readonly failureReason?: string | null };
}

interface LocalModificationsDto {
	readonly componentDifferences?: readonly {
		readonly componentType?: string;
		readonly componentId?: string;
		readonly componentName?: string;
		readonly differences?: readonly { readonly differenceType?: string; readonly difference?: string }[];
	}[];
}

function toControl(dto: VersionControlDto | undefined, entityState?: string): VersionControl | null {
	if (!dto?.flowId || dto.version === undefined) return null;

	return {
		registryId: dto.registryId ?? '',
		registryName: dto.registryName ?? dto.registryId ?? '',
		bucketId: dto.bucketId ?? '',
		bucketName: dto.bucketName ?? dto.bucketId ?? '',
		flowId: dto.flowId,
		flowName: dto.flowName ?? dto.flowId,
		version: dto.version,
		branch: dto.branch ?? null,
		state: dto.state ?? entityState ?? '',
		explanation: dto.stateExplanation ?? '',
		sent: dto,
	};
}

/** The revision that an update needs, and the version control information to send back with it. */
export async function readVersioning(client: NiFiClient, groupId: string): Promise<GroupVersioning> {
	const entity = await client.get<{ processGroupRevision?: { version?: number }; versionControlInformation?: VersionControlDto }>(
		`/versions/process-groups/${segment(groupId)}`
	);

	return {
		revision: { version: entity.processGroupRevision?.version ?? 0, clientId: CLIENT_ID },
		control: toControl(entity.versionControlInformation),
	};
}

/**
 * Every versioned group below `start`, found level by level. Versioned groups can hold versioned
 * groups of their own, so it goes on below them too. Reads at most `maxReads` groups.
 */
export async function findVersionedGroups(client: NiFiClient, start: { readonly id: string; readonly path: string }, maxReads: number): Promise<VersionedGroupScan> {
	return walk(client, [start], maxReads, { groups: [], groupsRead: 0, isCut: false, hidden: 0 });
}

interface Child { readonly id: string; readonly path: string; readonly control: VersionControl | null }

async function walk(client: NiFiClient, level: readonly { readonly id: string; readonly path: string }[], left: number, found: VersionedGroupScan): Promise<VersionedGroupScan> {
	if (level.length === 0) return found;

	if (left <= 0) return { ...found, isCut: true };

	const read = level.slice(0, left);
	const parts = await mapLimit(read, MAX_PARALLEL_READS, parent => readChildren(client, parent));
	const children = parts.flatMap(part => part.visible);

	return walk(client, children, left - read.length, {
		groups: [...found.groups, ...children.flatMap(({ id, path, control }) => control ? [{ id, path, control }] : [])],
		groupsRead: found.groupsRead + read.length,
		isCut: read.length < level.length,
		hidden: found.hidden + parts.reduce((sum, part) => sum + part.hidden, 0),
	});
}

/** Without permission NiFi leaves out the `component` of a group, and would refuse to show what is inside it. */
async function readChildren(client: NiFiClient, parent: { readonly id: string; readonly path: string }): Promise<{ readonly visible: readonly Child[]; readonly hidden: number }> {
	const { processGroupFlow } = await client.get<{ processGroupFlow?: { flow?: { processGroups?: readonly ChildGroupDto[] } } }>(
		`/flow/process-groups/${segment(parent.id)}`
	);
	const all = processGroupFlow?.flow?.processGroups ?? [];
	const visible = all.flatMap(({ id, component, versionedFlowState }) => id && component
		? [{ id, path: `${parent.path} / ${component.name ?? id}`, control: toControl(component.versionControlInformation, versionedFlowState) }]
		: []);

	return { visible, hidden: all.length - visible.length };
}

/** What differs from the version in the registry, per component. Empty when nothing does. */
export async function listLocalChanges(client: NiFiClient, groupId: string): Promise<readonly ComponentChanges[]> {
	const { componentDifferences = [] } = await client.get<LocalModificationsDto>(`/process-groups/${segment(groupId)}/local-modifications`);

	return componentDifferences
		.map(component => ({
			componentType: component.componentType ?? 'Component',
			componentId: component.componentId ?? '',
			componentName: component.componentName ?? '',
			differences: (component.differences ?? []).map(d => ({ type: d.differenceType ?? '', text: d.difference ?? d.differenceType ?? '' })),
		}))
		.filter(component => component.differences.length > 0);
}

/** Processors and ports that run in the group and the groups inside it. */
export async function countRunning(client: NiFiClient, groupId: string): Promise<number> {
	const { runningCount = 0 } = await client.get<{ runningCount?: number }>(`/process-groups/${segment(groupId)}`);

	return runningCount;
}

/** Newest first. On NiFi 2 a Git-based registry has branches, and only the group's own branch counts. */
export function listVersionsOf(client: NiFiClient, control: VersionControl): Promise<FlowVersionInfo[]> {
	const source = control.branch === null ? client : onBranch(client, control.branch);

	return listFlowVersions(source, control.registryId, control.bucketId, control.flowId);
}

/** NiFi 2 lists the versions of the default branch unless asked for another. `registry.ts` reads the answer the same way either way. */
function onBranch(client: NiFiClient, branch: string): NiFiClient {
	return { ...client, get: <T>(path: string, options?: RequestOptions) => client.get<T>(path, { ...options, query: { ...options?.query, branch } }) };
}

/**
 * Asks NiFi to change the group to `version`, waits until it is done, and removes the request,
 * whatever came of it. NiFi stops and restarts the affected components itself.
 */
export async function updateGroupVersion(
	client: NiFiClient, groupId: string, current: { readonly revision: Revision; readonly control: VersionControl }, version: FlowVersion, timing: UpdateTiming = UPDATE_TIMING
): Promise<UpdateResult> {
	const body = { processGroupRevision: current.revision, versionControlInformation: { ...current.control.sent, version } };
	const started = await change(client.post<UpdateRequestDto>(`/versions/update-requests/process-groups/${segment(groupId)}`, body));
	const requestId = started.request?.requestId;

	if (!requestId) return { state: 'lost', reason: 'NiFi started the change without naming the request to follow it.', leftover: 'it has no request id.' };

	const path = `/versions/update-requests/${segment(requestId)}`;
	const outcome = await untilComplete(client, path, started, timing);
	const leftover = await client.delete(path).then(() => null, (error: unknown) => describeError(error));

	return { ...outcome, leftover };
}

async function untilComplete(client: NiFiClient, path: string, first: UpdateRequestDto, timing: UpdateTiming): Promise<UpdateOutcome> {
	const deadline = Date.now() + timing.timeoutMs;
	let latest = first;
	let wait = timing.firstWaitMs;

	while (!latest.request?.complete) {
		const left = deadline - Date.now();

		if (left <= 0) return { state: 'timed-out' };

		await sleep(Math.min(wait, left));
		wait = Math.min(wait * 2, timing.longestWaitMs);

		try {
			latest = await client.get<UpdateRequestDto>(path);
		} catch (error) {
			return { state: 'lost', reason: `NiFi could not say how the change went: ${describeError(error)}` };
		}
	}

	const reason = latest.request.failureReason;

	return reason ? { state: 'failed', reason } : { state: 'done' };
}
