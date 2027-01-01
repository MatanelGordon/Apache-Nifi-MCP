/**
 * Parameter contexts: reading them, and changing parameters through NiFi's update request, which
 * stops what uses them, changes them, and starts it again by itself.
 *
 * NiFi 1.x and 2.x answer alike. 2.x adds assets that a parameter can point to, and from 1.18 on a
 * context can get its parameters from a parameter provider instead of from people.
 */
import { describeError, type NiFiClient, NiFiError, sleep } from 'nifi-analyzer';
import { change, CLIENT_ID } from './revision.js';

/** Another context, as a context or a parameter names it. `name` is null without permission to view it. */
export interface ContextReference { readonly id: string; readonly name: string | null }

/** A processor, controller service or stateless group that uses a parameter. */
export interface ReferencingComponent {
	readonly id: string;
	/** `PROCESSOR`, `CONTROLLER_SERVICE`, `STATELESS_GROUP` and the like. */
	readonly kind: string;
	readonly name: string;
	/** As NiFi says it, such as `RUNNING`, `STOPPED`, `ENABLED`. */
	readonly state: string;
	readonly groupName: string | null;
}

export interface Parameter {
	readonly name: string;
	readonly description: string;
	readonly sensitive: boolean;
	/** Never the value of a sensitive parameter: NiFi only says whether it has one, and that is `hasValue`. */
	readonly value: string | null;
	readonly hasValue: boolean;
	/** The context that defines it, when this one only inherits it. */
	readonly inheritedFrom: ContextReference | null;
	/** Comes from a parameter provider. */
	readonly provided: boolean;
	/** Names of the assets it points to (NiFi 2), instead of a value. */
	readonly assets: readonly string[];
	readonly referencedBy: readonly ReferencingComponent[];
}

export interface ParameterContextSummary {
	readonly id: string;
	/** Null without permission to view it. */
	readonly name: string | null;
	readonly description: string;
	/** Its own parameters, without the inherited ones. */
	readonly parameterCount: number;
	readonly inheritsFrom: readonly ContextReference[];
	readonly boundGroups: readonly ContextReference[];
	/** Name of the parameter provider its parameters come from. */
	readonly provider: string | null;
}

export interface ParameterContext extends ParameterContextSummary {
	readonly revision: number;
	/** Its own and the inherited ones. */
	readonly parameters: readonly Parameter[];
}

/** One parameter as it is sent: every field, because NiFi reads missing ones as “delete it” or “clear the description”. */
export interface ParameterChange {
	readonly name: string;
	readonly value: string | null;
	readonly sensitive: boolean;
	readonly description: string | null;
}

type Ending =
	| { readonly state: 'complete'; readonly restarted: number }
	/** NiFi may have changed the parameters before it failed: its update request does not undo anything. */
	| { readonly state: 'failed'; readonly reason: string; readonly restarted: number }
	/** Not finished in time, or NiFi stopped answering. Whether it changed anything is unknown. */
	| { readonly state: 'unfinished'; readonly reason: string };

/** `notRemoved` says why NiFi kept the update request. While it runs, only removing it stops it. */
export type UpdateOutcome = Ending & { readonly notRemoved: string | null };

export interface UpdateOptions {
	readonly timeoutMs?: number;
	/** The longest wait between two looks at the update request. The first waits are shorter. */
	readonly maxPollMs?: number;
}

interface ReferenceDto { readonly id?: string; readonly component?: { readonly id?: string; readonly name?: string } }
interface AffectedDto {
	readonly id?: string;
	readonly referenceType?: string;
	readonly component?: { readonly id?: string; readonly referenceType?: string; readonly name?: string; readonly state?: string };
	readonly processGroup?: { readonly name?: string };
}
interface ParameterDto {
	readonly name?: string; readonly description?: string | null; readonly sensitive?: boolean; readonly value?: string | null;
	readonly provided?: boolean; readonly inherited?: boolean; readonly parameterContext?: ReferenceDto;
	readonly referencingComponents?: readonly AffectedDto[]; readonly referencedAssets?: readonly { readonly name?: string }[];
}
interface ContextEntity {
	readonly id?: string;
	readonly revision?: { readonly version?: number };
	readonly component?: {
		readonly id?: string; readonly name?: string; readonly description?: string | null;
		readonly parameters?: readonly { readonly parameter?: ParameterDto }[];
		readonly boundProcessGroups?: readonly ReferenceDto[];
		readonly inheritedParameterContexts?: readonly ReferenceDto[];
		readonly parameterProviderConfiguration?: { readonly component?: { readonly parameterProviderName?: string; readonly parameterProviderId?: string } };
	};
}
interface UpdateRequestEntity {
	readonly request?: {
		readonly requestId?: string; readonly complete?: boolean; readonly failureReason?: string | null;
		readonly referencingComponents?: readonly AffectedDto[];
	};
}

const segment = encodeURIComponent;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_POLL_MS = 1000;
const FIRST_POLL_MS = 100;
/** Removing the request is cleaning up, so it may not hold up the answer for long. */
const REMOVE_TIMEOUT_MS = 15_000;
/** What NiFi restarts or enables again after the change. */
const ACTIVE_STATES: ReadonlySet<string> = new Set(['RUNNING', 'ENABLED', 'ENABLING']);

/** Running or enabled: what NiFi stops for an update, and starts again once it is done. */
export const isActive = (state: string): boolean => ACTIVE_STATES.has(state.toUpperCase());

export async function listParameterContexts(client: NiFiClient): Promise<ParameterContextSummary[]> {
	const { parameterContexts = [] } = await client.get<{ parameterContexts?: readonly ContextEntity[] }>('/flow/parameter-contexts');

	return parameterContexts.map(toSummary);
}

/** With the inherited parameters, each marked with the context that defines it. */
export async function getParameterContext(client: NiFiClient, id: string): Promise<ParameterContext> {
	const entity = await client.get<ContextEntity>(`/parameter-contexts/${segment(id)}`, { query: { includeInheritedParameters: true } });

	return {
		...toSummary(entity),
		revision: entity.revision?.version ?? 0,
		parameters: (entity.component?.parameters ?? []).flatMap(({ parameter }) => parameter?.name ? [toParameter(parameter)] : []),
	};
}

/**
 * Sends only the given parameters through an update request, then follows it until NiFi is done,
 * fails or the time is up, and removes it in every case. Throws only when the request did not start.
 */
export async function updateParameters(
	client: NiFiClient, context: ParameterContext, changes: readonly ParameterChange[], options: UpdateOptions = {}
): Promise<UpdateOutcome> {
	const path = `/parameter-contexts/${segment(context.id)}/update-requests`;
	const submitted = await change(client.post<UpdateRequestEntity>(path, {
		id: context.id,
		revision: { version: context.revision, clientId: CLIENT_ID },
		component: {
			id: context.id,
			parameters: changes.map(toParameterEntity),
			// Sent as they are, because NiFi 2 checks a change against no inherited contexts at all when they are missing.
			inheritedParameterContexts: context.inheritsFrom.map(({ id }) => ({ id, component: { id } })),
		},
	}));
	const requestId = submitted.request?.requestId;

	if (!requestId) throw new NiFiError('server', 'NiFi took the update of the parameters, but gave no request to follow it by. Look in NiFi whether it happened.');

	const requestPath = `${path}/${segment(requestId)}`;
	const ending = await follow(client, requestPath, submitted, options);

	return { ...ending, notRemoved: await remove(client, requestPath) };
}

async function follow(client: NiFiClient, path: string, first: UpdateRequestEntity, options: UpdateOptions): Promise<Ending> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const deadline = Date.now() + timeoutMs;
	let latest = first;

	for (let look = 0; !latest.request?.complete; look++) {
		const left = deadline - Date.now();

		if (left <= 0) return { state: 'unfinished', reason: `NiFi did not finish within ${Math.ceil(timeoutMs / 1000)} s` };

		await sleep(Math.min(FIRST_POLL_MS * 2 ** look, options.maxPollMs ?? DEFAULT_MAX_POLL_MS, left));

		try {
			latest = await client.get<UpdateRequestEntity>(path);
		} catch (error) {
			if (!(error instanceof NiFiError)) throw error;

			return { state: 'unfinished', reason: `NiFi stopped answering about it: ${error.message}` };
		}
	}

	const { failureReason, referencingComponents = [] } = latest.request;
	// What uses the parameters and runs now was stopped and started again by NiFi: it starts only what it stopped.
	const restarted = referencingComponents.filter(component => isActive(component.component?.state ?? '')).length;

	return failureReason ? { state: 'failed', reason: failureReason, restarted } : { state: 'complete', restarted };
}

/** NiFi keeps a request until it is removed, and removing one that still runs cancels it. */
async function remove(client: NiFiClient, path: string): Promise<string | null> {
	try {
		await client.delete(path, { retry: true, timeoutMs: REMOVE_TIMEOUT_MS });

		return null;
	} catch (error) {
		return describeError(error);
	}
}

function toParameterEntity({ name, value, sensitive, description }: ParameterChange): object {
	// Without `valueRemoved`, NiFi reads a missing value as “keep the old one”.
	return { parameter: { name, value, sensitive, description, ...(value === null && { valueRemoved: true }) } };
}

function toSummary(entity: ContextEntity): ParameterContextSummary {
	const { component } = entity;
	const provider = component?.parameterProviderConfiguration?.component;

	return {
		id: entity.id ?? component?.id ?? '',
		name: component?.name ?? null,
		description: component?.description ?? '',
		parameterCount: (component?.parameters ?? []).filter(({ parameter }) => !parameter?.inherited).length,
		inheritsFrom: (component?.inheritedParameterContexts ?? []).map(toReference),
		boundGroups: (component?.boundProcessGroups ?? []).map(toReference),
		provider: provider ? provider.parameterProviderName ?? provider.parameterProviderId ?? 'unknown' : null,
	};
}

function toParameter(dto: ParameterDto): Parameter {
	const sensitive = dto.sensitive === true;

	return {
		name: dto.name ?? '',
		description: dto.description ?? '',
		sensitive,
		value: sensitive ? null : dto.value ?? null,
		hasValue: dto.value !== undefined && dto.value !== null,
		inheritedFrom: dto.inherited && dto.parameterContext ? toReference(dto.parameterContext) : null,
		provided: dto.provided === true,
		assets: (dto.referencedAssets ?? []).map(asset => asset.name ?? 'unknown'),
		referencedBy: (dto.referencingComponents ?? []).map(toReferencing),
	};
}

const toReference = (dto: ReferenceDto): ContextReference => ({ id: dto.id ?? dto.component?.id ?? '', name: dto.component?.name ?? null });

function toReferencing(dto: AffectedDto): ReferencingComponent {
	const { component } = dto;

	return {
		id: dto.id ?? component?.id ?? '',
		kind: component?.referenceType ?? dto.referenceType ?? 'COMPONENT',
		name: component?.name ?? 'No permission to view',
		state: component?.state ?? 'UNKNOWN',
		groupName: dto.processGroup?.name ?? null,
	};
}
