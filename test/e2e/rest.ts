/**
 * Raw REST calls to NiFi and NiFi Registry, on purpose: what a tool says it did is checked
 * without the code that did it.
 */
import { eventually, type OwnGroup } from '../../nifi-analyzer/test/e2e/own-group.js';
import { REGISTRY_URL } from '../../nifi-analyzer/test/e2e/seed.js';

export type Http = OwnGroup['http'];

interface Named { readonly id: string; readonly component: { readonly name: string } }

export interface Flow {
	readonly processGroups: readonly (Named & { readonly runningCount: number })[];
	readonly processors: readonly Named[];
	readonly inputPorts: readonly Named[];
	readonly outputPorts: readonly Named[];
	readonly connections: readonly {
		readonly id: string;
		readonly component: {
			readonly source: { readonly id: string; readonly groupId: string; readonly name: string };
			readonly destination: { readonly id: string; readonly groupId: string; readonly name: string };
			readonly selectedRelationships?: readonly string[];
		};
	}[];
}

/** What `seed.ts` calls an error of the REST client: `get /path -> 404: …`. */
const isNotFound = (error: unknown): boolean => error instanceof Error && error.message.includes(' -> 404: ');

/** Whether NiFi or NiFi Registry no longer has it. */
export async function isGone(read: () => Promise<unknown>): Promise<boolean> {
	try {
		await read();

		return false;
	} catch (error) {
		if (isNotFound(error)) return true;

		throw error;
	}
}

export const flowOf = async (http: Http, groupId: string): Promise<Flow> =>
	(await http.get(`/flow/process-groups/${groupId}`)).data.processGroupFlow.flow as Flow;

/** The one item of that name, or a failure that says what there is instead. */
export function named<T extends Named>(items: readonly T[], name: string): T {
	const found = items.filter(item => item.component.name === name);

	if (found.length !== 1) throw new Error(`Expected one “${name}”, found ${found.length} among ${items.map(item => item.component.name).join(', ') || 'nothing'}.`);

	return found[0] as T;
}

export const processorOf = async (http: Http, id: string) => (await http.get(`/processors/${id}`)).data;

export const stateOf = async (http: Http, id: string): Promise<string> => (await processorOf(http, id)).component.state as string;

export const runningIn = async (http: Http, groupId: string): Promise<number> => (await http.get(`/process-groups/${groupId}`)).data.runningCount as number;

export const versionOf = async (http: Http, groupId: string) => (await http.get(`/versions/process-groups/${groupId}`)).data.versionControlInformation;

/** Stops a processor by hand and waits until its last task has ended. */
export async function stopByHand(http: Http, id: string): Promise<void> {
	const { revision } = await processorOf(http, id);

	await http.put(`/processors/${id}/run-status`, { revision, state: 'STOPPED' });
	await eventually('it has stopped', async () => {
		const { component, status } = await processorOf(http, id);

		return component.state === 'STOPPED' && status.aggregateSnapshot.activeThreadCount === 0;
	});
}

export async function startByHand(http: Http, id: string): Promise<void> {
	const { revision } = await processorOf(http, id);

	await http.put(`/processors/${id}/run-status`, { revision, state: 'RUNNING' });
	await eventually('it runs', async () => await stateOf(http, id) === 'RUNNING');
}

export async function createParameterContext(http: Http, name: string, parameters: readonly { readonly name: string; readonly value: string }[]): Promise<string> {
	const { data } = await http.post('/parameter-contexts', {
		revision: { version: 0 },
		component: { name, parameters: parameters.map(parameter => ({ parameter: { ...parameter, sensitive: false } })) },
	});

	return data.id as string;
}

export const contextOf = async (http: Http, id: string) => (await http.get(`/parameter-contexts/${id}`)).data.component;

export async function deleteParameterContext(http: Http, id: string): Promise<void> {
	try {
		const { revision } = (await http.get(`/parameter-contexts/${id}`)).data;

		await http.delete(`/parameter-contexts/${id}`, { params: { version: revision.version } });
	} catch (error) {
		if (!isNotFound(error)) throw error;
	}
}

/** NiFi deletes no group that holds an enabled service. */
export async function disableService(http: Http, id: string): Promise<void> {
	try {
		const { revision, component } = (await http.get(`/controller-services/${id}`)).data;

		if (component.state === 'DISABLED') return;

		await http.put(`/controller-services/${id}/run-status`, { revision, state: 'DISABLED' });
		await eventually('the service is disabled', async () => (await http.get(`/controller-services/${id}`)).data.component.state === 'DISABLED');
	} catch (error) {
		if (!isNotFound(error)) throw error;
	}
}

/** Publishes the next version of a flow straight to NiFi Registry, with one comment changed, as another NiFi would. */
export async function publishNextVersion(bucketId: string, flowId: string, comments: string): Promise<number> {
	const versions = `${REGISTRY_URL}/nifi-registry-api/buckets/${bucketId}/flows/${flowId}/versions`;
	const latest = await registry(`${versions}/latest`);
	const version = (latest.snapshotMetadata.version as number) + 1;
	const processors = (latest.flowContents.processors as readonly Record<string, unknown>[]).map(processor => ({ ...processor, comments }));

	await registry(versions, {
		method: 'POST',
		body: JSON.stringify({
			snapshotMetadata: { bucketIdentifier: bucketId, flowIdentifier: flowId, version, comments },
			flowContents: { ...latest.flowContents, processors },
		}),
	});

	return version;
}

export async function registry(url: string, init: RequestInit = {}) {
	const response = await fetch(url, { ...init, headers: { 'content-type': 'application/json' } });
	const text = await response.text();

	if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${url} -> ${response.status}: ${text.slice(0, 600)}`);

	return JSON.parse(text);
}
