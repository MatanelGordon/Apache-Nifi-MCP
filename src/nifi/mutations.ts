/**
 * The changes that `src/changes/` plans and runs: states, new groups, ports, connections and imports.
 * Other features that change NiFi have modules of their own in `src/nifi/` (ADR-0003). All of them
 * build on `revision.ts`.
 */
import type { ConnectableType, NiFiClient, Point } from 'nifi-analyzer';
import type { FlowVersion } from './registry.js';
import { change, NEW_REVISION, putWithRevision, type RevisionedEntity } from './revision.js';

export type RunState = 'RUNNING' | 'STOPPED' | 'DISABLED';
export type RunnableKind = 'PROCESSOR' | 'INPUT_PORT' | 'OUTPUT_PORT';

const RESOURCE: Readonly<Record<RunnableKind, string>> = {
	PROCESSOR: 'processors',
	INPUT_PORT: 'input-ports',
	OUTPUT_PORT: 'output-ports',
};

export interface Created { readonly id: string }

async function create(client: NiFiClient, path: string, component: object, query?: Readonly<Record<string, string>>): Promise<Created> {
	const { id = '' } = await change(client.post<RevisionedEntity>(path, { revision: NEW_REVISION, component }, query && { query }));

	return { id };
}

export async function setComponentState(client: NiFiClient, kind: RunnableKind, id: string, state: RunState, checked?: number): Promise<void> {
	const path = `/${RESOURCE[kind]}/${id}`;

	await putWithRevision(client, path, { state }, `${path}/run-status`, checked);
}

/**
 * Changes exactly the given components of a group, at any level. NiFi refuses all of it when one has another revision.
 *
 * Without the list NiFi would pick the components itself. NiFi 2 then also takes the invalid ones: they start
 * on their own as soon as they are valid, and until then it refuses to start the group again.
 */
export async function setGroupState(
	client: NiFiClient, groupId: string, state: RunState | 'ENABLED', items: readonly { readonly id: string; readonly revision: number }[]
): Promise<void> {
	const components = Object.fromEntries(items.map(({ id, revision }) => [id, { version: revision }]));

	await change(client.put(`/flow/process-groups/${groupId}`, { id: groupId, state, components }));
}

export async function setServiceState(client: NiFiClient, id: string, state: 'ENABLED' | 'DISABLED', checked?: number): Promise<void> {
	const path = `/controller-services/${id}`;

	await putWithRevision(client, path, { state }, `${path}/run-status`, checked);
}

export function createProcessGroup(client: NiFiClient, parentId: string, name: string, position: Point): Promise<Created> {
	return create(client, `/process-groups/${parentId}/process-groups`, { name, position });
}

export function createPort(client: NiFiClient, kind: 'INPUT_PORT' | 'OUTPUT_PORT', groupId: string, name: string, position: Point): Promise<Created> {
	return create(client, `/process-groups/${groupId}/${RESOURCE[kind]}`, { name, position });
}

export interface FlowReference { readonly registryId: string; readonly bucketId: string; readonly flowId: string; readonly version: FlowVersion }

export function importVersionedFlow(client: NiFiClient, parentId: string, flow: FlowReference, position: Point): Promise<Created> {
	return create(
		client,
		`/process-groups/${parentId}/process-groups`,
		{ position, versionControlInformation: flow },
		// Never overwrite parameter values that already exist on this NiFi.
		{ parameterContextHandlingStrategy: 'KEEP_EXISTING' }
	);
}

export async function renameProcessGroup(client: NiFiClient, id: string, name: string): Promise<void> {
	await putWithRevision(client, `/process-groups/${id}`, { component: { id, name } });
}

export interface ConnectionEnd { readonly id: string; readonly groupId: string; readonly type: ConnectableType }

export function createConnection(
	client: NiFiClient,
	groupId: string,
	source: ConnectionEnd,
	destination: ConnectionEnd,
	relationships: readonly string[],
	bends: readonly Point[] = []
): Promise<Created> {
	return create(client, `/process-groups/${groupId}/connections`, {
		source,
		destination,
		...(relationships.length > 0 && { selectedRelationships: relationships }),
		...(bends.length > 0 && { bends }),
	});
}
