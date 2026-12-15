/**
 * The settings of one processor: reading them, with what NiFi says about the processor's type,
 * and changing them. NiFi only accepts a change while the processor is stopped and none of its
 * threads are still at work, so a running processor is stopped first and started again after.
 */
import { describeError, getInfo, NiFiError, type NiFiClient, sleep } from 'nifi-analyzer';
import { ChangeError } from '../changes/resolve.js';
import { putWithRevision } from './revision.js';

export type PropertyValue =
	| { readonly sensitive: false; readonly value: string | null }
	/** NiFi only shows a mask for a secret, and this server does not even keep that. */
	| { readonly sensitive: true; readonly isSet: boolean };

export interface AllowedValue { readonly value: string; readonly displayName: string }

export interface Property {
	readonly name: string;
	readonly displayName: string;
	readonly current: PropertyValue;
	readonly defaultValue: string | null;
	/** Empty when any value is allowed. */
	readonly allowedValues: readonly AllowedValue[];
	readonly required: boolean;
	/** Added by a user rather than declared by the type. */
	readonly dynamic: boolean;
}

export interface Relationship { readonly name: string; readonly description: string; readonly autoTerminate: boolean; readonly retry: boolean }

/** The settings that are one value each, by the names NiFi gives them in `component.config`. */
export interface Config {
	readonly schedulingStrategy: string;
	readonly schedulingPeriod: string;
	readonly concurrentlySchedulableTaskCount: number;
	readonly executionNode: string;
	readonly runDurationMillis: number;
	readonly penaltyDuration: string;
	readonly yieldDuration: string;
	readonly bulletinLevel: string;
	readonly comments: string;
}

export interface Bundle { readonly group: string; readonly artifact: string; readonly version: string }

export interface ProcessorSettings {
	readonly id: string;
	readonly name: string;
	readonly type: string;
	readonly bundle: Bundle | null;
	/** RUNNING, STOPPED or DISABLED: what it is meant to do. */
	readonly state: string;
	/** Running, Stopped, Invalid, Validating or Disabled: what it does. */
	readonly runStatus: string;
	readonly activeThreads: number;
	readonly validationErrors: readonly string[];
	readonly canWrite: boolean;
	readonly supports: { readonly parallel: boolean; readonly batching: boolean; readonly eventDriven: boolean; readonly primaryNodeOnly: boolean };
	readonly config: Config;
	readonly relationships: readonly Relationship[];
	/** Only when NiFi retries FlowFiles on some relationship (NiFi 1.16 and later). */
	readonly retry: { readonly count: number; readonly relationships: readonly string[]; readonly backoff: string; readonly maxBackoff: string } | null;
	readonly properties: readonly Property[];
}

/** Only the parts that change. A property set to null loses its value, so that its default applies. */
export interface ConfigChange extends Partial<Config> {
	readonly properties?: Readonly<Record<string, string | null>>;
	readonly autoTerminatedRelationships?: readonly string[];
}

export type Restart =
	| { readonly kind: 'was-not-running' }
	| { readonly kind: 'started' }
	| { readonly kind: 'invalid'; readonly problems: readonly string[] }
	| { readonly kind: 'not-started'; readonly reason: string };

export type Applied =
	/** Its threads did not end in time, so the change was not sent. */
	| { readonly kind: 'busy'; readonly threads: number; readonly restart: Restart }
	/** The change was sent and read back. `failure` is NiFi's answer when it was an error. */
	| { readonly kind: 'sent'; readonly after: ProcessorSettings; readonly failure: string | null; readonly restart: Restart }
	/** Neither NiFi's answer nor a read afterwards came through. */
	| { readonly kind: 'unknown'; readonly error: string; readonly restart: Restart };

export interface Timing {
	/** How long the threads of a stopped processor may take to end. */
	readonly stopMs: number;
	readonly startMs: number;
	/** How long NiFi may take to check new settings. */
	readonly checkMs: number;
	readonly pollMs: number;
}

export const TIMING: Timing = { stopMs: 30_000, startMs: 15_000, checkMs: 5_000, pollMs: 500 };

interface DescriptorDto {
	readonly name?: string;
	readonly displayName?: string;
	readonly defaultValue?: string | null;
	readonly sensitive?: boolean;
	readonly required?: boolean;
	readonly dynamic?: boolean;
	readonly allowableValues?: ReadonlyArray<{ readonly allowableValue?: { readonly value?: string; readonly displayName?: string } }>;
}

interface ProcessorDto {
	readonly id?: string;
	readonly permissions?: { readonly canWrite?: boolean };
	readonly status?: { readonly runStatus?: string; readonly aggregateSnapshot?: { readonly runStatus?: string; readonly activeThreadCount?: number } };
	readonly component?: {
		readonly name?: string;
		readonly type?: string;
		readonly state?: string;
		readonly bundle?: { readonly group?: string; readonly artifact?: string; readonly version?: string };
		readonly validationErrors?: readonly string[];
		readonly supportsParallelProcessing?: boolean;
		readonly supportsBatching?: boolean;
		/** NiFi 1.x only: NiFi 2 has no event-driven scheduling. */
		readonly supportsEventDriven?: boolean;
		readonly executionNodeRestricted?: boolean;
		readonly relationships?: ReadonlyArray<{ readonly name?: string; readonly description?: string; readonly autoTerminate?: boolean; readonly retry?: boolean }>;
		readonly config?: Partial<Config> & {
			readonly properties?: Readonly<Record<string, string | null>>;
			readonly descriptors?: Readonly<Record<string, DescriptorDto | { readonly propertyDescriptor?: DescriptorDto }>>;
			readonly sensitiveDynamicPropertyNames?: readonly string[];
			readonly retryCount?: number;
			readonly retriedRelationships?: readonly string[];
			readonly backoffMechanism?: string;
			readonly maxBackoffPeriod?: string;
		};
	};
}

const RUN_STATUS: Readonly<Record<string, string>> = { RUNNING: 'Running', STOPPED: 'Stopped', DISABLED: 'Disabled' };
const segment = encodeURIComponent;

export async function readProcessor(client: NiFiClient, id: string): Promise<ProcessorSettings> {
	const entity = await client.get<ProcessorDto>(`/processors/${segment(id)}`);
	const { component, status } = entity;
	if (!component) throw new ChangeError(`This NiFi user may not view processor ${id}, so its settings cannot be read or changed.`);
	const config = component.config ?? {};
	const { group, artifact, version } = component.bundle ?? {};
	const retried = config.retriedRelationships ?? [];
	return {
		id: entity.id ?? id,
		name: component.name ?? '',
		type: component.type ?? 'Unknown',
		bundle: group && artifact && version ? { group, artifact, version } : null,
		state: component.state ?? 'UNKNOWN',
		runStatus: status?.runStatus ?? status?.aggregateSnapshot?.runStatus ?? RUN_STATUS[component.state ?? ''] ?? 'Unknown',
		activeThreads: status?.aggregateSnapshot?.activeThreadCount ?? 0,
		validationErrors: component.validationErrors ?? [],
		canWrite: entity.permissions?.canWrite ?? true,
		supports: {
			parallel: component.supportsParallelProcessing ?? true,
			batching: component.supportsBatching ?? true,
			eventDriven: component.supportsEventDriven ?? false,
			primaryNodeOnly: component.executionNodeRestricted ?? false,
		},
		config: {
			schedulingStrategy: config.schedulingStrategy ?? 'TIMER_DRIVEN',
			schedulingPeriod: config.schedulingPeriod ?? '0 sec',
			concurrentlySchedulableTaskCount: config.concurrentlySchedulableTaskCount ?? 1,
			executionNode: config.executionNode ?? 'ALL',
			runDurationMillis: config.runDurationMillis ?? 0,
			penaltyDuration: config.penaltyDuration ?? '30 sec',
			yieldDuration: config.yieldDuration ?? '1 sec',
			bulletinLevel: config.bulletinLevel ?? 'WARN',
			comments: config.comments ?? '',
		},
		relationships: (component.relationships ?? []).map(r => ({ name: r.name ?? '', description: r.description ?? '', autoTerminate: r.autoTerminate ?? false, retry: r.retry ?? false })),
		retry: config.retryCount !== undefined && retried.length > 0
			? { count: config.retryCount, relationships: retried, backoff: config.backoffMechanism ?? 'PENALIZE_FLOWFILE', maxBackoff: config.maxBackoffPeriod ?? '' }
			: null,
		properties: toProperties(config),
	};
}

/** Declared properties first, in NiFi's order, then values without a descriptor. */
function toProperties(config: NonNullable<NonNullable<ProcessorDto['component']>['config']>): Property[] {
	const values = config.properties ?? {};
	const descriptors = config.descriptors ?? {};
	const sensitiveDynamic = new Set(config.sensitiveDynamicPropertyNames ?? []);
	const names = [...new Set([...Object.keys(descriptors), ...Object.keys(values)])];
	return names.map(name => {
		const descriptor = unwrap(descriptors[name]);
		const value = values[name] ?? null;
		const isSensitive = descriptor?.sensitive === true || sensitiveDynamic.has(name);
		return {
			name,
			displayName: descriptor?.displayName ?? name,
			current: isSensitive ? { sensitive: true, isSet: value !== null } : { sensitive: false, value },
			defaultValue: descriptor?.defaultValue ?? null,
			allowedValues: (descriptor?.allowableValues ?? []).flatMap(({ allowableValue: allowed }) =>
				allowed?.value === undefined ? [] : [{ value: allowed.value, displayName: allowed.displayName ?? allowed.value }]),
			required: descriptor?.required ?? false,
			dynamic: descriptor ? descriptor.dynamic === true : true,
		};
	});
}

/** Some answers wrap each descriptor in an envelope of its own. */
function unwrap(raw: unknown): DescriptorDto | undefined {
	if (typeof raw !== 'object' || raw === null) return undefined;
	const inner = (raw as { readonly propertyDescriptor?: unknown }).propertyDescriptor;
	if (inner === undefined) return raw as DescriptorDto;
	return typeof inner === 'object' && inner !== null ? inner as DescriptorDto : {};
}

interface DefinitionDto { readonly type?: string; readonly supportsDynamicProperties?: boolean }

/**
 * Whether the type of a processor accepts properties of its own. Null when NiFi does not say.
 * NiFi 2 describes one type at a time; NiFi 1 only in the manifest of everything it can run.
 */
export async function supportsDynamicProperties(client: NiFiClient, { type, bundle }: ProcessorSettings): Promise<boolean | null> {
	if (!bundle) return null;
	if ((await getInfo(client)).majorVersion < 2) return fromManifest(client, type, bundle);
	const path = `/flow/processor-definition/${segment(bundle.group)}/${segment(bundle.artifact)}/${segment(bundle.version)}/${segment(type)}`;
	try {
		return (await client.get<DefinitionDto>(path)).supportsDynamicProperties ?? null;
	} catch (error) {
		// A type whose extension is missing, or that this NiFi cannot describe.
		if (error instanceof NiFiError && error.kind === 'not-found') return null;
		throw error;
	}
}

async function fromManifest(client: NiFiClient, type: string, bundle: Bundle): Promise<boolean | null> {
	const { runtimeManifest } = await client.get<{
		readonly runtimeManifest?: {
			readonly bundles?: ReadonlyArray<Partial<Bundle> & { readonly componentManifest?: { readonly processors?: readonly DefinitionDto[] } }>;
		};
	}>('/flow/runtime-manifest');
	const definitions = (runtimeManifest?.bundles ?? [])
		.filter(b => b.group === bundle.group && b.artifact === bundle.artifact && b.version === bundle.version)
		.flatMap(b => b.componentManifest?.processors ?? []);
	return definitions.find(definition => definition.type === type)?.supportsDynamicProperties ?? null;
}

const isIdle = (now: ProcessorSettings): boolean => now.state !== 'RUNNING' && now.activeThreads === 0;
const WAS_NOT_RUNNING: Restart = { kind: 'was-not-running' };

/**
 * Changes the processor as `before` shows it. A running processor is stopped and started again,
 * unless it is invalid after the change. Every outcome says what state the processor was left in.
 */
export async function updateProcessor(client: NiFiClient, before: ProcessorSettings, config: ConfigChange, timing: Timing = TIMING): Promise<Applied> {
	const { id } = before;
	const read = (): Promise<ProcessorSettings> => readProcessor(client, id);
	const wasRunning = before.state === 'RUNNING';
	const restart = (): Promise<Restart> => wasRunning ? startAgain(client, id, timing) : Promise.resolve(WAS_NOT_RUNNING);

	if (wasRunning) {
		await setRunState(client, id, 'STOPPED');
		const stopped = await waitFor(read, isIdle, timing.stopMs, timing.pollMs);
		if (!isIdle(stopped)) return { kind: 'busy', threads: stopped.activeThreads, restart: await restart() };
	}
	const failure = await putWithRevision(client, `/processors/${segment(id)}`, { component: { id, config } }).then(() => null, describeError);
	let after: ProcessorSettings;
	try {
		after = await waitFor(read, now => now.runStatus !== 'Validating', timing.checkMs, timing.pollMs);
	} catch (error) {
		return { kind: 'unknown', error: failure ?? describeError(error), restart: await restart() };
	}
	if (wasRunning && after.validationErrors.length > 0) return { kind: 'sent', after, failure, restart: { kind: 'invalid', problems: after.validationErrors } };
	return { kind: 'sent', after, failure, restart: await restart() };
}

async function setRunState(client: NiFiClient, id: string, state: 'RUNNING' | 'STOPPED'): Promise<void> {
	const path = `/processors/${segment(id)}`;
	await putWithRevision(client, path, { state }, `${path}/run-status`);
}

async function startAgain(client: NiFiClient, id: string, timing: Timing): Promise<Restart> {
	try {
		await setRunState(client, id, 'RUNNING');
		const now = await waitFor(() => readProcessor(client, id), started => started.runStatus === 'Running', timing.startMs, timing.pollMs);
		return now.runStatus === 'Running' ? { kind: 'started' } : { kind: 'not-started', reason: `NiFi still reports it as ${now.runStatus.toLowerCase()}` };
	} catch (error) {
		return { kind: 'not-started', reason: describeError(error) };
	}
}

async function waitFor(read: () => Promise<ProcessorSettings>, isDone: (now: ProcessorSettings) => boolean, timeoutMs: number, pollMs: number): Promise<ProcessorSettings> {
	const deadline = Date.now() + timeoutMs;
	let now = await read();
	while (!isDone(now) && Date.now() < deadline) {
		await sleep(pollMs);
		now = await read();
	}
	return now;
}
