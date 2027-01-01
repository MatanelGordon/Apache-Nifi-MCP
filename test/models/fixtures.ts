/**
 * What the model test needs in NiFi beyond the seeded flow, and how it reads NiFi back. Raw REST
 * calls on purpose, like `seed.ts`: the fixture must not depend on the code it is used to test.
 */
import { eventually, type OwnGroup } from '../../nifi-analyzer/test/e2e/own-group.js';
import type { SeededFlow } from '../../nifi-analyzer/test/e2e/seed.js';

type Http = OwnGroup['http'];

export interface Entity {
	readonly id: string;
	readonly revision: { readonly version: number };
	readonly position?: { readonly x: number; readonly y: number };
	readonly component: { readonly name: string; readonly type?: string; readonly state?: string; readonly config?: { readonly properties?: Readonly<Record<string, string | null>> } };
	readonly status?: { readonly aggregateSnapshot?: { readonly activeThreadCount?: number; readonly percentUseCount?: number } };
}

interface Flow { readonly processors: readonly Entity[]; readonly processGroups: readonly Entity[]; readonly connections: readonly Entity[] }

const REVISION = { version: 0 };

export const inside = async (http: Http, groupId: string): Promise<Flow> =>
	(await http.get(`/flow/process-groups/${groupId}`)).data.processGroupFlow.flow as Flow;

export async function processorNamed(http: Http, groupId: string, name: string): Promise<Entity> {
	const found = (await inside(http, groupId)).processors.find(({ component }) => component.name === name);

	if (!found) throw new Error(`There is no processor ${name}.`);

	return found;
}

export async function processor(http: Http, id: string): Promise<Entity> {
	return (await http.get(`/processors/${id}`)).data as Entity;
}

export async function renameGroup(http: Http, id: string, name: string): Promise<void> {
	const { revision } = (await http.get(`/process-groups/${id}`)).data as Entity;

	await http.put(`/process-groups/${id}`, { revision, component: { id, name } });
}

/** The limit counts for each node, so the number of FlowFiles does not tell whether it is reached. */
export async function isAnyQueueFull(http: Http, groupId: string): Promise<boolean> {
	return (await inside(http, groupId)).connections.some(({ status }) => (status?.aggregateSnapshot?.percentUseCount ?? 0) >= 100);
}

/** Puts text into the comments of a running processor, which NiFi only allows while it is stopped. */
export async function setComments(http: Http, id: string, comments: string): Promise<void> {
	const { revision } = await processor(http, id);

	await http.put(`/processors/${id}/run-status`, { revision, state: 'STOPPED' });
	const stopped = await eventually('it has stopped', async () => {
		const now = await processor(http, id);

		return now.status?.aggregateSnapshot?.activeThreadCount === 0 && now;
	});
	const edited = (await http.put(`/processors/${id}`, { revision: stopped.revision, component: { id, config: { comments } } })).data as Entity;

	await http.put(`/processors/${id}/run-status`, { revision: edited.revision, state: 'RUNNING' });
}

export interface ParameterContext { readonly id: string; remove(): Promise<void> }

/** Not bound to a group, so that it can be removed before the group is. */
export async function createParameterContext(http: Http, name: string, values: Readonly<Record<string, string>>): Promise<ParameterContext> {
	const parameters = Object.entries(values).map(([key, value]) => ({ parameter: { name: key, value, sensitive: false } }));
	const { id } = (await http.post('/parameter-contexts', { revision: REVISION, component: { name, parameters } })).data as Entity;

	return {
		id,
		async remove() {
			const { revision } = (await http.get(`/parameter-contexts/${id}`)).data as Entity;

			await http.delete(`/parameter-contexts/${id}`, { params: { version: revision.version } });
		},
	};
}

export async function parameterValue(http: Http, contextId: string, name: string): Promise<string | null | undefined> {
	const { parameters } = (await http.get(`/parameter-contexts/${contextId}`)).data.component as {
		readonly parameters: readonly { readonly parameter: { readonly name: string; readonly value?: string | null } }[];
	};

	return parameters.find(({ parameter }) => parameter.name === name)?.parameter.value;
}

export interface VersionedGroup { readonly id: string; readonly name: string }

/**
 * Adds the seeded registry flow as a group, then renames its processor and commits that as a
 * second version. The group is then at version 2, and version 1 has the old name.
 */
export async function addVersionedGroup(http: Http, parentId: string, seeded: SeededFlow, renamedTo: string): Promise<VersionedGroup> {
	const flow = { registryId: seeded.registryClientId, bucketId: seeded.bucketId, flowId: seeded.flowId };
	const listed = (await http.get(`/flow/registries/${flow.registryId}/buckets/${flow.bucketId}/flows/${flow.flowId}/versions`)).data as {
		readonly versionedFlowSnapshotMetadataSet: readonly { readonly versionedFlowSnapshotMetadata: { readonly version: number | string } }[];
	};
	// A number on NiFi 1, a text on NiFi 2. Either is sent back as it came.
	const first = listed.versionedFlowSnapshotMetadataSet[0]?.versionedFlowSnapshotMetadata.version;

	if (first === undefined) throw new Error('The seeded flow has no version in the registry.');

	const group = (await http.post(`/process-groups/${parentId}/process-groups`, {
		revision: REVISION,
		component: { position: { x: 600, y: 800 }, versionControlInformation: { ...flow, version: first } },
	})).data as Entity;

	const [log] = (await inside(http, group.id)).processors;

	if (!log) throw new Error('The seeded flow has no processor.');

	await http.put(`/processors/${log.id}`, { revision: log.revision, component: { id: log.id, name: renamedTo } });
	const { processGroupRevision } = (await http.get(`/versions/process-groups/${group.id}`)).data;

	await http.post(`/versions/process-groups/${group.id}`, {
		processGroupRevision,
		versionedFlow: { ...flow, comments: `Renamed the processor to ${renamedTo}`, action: 'COMMIT' },
	});

	return { id: group.id, name: group.component.name };
}

/** As NiFi shows it: "1", "2" and so on. */
export async function groupVersion(http: Http, id: string): Promise<string | undefined> {
	const { versionControlInformation } = (await http.get(`/versions/process-groups/${id}`)).data as {
		readonly versionControlInformation?: { readonly version?: number | string };
	};

	return versionControlInformation?.version === undefined ? undefined : String(versionControlInformation.version);
}
