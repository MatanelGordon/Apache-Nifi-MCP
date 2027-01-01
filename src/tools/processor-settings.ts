import { describeError, getGroupFlow, type NiFiClient } from 'nifi-analyzer';
import { z } from 'zod';
import type { ChangeLog } from '../agent/change-log.js';
import { defineChangeTool, defineTool, type PreparedChange, type AgentTool, type ToolContext } from '../agent/tool.js';
import { count, seconds } from '../agent/words.js';
import { digest } from '../changes/basis.js';
import { ChangeError, describe, findComponent, hasInvisible, hideValues, previewValue, quoteName, shownName, singleLine, type Found } from '../changes/resolve.js';
import { componentReference } from '../changes/steps.js';
import { componentTarget } from './targets.js';
import {
	MASK, readProcessor, supportsDynamicProperties, TIMING, updateProcessor,
	type Applied, type Config, type ConfigChange, type ProcessorSettings, type Property, type PropertyValue, type Restart, type Timing,
} from '../nifi/processor-config.js';

/** A duration as NiFi reads one: only the units it knows, in lower case. */
const DURATION = /^\d*\.?\d+\s*(ns|nanos?|nanoseconds?|ms|millis?|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)$/;
/** Quartz: seconds, minutes, hours, day of month, month, day of week, and a year if wanted. */
const CRON = /^\S+(\s+\S+){5,6}$/;
/** A value that refers to a parameter is checked by NiFi once the parameter is filled in. */
const PARAMETER = /#\{[^}]+\}/;
const SINGLE_LINE = /^[^\p{Cc}\u2028\u2029]*$/u;
const MAX_ALLOWED_SHOWN = 30;

const name = z.string().min(1).max(300).regex(SINGLE_LINE, 'must be a single line');
const duration = z.string().trim().regex(DURATION, 'must be a duration such as "30 sec" or "5 mins", with the unit in lower case');
const processorField = componentReference.describe('The processor: name, id, or path such as "Deliver / Slow enrich".');

export const updateFields = {
	processor: processorField,
	properties: z.record(name, z.string().max(100_000).nullable()).optional()
		.describe('New property values by name or display name, such as {"Batch Size": "100"}. null removes a value, so that the default applies again. A name the processor does not have adds a property of its own, where it accepts those.'),
	concurrent_tasks: z.number().int().min(1).max(1000).optional().describe('How many tasks may run at the same time.'),
	scheduling_strategy: z.enum(['TIMER_DRIVEN', 'CRON_DRIVEN', 'EVENT_DRIVEN']).optional().describe('EVENT_DRIVEN exists on NiFi 1 only, for some processors.'),
	scheduling_period: name.trim().optional().describe('The run schedule: a duration such as "5 sec" when timer driven, a Quartz cron expression such as "0 0 * * * ?" when cron driven.'),
	execution_node: z.enum(['ALL', 'PRIMARY']).optional().describe('In a cluster, run on all nodes or on the primary node only.'),
	run_duration_ms: z.number().int().min(0).max(2000).optional().describe('How long one task keeps working on FlowFiles, in milliseconds. 0 gives the lowest latency.'),
	penalty_duration: duration.optional().describe('How long a penalized FlowFile waits, such as "30 sec".'),
	yield_duration: duration.optional().describe('How long the processor pauses after it yields, such as "1 sec".'),
	bulletin_level: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR', 'NONE']).optional().describe('The lowest level of messages it reports as bulletins.'),
	comments: z.string().max(10_000).optional().describe('Its comments. An empty text removes them.'),
	auto_terminate: z.array(name).max(100).optional().describe('All relationships whose FlowFiles end here, after the change. [] for none.'),
};

type UpdateArgs = z.output<z.ZodObject<typeof updateFields>>;

/** The settings of one value each, in the order they are listed. */
const SETTINGS = [
	{ field: 'concurrent_tasks', key: 'concurrentlySchedulableTaskCount', label: 'concurrent tasks', unit: '' },
	{ field: 'scheduling_strategy', key: 'schedulingStrategy', label: 'scheduling strategy', unit: '' },
	{ field: 'scheduling_period', key: 'schedulingPeriod', label: 'run schedule', unit: '' },
	{ field: 'execution_node', key: 'executionNode', label: 'execution node', unit: '' },
	{ field: 'run_duration_ms', key: 'runDurationMillis', label: 'run duration', unit: ' ms' },
	{ field: 'penalty_duration', key: 'penaltyDuration', label: 'penalty duration', unit: '' },
	{ field: 'yield_duration', key: 'yieldDuration', label: 'yield duration', unit: '' },
	{ field: 'bulletin_level', key: 'bulletinLevel', label: 'bulletin level', unit: '' },
	{ field: 'comments', key: 'comments', label: 'comments', unit: '' },
] as const satisfies readonly { readonly field: keyof UpdateArgs; readonly key: keyof Config; readonly label: string; readonly unit: string }[];

type Change =
	| { readonly kind: 'property'; readonly property: Property; readonly value: string | null }
	| { readonly kind: 'setting'; readonly key: keyof Config; readonly label: string; readonly unit: string; readonly from: string | number; readonly to: string | number }
	| { readonly kind: 'ends'; readonly relationship: string; readonly ends: boolean };

export type PropertyChange = Extract<Change, { kind: 'property' }>;

interface Plan { readonly config: ConfigChange; readonly changes: readonly Change[] }

/** With other timing in tests, which cannot wait 30 seconds for threads. */
export function createProcessorSettingsTools(timing: Timing = TIMING): readonly AgentTool[] {
	return [
		defineTool({
			name: 'show_processor_settings',
			description: 'All settings of one processor: state, problems, scheduling, concurrent tasks, durations, bulletin level, relationships, and every property with its value, default, allowed values and whether it is required. Call it before update_processor_settings to learn the exact property names and allowed values. Secret values only show as set or not set.',
			input: { processor: processorField },
			changesNiFi: false,
			run: ({ processor }, { client }) => show(client, processor),
		}),
		defineChangeTool({
			name: 'update_processor_settings',
			description: 'Changes settings of one processor: property values, scheduling, concurrent tasks, durations, bulletin level, comments or auto-terminated relationships. Give only what should change; a property can be named by its name or display name, and null puts it back to its default. A running processor is stopped, changed and started again; a stopped or disabled one stays so.',
			input: updateFields,
			decide: true,
			targets: async ({ processor }, { client }) => [await componentTarget(client, processor, ['PROCESSOR'])],
			waitingFor: args => `change the settings of ${quoteName(args.processor)}`,
			prepare: (args, context) => prepareUpdate(args, context, timing),
		}),
	];
}

export const processorSettingsTools: readonly AgentTool[] = createProcessorSettingsTools();

// --- Showing ---------------------------------------------------------------------------------

async function show(client: NiFiClient, reference: string): Promise<string> {
	const found = await findComponent(client, reference, ['PROCESSOR']);
	const settings = await readProcessor(client, found.id);
	const own = await supportsDynamicProperties(client, settings).then(ownProperties, (error: unknown) =>
		`Whether it accepts properties of its own could not be read: ${singleLine(describeError(error))}`);

	return settingsText(settings, found, own);
}

const ownProperties = (accepts: boolean | null): string => {
	if (accepts === null) return 'NiFi does not say whether it accepts properties of its own.';

	return accepts ? 'It accepts properties of its own (dynamic properties): give update_processor_settings a new name to add one.' : 'It accepts no properties of its own (dynamic properties).';
};

function settingsText(s: ProcessorSettings, found: Found, own: string): string {
	const { config: c, supports } = s;
	const bundle = s.bundle ? `, version ${shownName(s.bundle.version)} (${shownName(s.bundle.group)}:${shownName(s.bundle.artifact)})` : '';

	return [
		`# ${shownName(s.name)}\n${describe(found)} · id ${s.id}\nType: ${shownName(s.type)}${bundle}`,
		`State: ${shownName(s.runStatus.toLowerCase())}${s.isStarting ? ', and NiFi starts it once it is valid' : ''}${s.activeThreads > 0 ? `, ${count(s.activeThreads, 'active thread')}` : ''}`,
		s.validationErrors.length > 0 && `Problems:\n${bullets(s.validationErrors)}`,
		`Scheduling: ${shownName(c.schedulingStrategy)} every ${quoteName(c.schedulingPeriod)}, ${count(c.concurrentlySchedulableTaskCount, 'concurrent task')}${supports.parallel ? '' : ' (it allows only 1)'}`
		+ `, execution node ${shownName(c.executionNode)}${supports.primaryNodeOnly ? ' (it runs on the primary node only)' : ''}. Possible strategies: ${strategiesOf(s).join(', ')}`,
		`Run duration ${c.runDurationMillis} ms${supports.batching ? '' : ' (not supported)'}, penalty duration ${quoteName(c.penaltyDuration)}, yield duration ${quoteName(c.yieldDuration)}, bulletin level ${shownName(c.bulletinLevel)}`,
		`Relationships: ${s.relationships.map(r => `${quoteName(r.name)}${r.autoTerminate ? ' (auto-terminated)' : ''}`).join(', ') || 'none'}`,
		s.retry && `Retry: ${count(s.retry.count, 'time')} on ${s.retry.relationships.map(quoteName).join(', ')}, ${shownName(s.retry.backoff)}, at most ${quoteName(s.retry.maxBackoff)} between tries`,
		c.comments && `Comments: ${shownName(c.comments)}`,
		own,
		s.properties.length > 0 ? `Properties:\n${s.properties.map(p => `- ${propertyLine(p)}`).join('\n')}` : 'It has no properties.',
	].filter(Boolean).join('\n');
}

function propertyLine(p: Property): string {
	const label = p.displayName === p.name ? quoteName(p.name) : `${quoteName(p.displayName)} (name ${quoteName(p.name)})`;
	const value = p.current.sensitive ? (p.current.isSet ? 'set' : 'not set') : (p.current.value === null ? 'not set' : quoteName(p.current.value));
	const notes = [
		p.current.sensitive ? 'sensitive' : p.defaultValue !== null && `default ${quoteName(p.defaultValue)}`,
		p.allowedValues.length > 0 && `allowed: ${allowedList(p)}`,
		p.required && 'required',
		p.dynamic && 'its own',
	];

	return [`${label}: ${value}`, ...notes.filter(Boolean)].join(' · ');
}

function allowedList({ allowedValues }: Property): string {
	const shown = allowedValues.slice(0, MAX_ALLOWED_SHOWN).map(a => a.displayName === a.value ? quoteName(a.value) : `${quoteName(a.displayName)} = ${quoteName(a.value)}`);
	const hidden = allowedValues.length - shown.length;

	return `${shown.join(', ')}${hidden > 0 ? `, and ${hidden} more` : ''}`;
}

const strategiesOf = ({ supports }: ProcessorSettings): readonly string[] => ['TIMER_DRIVEN', 'CRON_DRIVEN', ...supports.eventDriven ? ['EVENT_DRIVEN'] : []];
const bullets = (lines: readonly string[]): string => lines.map(line => `- ${singleLine(line)}`).join('\n');

// --- Planning: everything is checked before anything changes ---------------------------------

async function prepareUpdate(args: UpdateArgs, { client, changes: log }: ToolContext, timing: Timing): Promise<PreparedChange | string> {
	const isEmpty = Object.keys(args.properties ?? {}).length === 0 && args.auto_terminate === undefined && SETTINGS.every(({ field }) => args[field] === undefined);

	if (isEmpty) throw new ChangeError(`Give at least one setting to change: properties, ${SETTINGS.map(s => s.field).join(', ')} or auto_terminate.`);

	const found = await findComponent(client, args.processor, ['PROCESSOR']);
	const text = describe(found);
	const before = await readProcessor(client, found.id);

	if (!before.canWrite) throw new ChangeError(`This NiFi user may not change ${text}.`);

	const plan = await planChange(client, before, args, found);

	if (plan.changes.length === 0) return `Nothing to change: ${text} already has these settings.`;

	const restart = before.state === 'RUNNING' ? ' Stop it first and start it again afterwards.' : '';

	return {
		summary: `Change ${text}: ${plan.changes.map(c => phrase(c, before, true)).join(', ')}.${restart}`,
		basis: digest([found.id, before.revision, before.state, before.isStarting, plan.config]),
		references: { processor: before.id },
		touches: [found.id],
		async run(requireComplete = false) {
			const applied = await updateProcessor(client, before, plan.config, timing);

			return report(hideSecrets(applied, plan.changes), plan.changes, { text, log, timing, before, requireComplete });
		},
	};
}

async function planChange(client: NiFiClient, before: ProcessorSettings, args: UpdateArgs, found: Found): Promise<Plan> {
	const text = describe(found);
	const given = args.properties ?? {};
	const hasUnknown = Object.keys(given).some(key => findProperty(before.properties, key) === null);
	const acceptsOwn = hasUnknown ? await supportsDynamicProperties(client, before) : null;

	const changes = [
		...planProperties(before.properties, given, acceptsOwn, text),
		...planSettings(before, args, text),
		...planEnds(before, args.auto_terminate, text),
	];

	await refuseConnectedEnds(client, found, changes);
	const properties = changes.flatMap(c => c.kind === 'property' ? [[c.property.name, c.value] as const] : []);
	const settings = Object.fromEntries(changes.flatMap(c => c.kind === 'setting' ? [[c.key, c.to] as const] : [])) as Partial<Config>;
	const ends = new Map(changes.flatMap(c => c.kind === 'ends' ? [[c.relationship, c.ends] as const] : []));

	return {
		changes,
		config: {
			...properties.length > 0 && { properties: Object.fromEntries(properties) },
			...settings,
			...ends.size > 0 && { autoTerminatedRelationships: before.relationships.filter(r => ends.get(r.name) ?? r.autoTerminate).map(r => r.name) },
		},
	};
}

/** What setting these properties changes, for a processor, a controller service or a type of either. `text` names it. */
export function planProperties(existing: readonly Property[], given: Readonly<Record<string, string | null>>, acceptsOwn: boolean | null, text: string): PropertyChange[] {
	const wanted = Object.entries(given).map(([key, value]) => ({ key, value, property: findProperty(existing, key) }));
	const named = wanted.map(w => w.property?.name ?? w.key);
	const twice = wanted.find((_, i) => named.indexOf(named[i] ?? '') !== i);

	if (twice) throw new ChangeError(`${quoteName(twice.property?.displayName ?? twice.key)} is named twice in properties. Give each property once.`);

	return wanted.flatMap(w => planProperty(existing, w, acceptsOwn, text));
}

/** By name or display name, then regardless of case. Never guesses between several. */
function findProperty(properties: readonly Property[], key: string): Property | null {
	const exact = properties.find(p => p.name === key) ?? properties.find(p => p.displayName === key);

	if (exact) return exact;

	const loose = properties.filter(p => same(p.name, key) || same(p.displayName, key));

	if (loose.length > 1) throw new ChangeError(`${quoteName(key)} fits several properties: ${loose.map(p => quoteName(p.displayName)).join(', ')}. Use the exact name.`);

	return loose[0] ?? null;
}

function planProperty(
	existing: readonly Property[], { key, value, property }: { readonly key: string; readonly value: string | null; readonly property: Property | null }, acceptsOwn: boolean | null, text: string
): PropertyChange[] {
	if (value === MASK) throw new ChangeError(`${quoteName(key)}: “${MASK}” is how NiFi hides a secret value. Give the real value, or leave the property out to keep the one it has.`);

	if (!property) return [newProperty(existing, key, value, acceptsOwn, text)];

	const next = value === null ? null : allowedValue(property, value);
	// A secret cannot be compared, so a new one is always sent.
	const isSame = property.current.sensitive ? next === null && !property.current.isSet : isShown(property.current, next, property.defaultValue);

	if (isSame) return [];

	if (next === null && property.required) {
		const instead = property.defaultValue === null ? '' : `, such as its default ${quoteName(property.defaultValue)}`;

		throw new ChangeError(`${quoteName(property.displayName)} is required, so NiFi keeps its value. Give a new value instead${instead}.`);
	}

	return [{ kind: 'property', property, value: next }];
}

/** Whether a property shows as `value` would make it. NiFi shows the default of a property without a value. */
function isShown(current: PropertyValue, value: string | null, defaultValue: string | null): boolean {
	return current.sensitive ? current.isSet === (value !== null) : current.value === (value ?? defaultValue);
}

function newProperty(existing: readonly Property[], key: string, value: string | null, acceptsOwn: boolean | null, text: string): PropertyChange {
	const names = existing.length > 0 ? `Its properties: ${existing.map(p => quoteName(p.displayName)).join(', ')}.` : 'It has no properties.';

	if (value === null) throw new ChangeError(`${capital(text)} has no property ${quoteName(key)} to remove. ${names}`);

	if (acceptsOwn !== true) {
		const why = acceptsOwn === false ? 'it accepts no properties of its own' : 'NiFi does not say whether it accepts properties of its own';

		throw new ChangeError(`${capital(text)} has no property ${quoteName(key)}, and ${why}. ${names}`);
	}

	// What is created must look in NiFi as it does in the change log.
	if (hasInvisible(key) || /[“”]/u.test(key)) throw new ChangeError('The name of a new property must not contain invisible characters or curly double quotes.');

	return { kind: 'property', property: { name: key, displayName: key, current: { sensitive: false, value: null }, defaultValue: null, allowedValues: [], required: false, dynamic: true }, value };
}

function allowedValue(property: Property, value: string): string {
	const { allowedValues } = property;

	if (allowedValues.length === 0 || PARAMETER.test(value)) return value;

	const match = allowedValues.find(a => a.value === value) ?? allowedValues.find(a => same(a.value, value) || same(a.displayName, value));

	if (match) return match.value;

	throw new ChangeError(`${property.current.sensitive ? 'The value given' : quoteName(value)} is not allowed for ${quoteName(property.displayName)}. Allowed: ${allowedList(property)}.`);
}

function planSettings(before: ProcessorSettings, args: UpdateArgs, text: string): Change[] {
	const { supports, config } = before;
	const strategies = strategiesOf(before);

	if ((args.concurrent_tasks ?? 1) > 1 && !supports.parallel) throw new ChangeError(`${capital(text)} runs one task at a time: NiFi allows only 1 concurrent task for it.`);

	if (args.execution_node === 'ALL' && supports.primaryNodeOnly) throw new ChangeError(`${capital(text)} runs on the primary node only.`);

	if ((args.run_duration_ms ?? 0) > 0 && !supports.batching) throw new ChangeError(`${capital(text)} has no run duration.`);

	if (args.scheduling_strategy && !strategies.includes(args.scheduling_strategy)) {
		throw new ChangeError(`${capital(text)} cannot be ${args.scheduling_strategy}. It can only be scheduled ${[strategies.slice(0, -1).join(', '), strategies.at(-1)].join(' or ')}.`);
	}

	if (args.scheduling_strategy || args.scheduling_period) checkPeriod(args.scheduling_strategy ?? config.schedulingStrategy, args.scheduling_period ?? config.schedulingPeriod);

	return SETTINGS.flatMap(({ field, key, label, unit }): Change[] => {
		const to = args[field];

		return to === undefined || to === config[key] ? [] : [{ kind: 'setting', key, label, unit, from: config[key], to }];
	});
}

export function checkPeriod(strategy: string, period: string): void {
	if (PARAMETER.test(period)) return;

	if (strategy === 'TIMER_DRIVEN' && !DURATION.test(period)) {
		throw new ChangeError(`A TIMER_DRIVEN processor needs a duration as scheduling_period, such as “5 sec”, not ${quoteName(period)}.`);
	}

	if (strategy === 'CRON_DRIVEN' && !CRON.test(period)) {
		throw new ChangeError(`A CRON_DRIVEN processor needs a Quartz cron expression as scheduling_period, such as “0 0 * * * ?”, not ${quoteName(period)}.`);
	}
}

function planEnds(before: ProcessorSettings, wanted: readonly string[] | undefined, text: string): Change[] {
	if (!wanted) return [];

	const ends = new Set(wanted.map(relationship => {
		const found = before.relationships.find(r => r.name === relationship) ?? before.relationships.find(r => same(r.name, relationship));

		if (!found) throw new ChangeError(`${capital(text)} has no relationship ${quoteName(relationship)}. It has: ${before.relationships.map(r => quoteName(r.name)).join(', ') || 'none'}.`);

		return found.name;
	}));

	return before.relationships.flatMap((r): Change[] => ends.has(r.name) === r.autoTerminate ? [] : [{ kind: 'ends', relationship: r.name, ends: ends.has(r.name) }]);
}

/** NiFi does not end a relationship at the processor while a connection takes its FlowFiles on. */
async function refuseConnectedEnds(client: NiFiClient, found: Found, changes: readonly Change[]): Promise<void> {
	const ending = changes.flatMap(c => c.kind === 'ends' && c.ends ? [c.relationship] : []);

	if (ending.length === 0) return;

	const { connections } = await getGroupFlow(client, found.groupId ?? 'root');
	const connected = ending.filter(relationship => connections.some(c => c.source.id === found.id && c.relationships.includes(relationship)));

	if (connected.length === 0) return;

	const them = connected.length === 1 ? 'it' : 'them';

	throw new ChangeError(`${capital(describe(found))} has a connection for ${connected.map(quoteName).join(', ')}, so NiFi cannot auto-terminate ${them}. Remove the connection first, or leave ${them} out of auto_terminate.`);
}

// --- Reporting: only what NiFi shows afterwards is recorded ---------------------------------

// A rejection or validation message can repeat the supplied value. Mask it before building either report.
function hideSecrets(applied: Applied, changes: readonly Change[]): Applied {
	const secrets = changes.flatMap(c => c.kind === 'property' && c.property.current.sensitive && c.value ? [c.value] : []);

	if (secrets.length === 0) return applied;

	const hide = hideValues(secrets);

	if (applied.kind === 'not-stopped') return { ...applied, error: hide(applied.error) };

	const restart = applied.restart.kind === 'invalid' ? { ...applied.restart, problems: applied.restart.problems.map(hide) }
		: (applied.restart.kind === 'not-started' ? { ...applied.restart, reason: hide(applied.restart.reason) } : applied.restart);

	if (applied.kind === 'busy') return { ...applied, restart };

	if (applied.kind !== 'sent') return { ...applied, error: hide(applied.error), restart };

	const after = { ...applied.after, validationErrors: applied.after.validationErrors.map(hide) };

	return { ...applied, after, failure: applied.failure && hide(applied.failure), restart };
}

interface Reporting { readonly requireComplete: boolean; readonly text: string; readonly log: ChangeLog; readonly timing: Timing; readonly before: ProcessorSettings }

const RESTART_LOG: Readonly<Record<Restart['kind'], string>> = {
	'was-not-running': '', 'waits-until-valid': '; NiFi starts it once it is valid, as it was waiting to', started: '; stopped and started again',
	invalid: '; stopped, and left stopped because it is now invalid', 'not-started': '; stopped, and could not be started again',
};
/** Why a processor that ran before is stopped now. */
const LEFT_STOPPED: Readonly<Record<Restart['kind'], string | null>> = {
	'was-not-running': null, 'waits-until-valid': null, started: null, invalid: 'it stays stopped because it is invalid', 'not-started': 'it could not be started again',
};
const stoppedOnly = (text: string, restart: Restart): string => `Stopped ${text} to change its settings, but nothing changed and ${LEFT_STOPPED[restart.kind]}.`;

function report(applied: Applied, changes: readonly Change[], reporting: Reporting): string {
	const { text, log, timing } = reporting;

	switch (applied.kind) {
		case 'not-stopped':
			throw new ChangeError(`NiFi did not stop ${text}, so nothing was changed: ${applied.error}`);
		case 'busy':
		case 'not-sent': {
			const { restart } = applied;
			const what = applied.kind === 'not-sent'
				? `NiFi did not make the change: ${applied.error}`
				: `Nothing was changed: ${count(applied.threads, 'thread')} of ${text} ${applied.threads === 1 ? 'was' : 'were'} still active ${seconds(timing.stopMs)} after it was stopped. Try again when it is less busy.`;

			if (LEFT_STOPPED[restart.kind]) log.record(stoppedOnly(text, restart));

			throw new ChangeError(`${what}\n${restartText(restart)}`);
		}

		case 'unknown':
			// NiFi may have made it all the same, so it is listed.
			log.record(`Failed: change of ${text}${RESTART_LOG[applied.restart.kind]}. ${singleLine(applied.error)}`);
			throw new ChangeError(`It is not known whether ${text} changed, so look in NiFi before you try again: ${applied.error} ${restartText(applied.restart)}`);
		case 'sent':
			return sent(applied, changes, reporting);
	}
}

function sent({ after, failure, restart }: Extract<Applied, { kind: 'sent' }>, changes: readonly Change[], { text, log, before, requireComplete }: Reporting): string {
	// When NiFi answered with an error, what showed already before proves nothing, such as a secret that was set.
	const isProven = (change: Change): boolean => took(change, after) && (failure === null || !took(change, before));
	const confirmed = changes.filter(isProven);
	const missed = changes.filter(c => !isProven(c)).map(c => `- ${phrase(c, after)}: it shows ${shows(c, after)}`).join('\n');
	const isInvalid = (restart.kind === 'was-not-running' || restart.kind === 'waits-until-valid') && after.validationErrors.length > 0;
	const state = `${restartText(restart)}${isInvalid ? ` It is invalid now:\n${bullets(after.validationErrors)}` : ''}`;

	if (confirmed.length === 0) {
		// A secret set again shows as before, so NiFi may have made that part all the same.
		if (failure !== null && changes.some(c => took(c, after))) log.record(`Failed: change of ${text}${RESTART_LOG[restart.kind]}. ${singleLine(failure)}`);
		else if (LEFT_STOPPED[restart.kind]) log.record(stoppedOnly(text, restart));

		const why = failure ? `What NiFi shows now does not confirm the change, and NiFi answered with an error: ${failure}` : 'NiFi accepted the change, but none of it shows:';

		throw new ChangeError(`${why}\n${missed}\n${state}`);
	}

	const line = `Changed ${text}: ${confirmed.map(c => phrase(c, after)).join(', ')}${RESTART_LOG[restart.kind]}.`;

	log.record(line);
	const result = [line, missed && `Not confirmed:\n${missed}`, failure && `NiFi answered with an error all the same: ${failure}`, state].filter(Boolean).join('\n');

	if (requireComplete && (missed || failure || LEFT_STOPPED[restart.kind])) throw new ChangeError(result);

	return result;
}

function restartText(restart: Restart): string {
	switch (restart.kind) {
		case 'was-not-running': return 'It was not running and stays so.';
		case 'waits-until-valid': return 'It was waiting to start once it is valid, so NiFi starts it as soon as it is.';
		case 'started': return 'It was stopped for the change and runs again.';
		case 'invalid': return `It was stopped for the change and stays stopped, because it is now invalid:\n${bullets(restart.problems)}`;
		case 'not-started': return `It was stopped for the change, but could not be started again: ${singleLine(restart.reason)}`;
	}
}

/** Whether a property shows the value it was given. */
export function propertyTook({ property, value }: PropertyChange, after: readonly Property[]): boolean {
	const now = after.find(p => p.name === property.name);

	return now ? isShown(now.current, value, now.defaultValue) : value === null;
}

/** Secrets count as done when they are set or empty as asked, since their value cannot be read. */
function took(change: Change, after: ProcessorSettings): boolean {
	switch (change.kind) {
		case 'property': return propertyTook(change, after.properties);
		case 'setting': return after.config[change.key] === change.to;
		case 'ends': return after.relationships.find(r => r.name === change.relationship)?.autoTerminate === change.ends;
	}
}

function shows(change: Change, after: ProcessorSettings): string {
	switch (change.kind) {
		case 'property': {
			const now = after.properties.find(p => p.name === change.property.name)?.current;

			// A secret that was set already cannot show whether it is the new one.
			if (now?.sensitive) return now.isSet ? `set${change.value === null ? '' : ', as before, and NiFi hides which value'}` : 'not set';

			return now?.value === null || now?.value === undefined ? 'no value' : quoteName(now.value);
		}

		case 'setting': {
			const now = after.config[change.key];

			return typeof now === 'number' ? `${now}` : quoteName(now);
		}

		case 'ends': return after.relationships.find(r => r.name === change.relationship)?.autoTerminate ? 'auto-terminated' : 'not auto-terminated';
	}
}

/** A preview must show the exact value. The change log and the result can abbreviate it. */
function phrase(change: Change, after: ProcessorSettings, preview = false): string {
	const showValue = preview ? previewValue : quoteName;

	switch (change.kind) {
		case 'property': {
			const label = quoteName(change.property.displayName);
			const isSecret = change.property.current.sensitive || after.properties.some(p => p.name === change.property.name && p.current.sensitive);

			if (isSecret) return `${label} ${change.value === null ? 'emptied' : 'set'}`;

			if (change.value === null) return `${label} ${change.property.dynamic ? 'removed' : 'back to its default'}`;

			return `${label} to ${showValue(change.value)}`;
		}

		case 'setting':
			if (change.key === 'comments') return change.to === '' ? 'comments removed' : `comments to ${showValue(String(change.to))}`;

			if (preview && typeof change.to === 'string') return `${change.label} ${shownName(String(change.from))} → ${showValue(change.to)}`;

			return `${change.label} ${shownName(String(change.from))}${change.unit} → ${shownName(String(change.to))}${change.unit}`;
		case 'ends': return `${quoteName(change.relationship)} ${change.ends ? 'auto-terminated' : 'no longer auto-terminated'}`;
	}
}

const capital = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
