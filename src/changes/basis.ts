import { createHash } from 'node:crypto';
import { mapLimit, type NiFiClient, type PortEntityDto, type ProcessorEntityDto, type RunStatus, toPort, toProcessor } from 'nifi-analyzer';
import type { ComponentKind, Found } from './resolve.js';

/**
 * What a planned change relies on in NiFi. It is read when the change is planned and again right
 * before it runs. If the two differ, NiFi changed in between and the summary no longer fits.
 */

const MAX_PARALLEL_READS = 6;

export const RESOURCE: Readonly<Record<ComponentKind, string>> = {
	PROCESSOR: 'processors', PROCESS_GROUP: 'process-groups', INPUT_PORT: 'input-ports', OUTPUT_PORT: 'output-ports',
	CONTROLLER_SERVICE: 'controller-services', FUNNEL: 'funnels',
};

export interface Located { readonly kind: ComponentKind; readonly id: string; readonly groupId: string | null }

export interface Entity {
	readonly id?: string;
	/** NiFi raises it with every edit, so it also covers settings that are not compared one by one. */
	readonly revision?: { readonly version?: number };
	readonly permissions?: { readonly canWrite?: boolean };
	/** Starting and stopping can be allowed to somebody who may not edit. */
	readonly operatePermissions?: { readonly canWrite?: boolean };
	readonly component?: {
		readonly parentGroupId?: string; readonly name?: string; readonly state?: string; readonly validationErrors?: readonly string[];
		readonly parameterContext?: { readonly id?: string };
		readonly executionEngine?: string;
		readonly relationships?: readonly { readonly name?: string; readonly autoTerminate?: boolean }[];
	};
}

/** Waiting changes are kept for a while, and a whole flow can be large, so only its digest is. */
export const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function entityBasis(kind: ComponentKind, id: string, { revision, component }: Entity): object {
	return {
		kind, id, revision: revision?.version ?? null,
		name: component?.name ?? null, groupId: component?.parentGroupId ?? null,
		state: component?.state ?? null, validationErrors: component?.validationErrors ?? [],
		relationships: (component?.relationships ?? []).map(({ name, autoTerminate }) => [name, autoTerminate ?? false]),
	};
}

// Creating a child sends a new revision of its own. An earlier addition on the same canvas
// may raise the parent's revision without changing where the next child goes.
export async function parentBasis(client: NiFiClient, parent: Found): Promise<object> {
	const { component } = await client.get<Entity>(`/process-groups/${parent.id}`);

	return {
		parent, name: component?.name, groupId: component?.parentGroupId,
		context: component?.parameterContext?.id, engine: component?.executionEngine,
	};
}

export async function componentBasis(client: NiFiClient, { kind, id, groupId }: Located): Promise<object> {
	// A funnel has no settings. That it still exists there is all there is to know.
	if (kind === 'FUNNEL') return { kind, id, groupId };

	return entityBasis(kind, id, await client.get<Entity>(`/${RESOURCE[kind]}/${id}`));
}

// --- Everything in a group -------------------------------------------------------

export interface GroupItem { readonly id: string; readonly name: string; readonly status: RunStatus; readonly problems: readonly string[]; readonly revision: number; readonly mayOperate: boolean }
export interface GroupContents { readonly groupIds: readonly string[]; readonly items: readonly GroupItem[]; readonly basis: object }

interface FlowAnswer {
	readonly processGroupFlow?: {
		readonly flow?: {
			readonly processGroups?: readonly Entity[];
			readonly processors?: readonly (Entity & ProcessorEntityDto)[];
			readonly inputPorts?: readonly (Entity & PortEntityDto)[];
			readonly outputPorts?: readonly (Entity & PortEntityDto)[];
			readonly connections?: readonly {
				readonly id?: string; readonly sourceId?: string; readonly destinationId?: string;
				readonly component?: { readonly selectedRelationships?: readonly string[] };
			}[];
		};
	};
}

/** The processors and ports at every level of a group. One request per group, however much is in it. */
export async function readContents(client: NiFiClient, rootId: string): Promise<GroupContents> {
	const groups = await readLevels(client, [rootId]);

	return {
		groupIds: groups.map(group => group.basis.id),
		items: groups.flatMap(group => group.items),
		basis: { rootId, groups: groups.map(group => group.basis).sort((one, other) => one.id.localeCompare(other.id)) },
	};
}

interface GroupLevel { readonly items: readonly GroupItem[]; readonly children: readonly string[]; readonly basis: { readonly id: string; readonly components: readonly object[]; readonly connections: readonly unknown[] } }

async function readLevels(client: NiFiClient, ids: readonly string[]): Promise<readonly GroupLevel[]> {
	if (ids.length === 0) return [];

	const level = await mapLimit(ids, MAX_PARALLEL_READS, id => readLevel(client, id));

	return [...level, ...await readLevels(client, level.flatMap(group => group.children))];
}

async function readLevel(client: NiFiClient, id: string): Promise<GroupLevel> {
	const { processGroupFlow } = await client.get<FlowAnswer>(`/flow/process-groups/${id}`);
	const { processGroups = [], processors = [], inputPorts = [], outputPorts = [], connections = [] } = processGroupFlow?.flow ?? {};
	const byId = (kind: ComponentKind, entities: readonly Entity[]): object[] =>
		[...entities].sort(inOrder).map(entity => entityBasis(kind, entity.id ?? '', entity));

	return {
		items: [
			...processors.map(entity => toItem(entity, toProcessor(entity, id))),
			...inputPorts.map(entity => toItem(entity, toPort(entity, 'INPUT_PORT', id))),
			...outputPorts.map(entity => toItem(entity, toPort(entity, 'OUTPUT_PORT', id))),
		],
		children: processGroups.flatMap(group => group.id ? [group.id] : []),
		basis: {
			id, components: [...byId('PROCESSOR', processors), ...byId('INPUT_PORT', inputPorts), ...byId('OUTPUT_PORT', outputPorts)],
			connections: [...connections].sort(inOrder)
				.map(connection => [connection.id, connection.sourceId, connection.destinationId, [...connection.component?.selectedRelationships ?? []].sort()]),
		},
	};
}

const toItem = ({ revision, permissions, operatePermissions }: Entity, { id, name, status, validationErrors }: Pick<GroupItem, 'id' | 'name' | 'status'> & { readonly validationErrors: readonly string[] }): GroupItem =>
	({ id, name, status, problems: validationErrors, revision: revision?.version ?? 0, mayOperate: permissions?.canWrite === true || operatePermissions?.canWrite === true });

/** NiFi does not promise any order. */
const inOrder = (one: { readonly id?: string }, other: { readonly id?: string }): number => (one.id ?? '').localeCompare(other.id ?? '');
