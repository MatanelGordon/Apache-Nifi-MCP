/**
 * Reads what a component reports while its state changes, and judges how far it got (see
 * `state-confirm.ts`). The rules follow NiFi's own: a processor has truly stopped when its state is
 * stopped and no thread is left, and an invalid processor that is asked to start waits until it is valid.
 */
import { mapLimit, type NiFiClient, type PortEntityDto, type ProcessorEntityDto, type RunStatus, toPort, toProcessor } from 'nifi-analyzer';
import type { RunnableKind } from '../nifi/mutations.js';
import { entityBasis, type Entity, RESOURCE } from './basis.js';
import { amount, listProblems, type Progress, type Reading, type Target, THERE } from './state-confirm.js';
import { quoteName } from './resolve.js';

const MAX_PARALLEL_READS = 6;

// --- Processors and ports ------------------------------------------------------

/** What a processor or port reports now. */
export interface RunnableNow {
	readonly id: string;
	readonly name: string;
	readonly status: RunStatus;
	readonly threads: number;
	readonly problems: readonly string[];
	readonly revision: number;
}

type RunnableEntity = Entity & ProcessorEntityDto & PortEntityDto;

function runnableNow(kind: RunnableKind, entity: RunnableEntity, groupId: string): RunnableNow {
	const { id, name, status, validationErrors, throughput } = kind === 'PROCESSOR' ? toProcessor(entity, groupId) : toPort(entity, kind, groupId);

	return { id, name, status, threads: throughput.activeThreads, problems: validationErrors, revision: entity.revision?.version ?? 0 };
}

export async function readRunnable(client: NiFiClient, kind: RunnableKind, id: string): Promise<{ readonly now: RunnableNow; readonly basis: object }> {
	const entity = await client.get<RunnableEntity>(`/${RESOURCE[kind]}/${id}`);

	return { now: runnableNow(kind, entity, ''), basis: entityBasis(kind, id, entity) };
}

const threadsLeft = (threads: number): Progress => ({ kind: 'underway', why: `${amount(threads, 'thread')} ${threads === 1 ? 'is' : 'are'} still running` });
const stillReports = (status: RunStatus): Progress => ({ kind: 'behind', why: `NiFi still reports it as ${status.toLowerCase()}` });

export function runnableProgress(target: Target, { status, threads, problems }: RunnableNow): Progress {
	switch (target) {
		case 'RUNNING':
			if (status === 'Running') return THERE;

			// NiFi takes the start, but only carries it out once the settings are valid.
			if (problems.length > 0) return { kind: 'stuck', why: listProblems(problems) };

			if (status === 'Disabled') return { kind: 'stuck', why: 'it is disabled' };

			if (threads > 0) return threadsLeft(threads);

			if (status === 'Validating') return { kind: 'underway', why: 'NiFi is still checking its settings' };

			return stillReports(status);
		case 'STOPPED':
			if (status === 'Running' || status === 'Unknown') return stillReports(status);

			return threads > 0 ? threadsLeft(threads) : THERE;
		case 'DISABLED':
			if (status === 'Disabled') return THERE;

			if (threads > 0) return threadsLeft(threads);

			if (status === 'Running') return { kind: 'stuck', why: 'it is running, and NiFi only disables what is stopped' };

			return stillReports(status);
		case 'ENABLED':
			return status === 'Disabled' || status === 'Unknown' ? stillReports(status) : THERE;
	}
}

/** NiFi checks the settings again after every stop, and reports “validating” meanwhile. Stopped it is all the same. */
const stateWord = (status: RunStatus): string => status === 'Validating' ? 'stopped' : status.toLowerCase();

export const runnableReading = (now: RunnableNow, target: Target): Reading =>
	({ id: now.id, name: now.name, revision: now.revision, state: stateWord(now.status), progress: runnableProgress(target, now) });

// --- Everything in a group -----------------------------------------------------------

interface FlowAnswer {
	readonly processGroupFlow?: {
		readonly flow?: {
			readonly processGroups?: readonly Entity[];
			readonly processors?: readonly RunnableEntity[];
			readonly inputPorts?: readonly RunnableEntity[];
			readonly outputPorts?: readonly RunnableEntity[];
		};
	};
}

interface Level { readonly id: string; readonly items: readonly RunnableNow[]; readonly children: readonly string[] }

async function readLevel(client: NiFiClient, id: string): Promise<Level> {
	const { processGroupFlow } = await client.get<FlowAnswer>(`/flow/process-groups/${id}`);
	const { processGroups = [], processors = [], inputPorts = [], outputPorts = [] } = processGroupFlow?.flow ?? {};

	return {
		id,
		items: [
			...processors.map(entity => runnableNow('PROCESSOR', entity, id)),
			...inputPorts.map(entity => runnableNow('INPUT_PORT', entity, id)),
			...outputPorts.map(entity => runnableNow('OUTPUT_PORT', entity, id)),
		],
		children: processGroups.flatMap(group => group.id ? [group.id] : []),
	};
}

async function readTree(client: NiFiClient, ids: readonly string[]): Promise<readonly Level[]> {
	if (ids.length === 0) return [];

	const levels = await mapLimit(ids, MAX_PARALLEL_READS, id => readLevel(client, id));

	return [...levels, ...await readTree(client, levels.flatMap(level => level.children))];
}

/**
 * Reads what NiFi was told to change in a group. The first time it reads every level of the group,
 * one request each; after that only the levels that hold what is not there yet.
 */
export function groupReader(
	client: NiFiClient, rootId: string, target: Target, planned: readonly { readonly id: string; readonly name: string }[]
): (ids: readonly string[]) => Promise<readonly Reading[]> {
	const names = new Map(planned.map(({ id, name }) => [id, name]));
	let homes: ReadonlyMap<string, string> | null = null;

	return async ids => {
		const known = homes;
		const levels = known
			? await mapLimit([...new Set(ids.map(id => known.get(id) ?? rootId))], MAX_PARALLEL_READS, id => readLevel(client, id))
			: await readTree(client, [rootId]);

		homes ??= new Map(levels.flatMap(level => level.items.map(item => [item.id, level.id] as const)));
		const found = new Map(levels.flatMap(level => level.items).map(item => [item.id, item]));

		return ids.map(id => {
			const now = found.get(id);

			return now ? runnableReading(now, target) : gone(id, names.get(id) ?? id);
		});
	};
}

const gone = (id: string, name: string): Reading =>
	({ id, name, revision: 0, state: 'gone', progress: { kind: 'stuck', why: 'NiFi no longer lists it in this group' } });

// --- Controller services -------------------------------------------------------------

export interface ServiceDto extends Entity {
	readonly component?: Entity['component'] & {
		readonly referencingComponents?: readonly { readonly component?: { readonly name?: string; readonly state?: string } }[];
	};
	readonly bulletins?: readonly { readonly bulletin?: { readonly message?: string } }[];
}

export const readService = (client: NiFiClient, id: string): Promise<ServiceDto> => client.get<ServiceDto>(`/controller-services/${id}`);

export function serviceProgress(target: 'ENABLED' | 'DISABLED', { component, bulletins = [] }: ServiceDto): Progress {
	const state = component?.state ?? 'UNKNOWN';

	if (state === target) return THERE;

	const passing = target === 'ENABLED' ? 'ENABLING' : 'DISABLING';

	if (state !== passing) return { kind: 'behind', why: `NiFi still reports it as ${state.toLowerCase()}` };

	const still = `it is still ${passing.toLowerCase()}`;
	// NiFi keeps trying to enable an invalid service, but that only helps once somebody fixes it.
	const problems = component?.validationErrors ?? [];

	if (target === 'ENABLED' && problems.length > 0) return { kind: 'stuck', why: `${still}, but it is invalid: ${listProblems(problems)}` };

	// Why a service does not get enabled, such as a database that cannot be reached, NiFi only tells in a bulletin.
	const bulletin = bulletins.map(entity => entity.bulletin?.message ?? '').filter(Boolean).at(-1);

	return { kind: 'underway', why: bulletin ? `${still}. Its last bulletin: ${quoteName(bulletin)}` : still };
}

export const serviceReading = (id: string, entity: ServiceDto, target: 'ENABLED' | 'DISABLED'): Reading => ({
	id, name: entity.component?.name ?? id, revision: entity.revision?.version ?? 0,
	state: (entity.component?.state ?? 'unknown').toLowerCase(), progress: serviceProgress(target, entity),
});
