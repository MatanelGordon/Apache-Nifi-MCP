import { describeError, type NiFiClient, type RunStatus, sleep } from 'nifi-analyzer';
import { setComponentState, setGroupState, setServiceState, type RunnableKind } from '../nifi/mutations.js';
import { entityBasis, type GroupItem, readContents } from './basis.js';
import { ChangeError, describe, quoteName, type Found } from './resolve.js';
import { amount, confirm, type Confirmation, type Confirmed, groupResult, listProblems, oneResult, type Reading, type Target, type Timing, TIMING } from './state-confirm.js';
import { groupReader, readRunnable, readService, runnableReading, serviceReading } from './state-readings.js';

export type Action = 'start' | 'stop' | 'enable' | 'disable';

/** Not possible in the state the component is in now. An earlier step of the same plan may change that. */
// oxlint-disable-next-line unicorn/custom-error-definition -- StateError intentionally inherits the public ChangeError name.
export class StateError extends ChangeError {}

export interface StatePlan {
	readonly summary: string;
	readonly warnings: readonly string[];
	/** What the plan relies on, read together with it. */
	readonly basis: object;
	/** Says what NiFi did, once every component reports it. Fails when not a single one got there. */
	run(): Promise<string>;
}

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

const TARGETS: Readonly<Record<Action, Target>> = { start: 'RUNNING', stop: 'STOPPED', enable: 'ENABLED', disable: 'DISABLED' };

/** `timing` of the read-back after the change; only tests shorten it. */
export function planState(client: NiFiClient, component: Found, action: Action, timing: Timing = TIMING): Promise<StatePlan> {
	switch (component.kind) {
		case 'PROCESS_GROUP': return planGroup(client, component, action, timing);
		case 'CONTROLLER_SERVICE': return planService(client, component, action, timing);
		case 'PROCESSOR': case 'INPUT_PORT': case 'OUTPUT_PORT': return planRunnable(client, component, component.kind, action, timing);
		case 'FUNNEL': throw new ChangeError('A funnel has no state. It always passes FlowFiles on.');
	}
}

/** Confirms the change that was just sent. A change NiFi took is done, even when its new state cannot be read. */
async function confirmed(component: Found, ids: readonly string[], confirmation: Confirmation, timing: Timing, result: (outcome: Confirmed) => string): Promise<string> {
	let outcome: Confirmed;

	try {
		outcome = await confirm(ids, confirmation, timing);
	} catch (error) {
		return acceptedButUnreadable(component, error);
	}

	return result(outcome);
}

// --- Processors and ports ------------------------------------------------------

async function planRunnable(client: NiFiClient, component: Found, kind: RunnableKind, action: Action, timing: Timing): Promise<StatePlan> {
	const { now: { status, problems }, basis } = await onceChecked(() => readRunnable(client, kind, component.id), ({ now }) => now.status === 'Validating');
	const text = describe(component);
	const set = async (target: Target): Promise<string> => {
		const send = (): Promise<void> => setComponentState(client, kind, component.id, target === 'ENABLED' ? 'STOPPED' : target);

		await send();
		const read = async (): Promise<readonly Reading[]> => [runnableReading((await readRunnable(client, kind, component.id)).now, target)];

		return confirmed(component, [component.id], { read, resend: send }, timing, outcome => oneResult(capitalize(text), target, outcome));
	};

	switch (action) {
		case 'start':
			if (status === 'Running') throw new StateError(`${capitalize(text)} is already running.`);

			if (status === 'Disabled') throw new StateError(`${capitalize(text)} is disabled. Enable it first.`);

			if (problems.length > 0) throw new StateError(`${capitalize(text)} cannot start until this is fixed:\n${problems.map(p => `- ${p}`).join('\n')}`);

			return { summary: `Start ${text}`, warnings: [], basis, run: () => set('RUNNING') };
		case 'stop':
			if (status !== 'Running') throw new StateError(`${capitalize(text)} is not running (${status.toLowerCase()}).`);

			return { summary: `Stop ${text}`, warnings: [], basis, run: () => set('STOPPED') };
		case 'enable':
			if (status !== 'Disabled') throw new StateError(`${capitalize(text)} is not disabled (${status.toLowerCase()}).`);

			return { summary: `Enable ${text}`, warnings: ['It will be enabled but not started.'], basis, run: () => set('ENABLED') };
		case 'disable':
			if (status === 'Disabled') throw new StateError(`${capitalize(text)} is already disabled.`);

			return {
				summary: status === 'Running' ? `Stop and disable ${text}` : `Disable ${text}`,
				warnings: [],
				basis,
				run: async () => {
					const disable = (): Promise<string> => set('DISABLED');
					// NiFi only disables what has fully stopped, and the state may have changed since the plan.
					const isRunning = (await readRunnable(client, kind, component.id)).now.status === 'Running';

					return isRunning ? finishDisabling(await set('STOPPED'), disable) : disable();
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

// --- Process groups --------------------------------------------------------------

type GroupCounts = Readonly<Record<'running' | 'stopped' | 'invalid' | 'disabled', number>>;

/** What an action on a whole group is for. Everything else in the group is left alone. */
const ACTS_ON: Readonly<Record<Action, readonly RunStatus[]>> = {
	start: ['Stopped'], stop: ['Running'], enable: ['Disabled'], disable: ['Stopped', 'Invalid', 'Validating'],
};
const MAX_NAMED = 5;

async function planGroup(client: NiFiClient, component: Found, action: Action, timing: Timing): Promise<StatePlan> {
	const { items, basis } = await onceChecked(() => readContents(client, component.id), now => now.items.some(item => item.status === 'Validating'));
	const candidates = items.filter(item => ACTS_ON[action].includes(item.status));
	const affected = candidates.filter(item => item.mayOperate);
	const forbidden = candidates.filter(item => !item.mayOperate);
	const count = (status: RunStatus): number => items.filter(item => item.status === status).length;
	const counts: GroupCounts = { running: count('Running'), stopped: count('Stopped'), invalid: count('Invalid'), disabled: count('Disabled') };
	const leftOut = action === 'start' ? notStarted(items) : '';

	if (affected.length === 0) throw new StateError(`There is nothing to ${action} in ${describe(component)} (${showCounts(counts)}).${forbidden.length > 0 ? ` This NiFi user may not ${action} ${forbidden.length} of them.` : ''}${leftOut && ` ${leftOut}`}`);

	const warnings = [
		...(component.groupId === null ? ['This is the whole NiFi flow.'] : []),
		...(action === 'start' && counts.invalid > 0 ? [`${skipped(counts.invalid, 'invalid component')}.`] : []),
		...(action === 'start' && count('Validating') > 0 ? [`${skipped(count('Validating'), 'component')}, because NiFi is still checking ${count('Validating') === 1 ? 'its' : 'their'} settings.`] : []),
		...(action === 'disable' && counts.running > 0 ? [`${skipped(counts.running, 'running component')}. Stop ${them(counts.running)} first to disable ${them(counts.running)} too.`] : []),
		...(forbidden.length > 0 ? [`${skipped(forbidden.length, 'component')}, because this NiFi user may not ${action} ${them(forbidden.length)}.`] : []),
	];
	const target = TARGETS[action];

	return {
		summary: `${capitalize(action)} everything in ${describe(component)}: ${amount(affected.length, 'component')} — ${listNames(affected)}`,
		warnings,
		basis,
		async run() {
			await setGroupState(client, component.id, target, affected);
			// Asked again through the group as well: NiFi 2 does not start or stop a component of a stateless group on its own.
			const confirmation: Confirmation = { read: groupReader(client, component.id, target, affected), resend: one => setGroupState(client, component.id, target, [one]) };

			return confirmed(component, affected.map(item => item.id), confirmation, timing, outcome => groupResult(describe(component), target, outcome)).then(result => leftOut ? `${result.replace(/\.$/, '')}. ${leftOut}` : result);
		},
	};
}

/** What a start cannot start, and why. Otherwise a flow that runs only in part reads as one that runs. */
function notStarted(items: readonly GroupItem[]): string {
	const reasons = items.flatMap(({ name, status, problems }) => {
		if (status === 'Invalid') return [`${quoteName(name)} is invalid${problems.length > 0 ? ` (${listProblems(problems)})` : ''}`];

		return status === 'Disabled' ? [`${quoteName(name)} is disabled`] : [];
	});

	if (reasons.length === 0) return '';

	const more = reasons.length > MAX_NAMED ? [`and ${reasons.length - MAX_NAMED} more`] : [];

	return `Not started: ${[...reasons.slice(0, MAX_NAMED), ...more].join(', ')}.`;
}

const skipped = (count: number, what: string): string => `${amount(count, what)} ${count === 1 ? 'is' : 'are'} skipped`;
const them = (count: number): string => count === 1 ? 'it' : 'them';
const showCounts = ({ running, stopped, invalid, disabled }: GroupCounts): string => `${running} running, ${stopped} stopped, ${invalid} invalid, ${disabled} disabled`;

function listNames(items: readonly GroupItem[]): string {
	const shown = items.slice(0, MAX_NAMED).map(item => quoteName(item.name));

	return [...shown, ...(items.length > MAX_NAMED ? [`and ${items.length - MAX_NAMED} more`] : [])].join(', ');
}

// --- Controller services -----------------------------------------------------------

async function planService(client: NiFiClient, component: Found, action: Action, timing: Timing): Promise<StatePlan> {
	const entity = await readService(client, component.id);
	const { component: service } = entity;
	const state = service?.state ?? 'UNKNOWN';
	const text = describe(component);
	const wanted = action === 'enable' ? 'ENABLED' : (action === 'disable' ? 'DISABLED' : null);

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
			const send = (): Promise<void> => setServiceState(client, component.id, wanted);

			await send();
			const read = async (): Promise<readonly Reading[]> => [serviceReading(component.id, await readService(client, component.id), wanted)];

			return confirmed(component, [component.id], { read, resend: send }, timing, outcome => oneResult(capitalize(text), wanted, outcome));
		},
	};
}

export function capitalize(text: string): string {
	return `${text[0]?.toUpperCase() ?? ''}${text.slice(1)}`;
}

function acceptedButUnreadable(component: Found, error: unknown): string {
	return `${capitalize(describe(component))}: NiFi accepted the change, but its new state could not be read (${describeError(error)}).`;
}
