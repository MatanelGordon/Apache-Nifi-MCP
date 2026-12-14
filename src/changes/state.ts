import { describeError, type GroupEntityDto, type NiFiClient, type PortEntityDto, type ProcessorEntityDto, type RunStatus, sleep, toPort, toProcessGroup, toProcessor } from 'nifi-analyzer';
import { setComponentState, setGroupState, setServiceState, type RunnableKind, type RunState } from '../nifi/mutations.js';
import { entityBasis, type Entity, type GroupItem, readContents, RESOURCE } from './basis.js';
import { ChangeError, describe, quoteName, type Found } from './resolve.js';

export type Action = 'start' | 'stop' | 'enable' | 'disable';

/** Not possible in the state the component is in now. An earlier step of the same plan may change that. */
export class StateError extends ChangeError {}

export interface StatePlan {
	readonly summary: string;
	readonly warnings: readonly string[];
	/** What the plan relies on, read together with it. */
	readonly basis: object;
	run(): Promise<string>;
}

const SETTLE_TIMEOUT_MS = 15_000;
const SETTLE_INTERVAL_MS = 500;

/** Long enough for NiFi to check the settings of a whole group, and short enough for somebody who waits for the plan. */
const CHECK_TIMEOUT_MS = 3000;
const CHECK_INTERVAL_MS = 250;

/**
 * NiFi checks settings again after every stop and edit. Until then it cannot say what can start,
 * so a plan made in that moment would leave things out that can start a second later.
 */
async function onceChecked<T>(read: () => Promise<T>, isChecking: (now: T) => boolean): Promise<T> {
	const deadline = Date.now() + CHECK_TIMEOUT_MS;
	let now = await read();
	while (isChecking(now) && Date.now() < deadline) {
		await sleep(CHECK_INTERVAL_MS);
		now = await read();
	}
	return now;
}

export function planState(client: NiFiClient, component: Found, action: Action): Promise<StatePlan> {
	switch (component.kind) {
		case 'PROCESS_GROUP': return planGroup(client, component, action);
		case 'CONTROLLER_SERVICE': return planService(client, component, action);
		case 'PROCESSOR': case 'INPUT_PORT': case 'OUTPUT_PORT': return planRunnable(client, component, component.kind, action);
		case 'FUNNEL': throw new ChangeError('A funnel has no state. It always passes FlowFiles on.');
	}
}

// --- Processors and ports ------------------------------------------------------

interface Runnable { readonly status: RunStatus; readonly problems: readonly string[]; readonly threads: number; readonly basis: object }

async function readRunnable(client: NiFiClient, kind: RunnableKind, id: string): Promise<Runnable> {
	const entity = await client.get<ProcessorEntityDto & PortEntityDto & Entity>(`/${RESOURCE[kind]}/${id}`);
	const { status, validationErrors, throughput } = kind === 'PROCESSOR' ? toProcessor(entity, '') : toPort(entity, kind, '');
	return { status, problems: validationErrors, threads: throughput.activeThreads, basis: entityBasis(kind, id, entity) };
}

async function planRunnable(client: NiFiClient, component: Found, kind: RunnableKind, action: Action): Promise<StatePlan> {
	const { status, problems, basis } = await onceChecked(() => readRunnable(client, kind, component.id), now => now.status === 'Validating');
	const text = describe(component);
	const set = async (state: RunState, until: (now: Runnable) => boolean): Promise<string> => {
		await setComponentState(client, kind, component.id, state);
		try {
			return await settle(component, () => readRunnable(client, kind, component.id), until);
		} catch (error) {
			return acceptedButUnreadable(component, error);
		}
	};
	// NiFi checks the settings again after a stop, and reports “validating” meanwhile.
	const isStopped = (now: Runnable): boolean => now.status !== 'Running' && now.status !== 'Validating' && now.threads === 0;

	switch (action) {
		case 'start':
			if (status === 'Running') throw new StateError(`${capitalize(text)} is already running.`);
			if (status === 'Disabled') throw new StateError(`${capitalize(text)} is disabled. Enable it first.`);
			if (problems.length > 0) throw new StateError(`${capitalize(text)} cannot start until this is fixed:\n${problems.map(p => `- ${p}`).join('\n')}`);
			return { summary: `Start ${text}`, warnings: [], basis, run: () => set('RUNNING', now => now.status === 'Running') };
		case 'stop':
			if (status !== 'Running') throw new StateError(`${capitalize(text)} is not running (${status.toLowerCase()}).`);
			return { summary: `Stop ${text}`, warnings: [], basis, run: () => set('STOPPED', isStopped) };
		case 'enable':
			if (status !== 'Disabled') throw new StateError(`${capitalize(text)} is not disabled (${status.toLowerCase()}).`);
			return { summary: `Enable ${text}`, warnings: ['It will be enabled but not started.'], basis, run: () => set('STOPPED', now => now.status !== 'Disabled') };
		case 'disable':
			if (status === 'Disabled') throw new StateError(`${capitalize(text)} is already disabled.`);
			return {
				summary: status === 'Running' ? `Stop and disable ${text}` : `Disable ${text}`,
				warnings: [],
				basis,
				run: async () => {
					const disable = (): Promise<string> => set('DISABLED', now => now.status === 'Disabled');
					// NiFi only disables what has fully stopped, and the state may have changed since the plan.
					const isRunning = (await readRunnable(client, kind, component.id)).status === 'Running';
					return isRunning ? finishDisabling(await set('STOPPED', isStopped), disable) : disable();
				},
			};
	}
}

/** Says what was done already when only the second half of “stop and disable” fails. */
export async function finishDisabling(stopped: string, disable: () => Promise<string>): Promise<string> {
	try {
		return await disable();
	} catch (error) {
		throw new ChangeError(`${stopped.replace(/\.$/, '')}. Disabling it failed: ${describeError(error)}`);
	}
}

async function settle(component: Found, read: () => Promise<Runnable>, until: (now: Runnable) => boolean): Promise<string> {
	const deadline = Date.now() + SETTLE_TIMEOUT_MS;
	let now = await read();
	while (!until(now) && Date.now() < deadline) {
		await sleep(SETTLE_INTERVAL_MS);
		now = await read();
	}
	const state = `${capitalize(describe(component))} is now ${now.status.toLowerCase()}`;
	return until(now) ? state : `${state}. NiFi accepted the change, but ${now.threads > 0 ? `${now.threads} tasks are still finishing` : 'it has not taken effect yet'}.`;
}

// --- Process groups --------------------------------------------------------------

const GROUP_STATES = { start: 'RUNNING', stop: 'STOPPED', enable: 'ENABLED', disable: 'DISABLED' } as const;
type GroupCounts = Readonly<Record<'running' | 'stopped' | 'invalid' | 'disabled', number>>;

async function readGroup(client: NiFiClient, id: string): Promise<GroupCounts> {
	return toProcessGroup(await client.get<GroupEntityDto>(`/process-groups/${id}`), null);
}

/** What an action on a whole group is for. Everything else in the group is left alone. */
const ACTS_ON: Readonly<Record<Action, readonly RunStatus[]>> = {
	start: ['Stopped'], stop: ['Running'], enable: ['Disabled'], disable: ['Stopped', 'Invalid', 'Validating'],
};
const MAX_NAMED = 5;

async function planGroup(client: NiFiClient, component: Found, action: Action): Promise<StatePlan> {
	const { items, basis } = await onceChecked(() => readContents(client, component.id), now => now.items.some(item => item.status === 'Validating'));
	const candidates = items.filter(item => ACTS_ON[action].includes(item.status));
	const affected = candidates.filter(item => item.mayOperate);
	const forbidden = candidates.filter(item => !item.mayOperate);
	const count = (status: RunStatus): number => items.filter(item => item.status === status).length;
	const counts: GroupCounts = { running: count('Running'), stopped: count('Stopped'), invalid: count('Invalid'), disabled: count('Disabled') };
	if (affected.length === 0) throw new StateError(`There is nothing to ${action} in ${describe(component)} (${showCounts(counts)}).${forbidden.length > 0 ? ` This NiFi user may not ${action} ${forbidden.length} of them.` : ''}`);

	const warnings = [
		...(component.groupId === null ? ['This is the whole NiFi flow.'] : []),
		...(action === 'start' && counts.invalid > 0 ? [`${skipped(counts.invalid, 'invalid component')}.`] : []),
		...(action === 'start' && count('Validating') > 0 ? [`${skipped(count('Validating'), 'component')}, because NiFi is still checking ${count('Validating') === 1 ? 'its' : 'their'} settings.`] : []),
		...(action === 'disable' && counts.running > 0 ? [`${skipped(counts.running, 'running component')}. Stop ${them(counts.running)} first to disable ${them(counts.running)} too.`] : []),
		...(forbidden.length > 0 ? [`${skipped(forbidden.length, 'component')}, because this NiFi user may not ${action} ${them(forbidden.length)}.`] : []),
	];
	return {
		summary: `${capitalize(action)} everything in ${describe(component)}: ${amount(affected.length, 'component')} — ${listNames(affected)}`,
		warnings,
		basis,
		async run() {
			await setGroupState(client, component.id, GROUP_STATES[action], affected);
			let after: GroupCounts;
			try {
				after = await settleGroup(client, component.id, action, forbidden.length);
			} catch (error) {
				return acceptedButUnreadable(component, error);
			}
			return `${capitalize(describe(component))} now has ${showCounts(after)} processors and ports`;
		},
	};
}

const amount = (count: number, what: string): string => `${count} ${what}${count === 1 ? '' : 's'}`;
const skipped = (count: number, what: string): string => `${amount(count, what)} ${count === 1 ? 'is' : 'are'} skipped`;
const them = (count: number): string => count === 1 ? 'it' : 'them';
const showCounts = ({ running, stopped, invalid, disabled }: GroupCounts): string => `${running} running, ${stopped} stopped, ${invalid} invalid, ${disabled} disabled`;

function listNames(items: readonly GroupItem[]): string {
	const shown = items.slice(0, MAX_NAMED).map(item => quoteName(item.name));
	return [...shown, ...(items.length > MAX_NAMED ? [`and ${items.length - MAX_NAMED} more`] : [])].join(', ');
}

/** The components change one after the other, so this waits until only those are left that stay as they are. */
async function settleGroup(client: NiFiClient, id: string, action: Action, staying: number): Promise<GroupCounts> {
	const remaining = (c: GroupCounts): number => ({ start: c.stopped, stop: c.running, enable: c.disabled, disable: c.stopped })[action];
	const deadline = Date.now() + SETTLE_TIMEOUT_MS;
	let now = await readGroup(client, id);
	while (remaining(now) > staying && Date.now() < deadline) {
		await sleep(SETTLE_INTERVAL_MS);
		now = await readGroup(client, id);
	}
	return now;
}

// --- Controller services -----------------------------------------------------------

interface ServiceDto extends Entity {
	readonly component?: Entity['component'] & {
		readonly referencingComponents?: ReadonlyArray<{ readonly component?: { readonly name?: string; readonly state?: string } }>;
	};
}

async function planService(client: NiFiClient, component: Found, action: Action): Promise<StatePlan> {
	const read = (): Promise<ServiceDto> => client.get<ServiceDto>(`/controller-services/${component.id}`);
	const entity = await read();
	const { component: service } = entity;
	const state = service?.state ?? 'UNKNOWN';
	const text = describe(component);
	const wanted = action === 'enable' ? 'ENABLED' : action === 'disable' ? 'DISABLED' : null;

	if (!wanted) throw new ChangeError(`${capitalize(text)} cannot be ${action === 'start' ? 'started' : 'stopped'}. Use enable or disable.`);
	if (state === wanted) throw new StateError(`${capitalize(text)} is already ${wanted.toLowerCase()}.`);
	if (wanted === 'ENABLED' && service?.validationErrors?.length) {
		throw new StateError(`${capitalize(text)} cannot be enabled until this is fixed:\n${service.validationErrors.map(p => `- ${p}`).join('\n')}`);
	}
	const users = (service?.referencingComponents ?? []).filter(r => r.component?.state === 'RUNNING' || r.component?.state === 'ENABLED');
	if (wanted === 'DISABLED' && users.length > 0) {
		throw new StateError(`${capitalize(text)} is in use. Stop or disable these first: ${users.map(r => quoteName(r.component?.name ?? 'hidden')).join(', ')}.`);
	}
	return {
		summary: `${capitalize(action)} ${text}`,
		warnings: [],
		basis: entityBasis(component.kind, component.id, entity),
		async run() {
			await setServiceState(client, component.id, wanted);
			try {
				const deadline = Date.now() + SETTLE_TIMEOUT_MS;
				let now = (await read()).component?.state;
				while (now !== wanted && Date.now() < deadline) {
					await sleep(SETTLE_INTERVAL_MS);
					now = (await read()).component?.state;
				}
				return `${capitalize(text)} is now ${now?.toLowerCase() ?? 'unknown'}${now === wanted ? '' : '. NiFi accepted the change, but it has not finished.'}`;
			} catch (error) {
				return acceptedButUnreadable(component, error);
			}
		},
	};
}

export function capitalize(text: string): string {
	return `${text[0]?.toUpperCase() ?? ''}${text.slice(1)}`;
}

function acceptedButUnreadable(component: Found, error: unknown): string {
	return `${capitalize(describe(component))}: NiFi accepted the change, but its new state could not be read (${describeError(error)}).`;
}
