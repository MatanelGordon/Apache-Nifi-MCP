/**
 * Version control of process groups, as NiFi 1.28 and 2.2 answer it. A group's version control
 * information lives on the group of the fake flow, so the endpoints of the fake NiFi show it too.
 *
 * An update request takes a few polls to finish, as in NiFi, and can be told to fail, to hang, or
 * to leave the group in another state. NiFi refuses an update with an old revision or local changes.
 */
import type { FakeGroup } from '../../nifi-analyzer/test/support/fake-flow.js';
import { SAMPLE_NOW } from '../../nifi-analyzer/test/support/sample-flow.js';
import { at, HttpReply, json, type FakeNiFi, type FakeRequest, type RouteSet } from './fake-nifi-plus.js';

/** What NiFi keeps about a versioned group. NiFi 2 adds `branch` and `storageLocation`, and its versions are text. */
export interface FakeVersionControl {
	readonly registryId: string;
	readonly registryName: string;
	readonly bucketId: string;
	readonly bucketName: string;
	readonly flowId: string;
	readonly flowName: string;
	readonly version: number | string;
	readonly state: string;
	readonly stateExplanation?: string;
	readonly branch?: string;
	readonly storageLocation?: string;
}

export interface FakeDifference {
	readonly componentType: string;
	readonly componentId: string;
	readonly componentName: string;
	readonly differences: ReadonlyArray<{ readonly differenceType: string; readonly difference: string }>;
}

export interface UpdateBehaviour {
	/** Polls until the request is complete. With 0 it is complete in the answer to the POST. */
	readonly pollsToFinish?: number;
	/** The request never completes. */
	readonly hangs?: boolean;
	/** The `failureReason` NiFi gives. */
	readonly failure?: string;
	/** Whether the group gets the new version. Yes, unless the update fails. */
	readonly applies?: boolean;
	/** The state the group is left in when the version did not change. */
	readonly leavesState?: string;
}

export interface FakeUpdate {
	readonly requestId: string;
	readonly groupId: string;
	readonly body: unknown;
	readonly polls: number;
	readonly complete: boolean;
	readonly failureReason: string | null;
	readonly deleted: boolean;
}

export type FakeVersions = ReturnType<typeof createFakeVersions>;

const DEFAULT_POLLS = 2;

export function createFakeVersions(initial: UpdateBehaviour = {}) {
	let behaviour = initial;
	let localChanges: ReadonlyMap<string, readonly FakeDifference[]> = new Map();
	let updates: readonly FakeUpdate[] = [];
	let serial = 0;

	const routes: RouteSet = nifi => {
		const group = (id: string): FakeGroup => nifi.flow.find(nifi.flow.groups, id === 'root' ? nifi.flow.rootId : id, 'process group');
		const controlOf = (found: FakeGroup): FakeVersionControl | null => found.versionControl as FakeVersionControl | null;
		const versioned = (id: string): { readonly found: FakeGroup; readonly control: FakeVersionControl } => {
			const found = group(id);
			const control = controlOf(found);
			if (!control) throw new HttpReply(409, `Process Group with ID ${found.id} is not currently under Version Control`);
			return { found, control };
		};
		const update = (requestId: string): FakeUpdate => {
			const found = updates.find(u => u.requestId === requestId && !u.deleted);
			if (!found) throw new HttpReply(404, `Could not find a Version Control update request with identifier ${requestId}`);
			return found;
		};
		const save = (next: FakeUpdate): FakeUpdate => {
			updates = updates.map(u => u.requestId === next.requestId ? next : u);
			return next;
		};
		const entity = (u: FakeUpdate) => json({
			processGroupRevision: { version: group(u.groupId).revision },
			request: {
				requestId: u.requestId, uri: `http://fake/nifi-api/versions/update-requests/${u.requestId}`, processGroupId: u.groupId,
				complete: u.complete, failureReason: u.failureReason, percentCompleted: u.complete ? 100 : 50,
				state: u.complete ? 'Complete' : 'Stopping Affected Processors', lastUpdated: '22:15:40 UTC',
			},
		});

		/** What NiFi does once the update is through. */
		function finish(u: FakeUpdate): FakeUpdate {
			const failureReason = behaviour.failure ?? null;
			const { found, control } = versioned(u.groupId);
			const wanted = at(u.body, 'versionControlInformation', 'version') as number | string;
			const changed: FakeVersionControl = (behaviour.applies ?? !failureReason)
				? { ...control, version: wanted, state: isNewest(nifi, control, wanted) ? 'UP_TO_DATE' : 'STALE' }
				: { ...control, state: behaviour.leavesState ?? control.state };
			nifi.flow.groups.set(found.id, { ...found, versionControl: changed, revision: found.revision + 1 });
			return save({ ...u, complete: true, failureReason });
		}

		function start(request: FakeRequest, id: string): HttpReply {
			const { found, control } = versioned(id);
			const given = at(request.body, 'processGroupRevision', 'version');
			if (given !== found.revision) throw new HttpReply(409, `[${String(given)}, ${found.id}] is not the most up-to-date revision. This component appears to have been modified`);
			const changes = localChanges.get(found.id) ?? [];
			if (changes.length > 0) {
				throw new HttpReply(409, `Cannot change the Version of the flow for ${found.id} because the Process Group has been modified (${changes.length} changes) since it was last synchronized with the Flow Registry. The Process Group must be reverted to its original form before changing the version.`);
			}
			const wanted = at(request.body, 'versionControlInformation');
			const isSameFlow = at(wanted, 'registryId') === control.registryId && at(wanted, 'bucketId') === control.bucketId && at(wanted, 'flowId') === control.flowId;
			if (!isSameFlow) throw new HttpReply(400, 'The Version Control Information does not match the flow the Process Group is tracking.');
			nifi.registry.resolve(control.registryId, control.bucketId, control.flowId, at(wanted, 'version') as number | string);
			const created: FakeUpdate = { requestId: `update-${++serial}`, groupId: found.id, body: request.body, polls: 0, complete: false, failureReason: null, deleted: false };
			updates = [...updates, created];
			return entity((behaviour.pollsToFinish ?? DEFAULT_POLLS) === 0 && !behaviour.hangs ? finish(created) : created);
		}

		function poll(requestId: string): HttpReply {
			const current = update(requestId);
			if (current.complete) return entity(current);
			const polled = save({ ...current, polls: current.polls + 1 });
			const isDone = !behaviour.hangs && polled.polls >= (behaviour.pollsToFinish ?? DEFAULT_POLLS);
			return entity(isDone ? finish(polled) : polled);
		}

		return [
			{
				method: 'GET', path: /^\/versions\/process-groups\/([^/]+)$/,
				reply: (_, id = '') => {
					const found = group(id);
					const control = controlOf(found);
					return json({ processGroupRevision: { version: found.revision }, ...(control && { versionControlInformation: { groupId: found.id, ...control } }) });
				},
			},
			{ method: 'GET', path: /^\/process-groups\/([^/]+)\/local-modifications$/, reply: (_, id = '') => json({ componentDifferences: localChanges.get(versioned(id).found.id) ?? [] }) },
			{ method: 'POST', path: /^\/versions\/update-requests\/process-groups\/([^/]+)$/, reply: (request, id = '') => start(request, id) },
			{ method: 'GET', path: /^\/versions\/update-requests\/([^/]+)$/, reply: (_, id = '') => poll(id) },
			// Deleting a request that is not complete cancels the update.
			{ method: 'DELETE', path: /^\/versions\/update-requests\/([^/]+)$/, reply: (_, id = '') => entity(save({ ...update(id), deleted: true })) },
		];
	};

	return {
		routes,
		/** Puts a group under version control, as an import or a commit in NiFi would. */
		track(nifi: FakeNiFi, groupId: string, control: FakeVersionControl): void {
			const found = nifi.flow.find(nifi.flow.groups, groupId, 'process group');
			nifi.flow.groups.set(groupId, { ...found, versionControl: control });
		},
		setLocalChanges(groupId: string, differences: readonly FakeDifference[]): void {
			localChanges = new Map([...localChanges, [groupId, differences]]);
		},
		behave(next: UpdateBehaviour): void {
			behaviour = next;
		},
		/** Every update request, in order. */
		get updates(): readonly FakeUpdate[] {
			return updates;
		},
	};
}

const DAY_MS = 86_400_000;
const SALES_COMMENTS = ['First version', 'Adds retries', 'Splits orders', 'Faster lookups', 'Adds reports'];
/** Commit ids of a Git repository, oldest first, as NiFi 2 names the versions of a Git-based registry. */
export const COMMITS = ['3f2a9c1', '8b7e6d5', 'c0ffee1', 'd15ea5e', 'facade0'] as const;

export type VersionedFlow = ReturnType<typeof addVersionedFlow>;

/**
 * A flow with versioned groups at several levels:
 *
 *   Sales (sales, version 3 of 5, stale)
 *     Orders (orders, version 1 of 1, up to date)
 *     Reports (not versioned)
 *   Ingest (not versioned)
 *     Archive (archive, version 2 of 2, changed locally)
 *   Secret (hidden from this user)
 *
 * On a NiFi Registry the versions are 1 to 5. On a Git repository (NiFi 2) they are `COMMITS`, on branch `main`.
 */
export function addVersionedFlow(nifi: FakeNiFi, versions: FakeVersions, source: 'registry' | 'git' = 'registry') {
	const isGit = source === 'git';
	const salesVersions = SALES_COMMENTS.map((comments, i) => ({ version: isGit ? COMMITS[i] ?? '' : i + 1, timestamp: SAMPLE_NOW - (5 - i) * DAY_MS, comments }));
	const versionAt = (i: number): number | string => salesVersions[i]?.version ?? 0;
	const flowOf = (id: string, count: number) => ({ id, name: id, versions: salesVersions.slice(0, count) });
	const [registryId, registryName, bucketId, bucketName] = isGit ? ['git-1', 'GitHub', 'flows', 'flows'] : ['registry-1', 'Shared registry', 'bucket-1', 'shared-flows'];
	nifi.registry.set([{ id: registryId, name: registryName, buckets: [{ id: bucketId, name: bucketName, flows: [flowOf('sales', 5), flowOf('orders', 1), flowOf('archive', 2)] }] }]);

	const { flow } = nifi;
	const sales = flow.addGroup({ name: 'Sales' });
	const orders = flow.addGroup({ name: 'Orders', groupId: sales.id });
	const reports = flow.addGroup({ name: 'Reports', groupId: sales.id });
	const ingest = flow.addGroup({ name: 'Ingest', y: 400 });
	const archive = flow.addGroup({ name: 'Archive', groupId: ingest.id });
	const secret = flow.addGroup({ name: 'Secret', y: 800, readable: false });
	flow.addProcessor({ groupId: sales.id, name: 'Split orders', state: 'RUNNING' });
	const store = flow.addProcessor({ groupId: archive.id, name: 'Store order', type: 'org.apache.nifi.processors.standard.PutFile' });

	const track = (groupId: string, flowId: string, version: number | string, state: string): FakeVersionControl => {
		const control: FakeVersionControl = {
			registryId, registryName, bucketId, bucketName, flowId, flowName: flowId, version, state,
			...(isGit && { branch: 'main', storageLocation: `${flowId}/${flowId}.json` }),
		};
		versions.track(nifi, groupId, control);
		return control;
	};
	const salesControl = track(sales.id, 'sales', versionAt(2), 'STALE');
	track(orders.id, 'orders', versionAt(0), 'UP_TO_DATE');
	track(archive.id, 'archive', versionAt(1), 'LOCALLY_MODIFIED');
	versions.setLocalChanges(archive.id, [{
		componentType: 'Processor', componentId: store.id, componentName: 'Store order',
		differences: [
			{ differenceType: 'Property Value Changed', difference: "From '/data/archive' to '/mnt/archive'" },
			{ differenceType: 'Scheduling Period Changed', difference: "From '0 sec' to '5 sec'" },
		],
	}]);
	return {
		salesId: sales.id, ordersId: orders.id, reportsId: reports.id, ingestId: ingest.id, archiveId: archive.id, secretId: secret.id, storeId: store.id,
		salesControl, versionAt,
	};
}

/** NiFi calls the version with the latest timestamp the newest, also for commit ids. */
function isNewest(nifi: FakeNiFi, control: FakeVersionControl, version: number | string): boolean {
	const listed = at(nifi.registry.listVersions(control.registryId, control.bucketId, control.flowId).body, 'versionedFlowSnapshotMetadataSet') as ReadonlyArray<{
		readonly versionedFlowSnapshotMetadata: { readonly version: number | string; readonly timestamp: number };
	}>;
	const [newest] = listed.map(entry => entry.versionedFlowSnapshotMetadata).toSorted((a, b) => b.timestamp - a.timestamp);
	return newest?.version === version;
}
