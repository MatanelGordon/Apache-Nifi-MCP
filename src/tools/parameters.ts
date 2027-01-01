import { getGroupFlow, mapLimit, type NiFiClient, NiFiError } from 'nifi-analyzer';
import { z } from 'zod';
import { defineChangeTool, defineTool, type PreparedChange, type AgentTool, type ChangeTarget, type ToolContext } from '../agent/tool.js';
import { count } from '../agent/words.js';
import { digest } from '../changes/basis.js';
import { ChangeError, hideValues, NOT_FOUND, previewValue, quoteName, shownName, shownPath, singleLine } from '../changes/resolve.js';
import {
	getParameterContext, isActive, listParameterContexts, updateParameters,
	type ContextReference, type Parameter, type ParameterChange, type ParameterContext, type ParameterContextSummary,
	type ReferencingComponent, type UpdateOutcome,
} from '../nifi/parameters.js';
import { watchWrites } from '../nifi/writes.js';
import { pathOf } from './format.js';

/** Each path takes a request, so with more groups than this the rest are shown by name. */
const MAX_PATHS = 10;
const MAX_PARALLEL_READS = 5;
const MAX_SHOWN_VALUE = 500;
const MAX_NAMED_CONTEXTS = 30;
const MAX_NAMED_STOPPED = 10;

const singleLineText = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\u2028\u2029]*$/u, 'must be a single line');
const contextField = singleLineText(300).describe('Name or id of the parameter context. list_parameter_contexts shows them all.');

const parameterFields = z.object({
	name: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9 ._-]+$/, 'may only contain letters, digits, spaces, dots, dashes and underscores')
		.describe('Name of the parameter, exactly as in NiFi.'),
	value: z.string().max(100_000).nullable().describe('The new value. null removes the value but keeps the parameter.'),
	sensitive: z.boolean().optional().describe('Only for a new parameter: true for a password, token or other secret. Default false.'),
	description: z.string().max(2000).optional().describe('A new description. The old one stays when left out.'),
});

type Wanted = z.output<typeof parameterFields>;

/** What is sent for one parameter, and what to say about it. */
interface Planned extends ParameterChange {
	readonly isNew: boolean;
	readonly hasNewDescription: boolean;
}

interface Use { readonly component: ReferencingComponent; readonly parameter: string }

export const parameterTools: readonly AgentTool[] = [
	defineTool({
		name: 'list_parameter_contexts',
		description: 'Lists every parameter context with its number of parameters, the contexts it inherits from and the process groups that use it. Start here to find where a parameter is defined.',
		input: {},
		changesNiFi: false,
		run: async (_args, { client }) => listText(client, await listParameterContexts(client)),
	}),
	defineTool({
		name: 'show_parameter_context',
		description: 'Shows one parameter context: each parameter with its value, description, whether it is sensitive, inherited or from a parameter provider, and the components that use the parameters with their state. Values of sensitive parameters are never shown.',
		input: { context: contextField },
		changesNiFi: false,
		run: async ({ context }, { client }) => showText(client, await getParameterContext(client, findContext(await listParameterContexts(client), context).id)),
	}),
	defineChangeTool({
		name: 'set_parameters',
		description: 'Sets parameters of one parameter context: an existing one gets the new value, a missing one is added. NiFi stops and restarts the components that use them by itself. Parameters cannot be deleted here, and NiFi cannot change whether an existing parameter is sensitive.',
		input: {
			context: contextField,
			parameters: z.array(parameterFields).min(1).max(50).describe('The parameters to set, 1 to 50.'),
		},
		decide: true,
		targets: ({ context, parameters }, { client }) => parameterTargets(client, context, parameters),
		waitingFor: ({ context }) => `set parameters in context ${quoteName(context)}`,
		prepare: ({ context, parameters }, toolContext) => prepareParameters(toolContext, context, parameters),
	}),
];

/** Each parameter is named by itself, or by its context. */
async function parameterTargets(client: NiFiClient, reference: string, wanted: readonly Wanted[]): Promise<readonly ChangeTarget[]> {
	const context = findContext(await listParameterContexts(client), reference);
	const names = [context.name ?? '', context.id];

	return wanted.map(item => ({ label: `parameter ${quoteName(item.name)} in context ${nameOf(context)}`, names: [item.name, ...names] }));
}

/** Finds one context by id or name. Names are unique in NiFi, but only with the same upper and lower case. */
function findContext(contexts: readonly ParameterContextSummary[], reference: string): ParameterContextSummary {
	const text = reference.trim();
	const byId = contexts.find(context => context.id.toLowerCase() === text.toLowerCase());

	if (byId) return byId;

	const named = contexts.filter(context => context.name?.trim().toLowerCase() === text.toLowerCase());
	const exact = named.filter(context => context.name === text);
	const [only, ...others] = exact.length === 1 ? exact : named;

	if (only && others.length === 0) return only;

	if (only) throw new ChangeError(`${quoteName(text)} matches several parameter contexts. Use the id of the one meant:\n${named.map(context => `- ${nameOf(context)}, id ${context.id}`).join('\n')}`);

	const names = contexts.flatMap(context => (context.name === null ? [] : [quoteName(context.name)])).slice(0, MAX_NAMED_CONTEXTS);

	throw new ChangeError(`${NOT_FOUND} parameter context called ${quoteName(text)} that this NiFi user can see. ${names.length > 0 ? `The contexts are: ${names.join(', ')}.` : 'It sees none.'}`);
}

async function listText(client: NiFiClient, contexts: readonly ParameterContextSummary[]): Promise<string> {
	if (contexts.length === 0) return 'This NiFi has no parameter contexts that this user can see.';

	const paths = await groupPaths(client, contexts.flatMap(context => context.boundGroups));
	const lines = contexts.map(context => {
		if (context.name === null) return `- id ${context.id}: no permission to view it`;

		const facts = [
			count(context.parameterCount, 'parameter'),
			context.inheritsFrom.length > 0 && `inherits from ${context.inheritsFrom.map(referenceName).join(', ')}`,
			context.provider !== null && `from the parameter provider ${quoteName(context.provider)}`,
			`used by ${groupsText(context.boundGroups, paths)}`,
		];

		return `- ${quoteName(context.name)}: ${facts.filter(Boolean).join(', ')} · id ${context.id}${context.description ? ` · ${shownName(context.description)}` : ''}`;
	});

	return `${count(contexts.length, 'parameter context')}\n${lines.join('\n')}`;
}

async function showText(client: NiFiClient, context: ParameterContext): Promise<string> {
	const paths = await groupPaths(client, context.boundGroups);
	const header = [
		`# Parameter context ${nameOf(context)}\nid ${context.id}`,
		context.description && `Description: ${shownName(context.description)}`,
		context.inheritsFrom.length > 0 && `Inherits from ${context.inheritsFrom.map(referenceName).join(', ')}, in this order.`,
		context.provider !== null && `Its parameters come from the parameter provider ${quoteName(context.provider)}, so they cannot be set here.`,
		`Used by ${groupsText(context.boundGroups, paths)}.`,
	];
	const parameters = context.parameters.length > 0 ? context.parameters.map(parameterLine).join('\n') : 'It has none.';

	return [header.filter(Boolean).join('\n'), `## Parameters\n${parameters}`, usersText(context.parameters)].join('\n\n');
}

function parameterLine(parameter: Parameter): string {
	const facts = [
		valueText(parameter),
		parameter.inheritedFrom && `inherited from ${referenceName(parameter.inheritedFrom)}`,
		parameter.provided && 'from the parameter provider',
		parameter.referencedBy.length > 0 && `used by ${count(parameter.referencedBy.length, 'component')}`,
		parameter.description && `description: ${shownName(parameter.description)}`,
	];

	return `- ${quoteName(parameter.name)}: ${facts.filter(Boolean).join(' · ')}`;
}

function valueText({ sensitive, hasValue, value, assets }: Parameter): string {
	if (sensitive) return hasValue ? 'sensitive, set' : 'sensitive, not set';

	if (assets.length > 0) return `points to the ${assets.length === 1 ? 'asset' : 'assets'} ${assets.map(quoteName).join(', ')}`;

	return value === null ? 'no value' : shownValue(value);
}

/** As JSON, so that line breaks, quotes and an empty value can be seen. Invisible characters are written out, too. */
function shownValue(value: string): string {
	// oxlint-disable-next-line unicorn/prefer-code-point -- The existing JSON display writes a UTF-16 code unit; code points would change supplementary-character output.
	const shown = JSON.stringify(value.slice(0, MAX_SHOWN_VALUE)).replaceAll(/[\p{Cf}\u2028\u2029]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

	return value.length > MAX_SHOWN_VALUE ? `${shown}… (${value.length} characters)` : shown;
}

/** One line per component, with every parameter of this context that it uses. */
function usersText(parameters: readonly Parameter[]): string {
	const uses: readonly Use[] = parameters.flatMap(parameter => parameter.referencedBy.map(component => ({ component, parameter: parameter.name })));

	if (uses.length === 0) return 'No component uses these parameters.';

	const lines = [...Map.groupBy(uses, use => use.component.id).values()].map(group => {
		const { component } = group[0]!;

		return `- ${componentText(component)}: ${component.state.toLowerCase()} · uses ${group.map(use => quoteName(use.parameter)).join(', ')}`;
	});

	return `## Components that use them\n${lines.join('\n')}`;
}

/** `processor “Tag order” in group “Ingest”` */
function componentText(component: ReferencingComponent): string {
	const place = component.groupName === null ? '' : ` in group ${quoteName(component.groupName)}`;

	return `${component.kind.toLowerCase().replaceAll('_', ' ')} ${quoteName(component.name)}${place}`;
}

/** The full path of each group, as far as it is cheap to read. */
async function groupPaths(client: NiFiClient, groups: readonly ContextReference[]): Promise<ReadonlyMap<string, string>> {
	const ids = [...new Set(groups.map(group => group.id))].slice(0, MAX_PATHS);
	const paths = await mapLimit(ids, MAX_PARALLEL_READS, async id => {
		// The path only tells groups of the same name apart. Without it, the name is shown.
		const flow = await getGroupFlow(client, id).catch(() => null);

		return flow ? [[id, shownPath(pathOf(flow))] as const] : [];
	});

	return new Map(paths.flat());
}

function groupsText(groups: readonly ContextReference[], paths: ReadonlyMap<string, string>): string {
	if (groups.length === 0) return 'no process group';

	return groups.map(group => paths.get(group.id) ?? (group.name === null ? `the group with id ${group.id}` : shownName(group.name))).join(', ');
}

const nameOf = (context: { readonly id: string; readonly name: string | null }): string => quoteName(context.name ?? context.id);
const referenceName = (reference: ContextReference): string => (reference.name === null ? `the context with id ${reference.id}` : quoteName(reference.name));

async function prepareParameters({ client, changes, forPlan }: ToolContext, reference: string, wanted: readonly Wanted[]): Promise<PreparedChange | string> {
	const contexts = await listParameterContexts(client);
	const before = await getParameterContext(client, findContext(contexts, reference).id);
	const name = nameOf(before);

	if (before.provider !== null) {
		throw new ChangeError(`The parameters of context ${name} come from the parameter provider ${quoteName(before.provider)}, and NiFi does not let them be set by hand. They can be changed where the provider takes them from, and then fetched again in NiFi.`);
	}

	const problems = wanted.flatMap((item, index) => refusal(before, item, index, wanted) ?? []);

	if (problems.length > 0) throw new ChangeError(`Nothing was changed. ${problems.join(' ')}`);

	const planned = wanted.map(item => toPlanned(before, item));
	const pending = planned.filter(item => !isUnchanged(item, ownParameter(before, item.name)));
	const unchanged = planned.filter(item => !pending.includes(item));

	if (pending.length === 0) return `Nothing to change: ${namesText(unchanged)} in context ${name} already ${unchanged.length === 1 ? 'has this value' : 'have these values'}.`;

	const affected = forPlan ? await usersOfParameters(client, contexts, before, pending) : [];
	const hide = hider(pending);
	const details = pending.map(item => {
		const value = item.sensitive || item.value === null ? '' : ` to ${previewValue(hide(item.value))}`;
		const description = item.hasNewDescription ? ` with description ${previewValue(hide(item.description ?? ''))}` : '';

		return `${hide(namesText([item], true))}${value}${description}`;
	});

	return {
		summary: `Set ${details.join(', ')} in context ${hide(name)}. NiFi stops and restarts the components that use them.`,
		basis: digest([before.id, before.revision, pending, affected]),
		references: { context: before.id },
		touches: [before.id, ...affected],
		run: () => setParameters(client, changes, before, pending, unchanged),
	};
}

// NiFi can restart a processor even when it uses the parameter through another context.
// Its revision can then change even if it ends up running just as before.
async function usersOfParameters(
	client: NiFiClient, contexts: readonly ParameterContextSummary[], before: ParameterContext, pending: readonly Planned[]
): Promise<string[]> {
	const links = contexts.flatMap(context => context.inheritsFrom.map(parent => ({ parent: parent.id, id: context.id })));
	const children = Map.groupBy(links, child => child.parent);
	const family = new Set([before.id]);

	for (const id of family) {
		for (const child of children.get(id) ?? []) family.add(child.id);
	}

	const names = new Set(pending.map(item => item.name));
	const users = await mapLimit([...family], MAX_PARALLEL_READS, async id => {
		const context = id === before.id ? before : await getParameterContext(client, id);

		return context.parameters
			.filter(parameter => names.has(parameter.name) && (id === before.id || parameter.inheritedFrom?.id === before.id))
			.flatMap(parameter => parameter.referencedBy.map(component => component.id));
	});

	return [...new Set(users.flat())].sort();
}

async function setParameters(client: NiFiClient, changes: ToolContext['changes'], before: ParameterContext, pending: readonly Planned[], unchanged: readonly Planned[]): Promise<string> {
	const name = nameOf(before);
	const hide = hider(pending);
	const watched = watchWrites(client);
	let outcome: UpdateOutcome;

	try {
		outcome = await updateParameters(watched.client, before, pending);
	} catch (error) {
		if (!(error instanceof NiFiError)) throw error;

		const shown = new NiFiError(error.kind, hide(error.message), error.status);

		// NiFi may be changing the parameters even if its answer was lost or lacked a request id.
		if (watched.mayHaveChanged()) changes.record(`Failed: ${setText(pending)} in context ${name}. ${singleLine(shown.message)}`);

		throw shown;
	}

	const notes = [
		...unchanged.map(item => `Note: ${quoteName(item.name)} already had this value.`),
		...(outcome.notRemoved === null ? [] : [`Note: NiFi kept its update request (${singleLine(outcome.notRemoved)}).`]),
	];

	try {
		return hide([await settle(client, before, pending, outcome, line => changes.record(hide(line))), ...notes].join('\n'));
	} catch (error) {
		throw error instanceof ChangeError ? new ChangeError(hide(error.message)) : error;
	}
}

/** Why NiFi would refuse a parameter, or why it should not be changed here. */
function refusal(context: ParameterContext, item: Wanted, index: number, wanted: readonly Wanted[]): string | null {
	const name = quoteName(item.name);

	if (wanted.findIndex(other => other.name === item.name) !== index) return `${name} is listed more than once.`;

	const existing = context.parameters.find(parameter => parameter.name === item.name);

	if (existing?.inheritedFrom) return `${name} is inherited from the context ${referenceName(existing.inheritedFrom)}: set it there, which changes it for every context that inherits it.`;

	if (existing?.provided) return `${name} comes from a parameter provider, and NiFi does not let it be set by hand.`;

	if (existing && item.sensitive !== undefined && item.sensitive !== existing.sensitive) {
		return `${name} is ${existing.sensitive ? '' : 'not '}sensitive, and NiFi cannot change that for an existing parameter. Leave out "sensitive", or ask the user to delete the parameter in NiFi and add it again.`;
	}

	return null;
}

function toPlanned(context: ParameterContext, item: Wanted): Planned {
	const existing = ownParameter(context, item.name);

	return {
		name: item.name,
		value: item.value,
		sensitive: existing?.sensitive ?? item.sensitive ?? false,
		// NiFi clears the description when none is sent.
		description: item.description ?? (existing?.description || null),
		isNew: !existing,
		hasNewDescription: item.description !== undefined,
	};
}

const ownParameter = (context: ParameterContext, name: string): Parameter | undefined =>
	context.parameters.find(parameter => parameter.name === name && parameter.inheritedFrom === null);

/** The value of a sensitive parameter cannot be compared, so a new one is always sent. */
function isUnchanged(item: Planned, existing: Parameter | undefined): boolean {
	if (!existing || (existing.sensitive && item.value !== null)) return false;

	const hasSameValue = existing.sensitive ? !existing.hasValue : existing.value === item.value && existing.assets.length === 0;

	return hasSameValue && (!item.hasNewDescription || item.description === existing.description);
}

/**
 * Reads the context back and says what NiFi really did. NiFi changes all parameters of one request
 * at once, so when it failed or did not finish, a new revision tells whether it got that far.
 */
async function settle(client: NiFiClient, before: ParameterContext, pending: readonly Planned[], outcome: UpdateOutcome, record: (line: string) => void): Promise<string> {
	const name = nameOf(before);
	const ending = endingText(outcome);
	const after = await getParameterContext(client, before.id).catch((error: unknown) => {
		if (error instanceof NiFiError) return error.message;

		throw error;
	});

	if (typeof after === 'string') {
		if (outcome.state === 'complete') {
			record(`${setText(pending)} in context ${name}${restartedText(outcome)}. NiFi said so, but it could not be read back.`);
			throw new ChangeError(`NiFi reported the parameters as set, but reading context ${name} back failed: ${reasonOf(after)}. Check with show_parameter_context before setting them again.`);
		}

		record(`Failed: ${setText(pending)} in context ${name}. ${ending} Whether NiFi changed them could not be read back.`);
		throw new ChangeError(`${ending} Reading context ${name} back failed as well: ${reasonOf(after)}. Check with show_parameter_context before trying again.${mayBeStoppedText(outcome)}`);
	}

	const hasChanged = outcome.state === 'complete' || after.revision > before.revision;
	const verdicts = pending.map(item => ({ item, problem: hasChanged ? mismatch(item, after) : null }));
	const confirmed = hasChanged ? verdicts.filter(verdict => verdict.problem === null).map(verdict => verdict.item) : [];
	const stopped = stoppedText(leftStopped(before, after, pending));
	const line = `${setText(confirmed)} in context ${name}${restartedText(outcome)}${afterwardsText(outcome)}.${stopped}`;
	const failure = hasChanged ? ending : `${ending} NiFi has not changed the parameters.`;

	// What NiFi stopped for the update and did not start again has changed too, even when the parameters have not.
	if (confirmed.length > 0) record(line);
	else if (stopped) record(`Failed: ${setText(pending)} in context ${name}. ${failure}${stopped}`);

	if (outcome.state === 'complete' && confirmed.length === pending.length) return `Done: ${line}`;

	const missing = verdicts.filter(verdict => !confirmed.includes(verdict.item));
	const restart = stopped && `${stopped} Start or enable them again with set_state if they should run.`;

	throw new ChangeError([
		failure,
		confirmed.length > 0 && `These were set all the same: ${namesText(confirmed)}.`,
		hasChanged && missing.length > 0 && `Not as asked: ${missing.map(({ item, problem }) => `${quoteName(item.name)} (${problem})`).join(', ')}.`,
	].filter(Boolean).join(' ') + unfinishedText(outcome) + restart);
}

/**
 * The components that use these parameters and ran or were enabled before the update, but do not
 * now, as they are now. Only those NiFi lists both times: one it does not list now may well run.
 */
function leftStopped(before: ParameterContext, after: ParameterContext, items: readonly Planned[]): readonly ReferencingComponent[] {
	const usersOf = (context: ParameterContext): ReadonlyMap<string, ReferencingComponent> => new Map(context.parameters
		.filter(parameter => items.some(item => item.name === parameter.name))
		.flatMap(parameter => parameter.referencedBy)
		.map(component => [component.id, component]));
	const now = usersOf(after);

	return [...usersOf(before).values()].flatMap(component => {
		const later = now.get(component.id);

		return isActive(component.state) && later !== undefined && !isActive(later.state) ? [later] : [];
	});
}

/** ` 2 components that were running or enabled before are not now: …`, or nothing. */
function stoppedText(components: readonly ReferencingComponent[]): string {
	if (components.length === 0) return '';

	const named = components.slice(0, MAX_NAMED_STOPPED).map(component => `${componentText(component)} (${shownName(component.state.toLowerCase())})`);
	const more = components.length > named.length ? [`and ${components.length - named.length} more`] : [];
	const were = components.length === 1 ? 'was running or enabled before is' : 'were running or enabled before are';

	return ` ${count(components.length, 'component')} that ${were} not now: ${[...named, ...more].join(', ')}.`;
}

/** What NiFi shows now that differs from what was asked. Never the value of a sensitive parameter. */
function mismatch(item: Planned, after: ParameterContext): string | null {
	const found = ownParameter(after, item.name);

	if (!found) return 'NiFi does not have it';

	if (found.sensitive !== item.sensitive) return found.sensitive ? 'it is sensitive' : 'it is not sensitive';

	if (item.sensitive && found.hasValue !== (item.value !== null)) return found.hasValue ? 'it still has a value' : 'it has no value';

	if (!item.sensitive && found.value !== item.value) return found.value === null ? 'it has no value' : `its value is ${shownValue(found.value)}`;

	if (item.hasNewDescription && found.description !== item.description) return 'its description is another';

	return null;
}

/** Text from NiFi, as one sentence. */
const reasonOf = (reason: string): string => singleLine(reason).replace(/\.$/, '');

function endingText(outcome: UpdateOutcome): string {
	if (outcome.state === 'complete') return 'NiFi reported the update as done, but reading the context back shows otherwise.';

	return outcome.state === 'failed' ? `NiFi failed: ${reasonOf(outcome.reason)}.` : `${reasonOf(outcome.reason)}.`;
}

/** For the change log: what went wrong after the parameters were changed. */
function afterwardsText(outcome: UpdateOutcome): string {
	if (outcome.state === 'complete') return '';

	return outcome.state === 'failed' ? `, but NiFi then failed: ${reasonOf(outcome.reason)}` : `, but ${reasonOf(outcome.reason)}`;
}

function restartedText(outcome: UpdateOutcome): string {
	const restarted = outcome.state === 'unfinished' ? 0 : outcome.restarted;

	return restarted > 0 ? `; NiFi restarted ${count(restarted, 'component')}` : '';
}

/** A cancelled update does not start again what it stopped. For when the context cannot be read back. */
function mayBeStoppedText(outcome: UpdateOutcome): string {
	if (outcome.state !== 'unfinished') return '';

	return outcome.notRemoved === null
		? ' The update was cancelled, which can leave the components that use these parameters stopped: check them with show_parameter_context.'
		: ' NiFi may still be working on it.';
}

function unfinishedText(outcome: UpdateOutcome): string {
	if (outcome.state !== 'unfinished') return '';

	return outcome.notRemoved === null ? ' The update was cancelled.' : ' NiFi may still be working on it.';
}

/** `Set parameters “db.url” and “db.password” (sensitive)` */
function setText(items: readonly Planned[]): string {
	return `Set ${items.length === 1 ? 'parameter' : 'parameters'} ${namesText(items, true)}`;
}

function namesText(items: readonly Planned[], withTags = false): string {
	const names = items.map(item => {
		const tags = [item.isNew && 'new', item.sensitive && 'sensitive', item.value === null && 'value removed'].filter(Boolean);

		return `${quoteName(item.name)}${withTags && tags.length > 0 ? ` (${tags.join(', ')})` : ''}`;
	});

	return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
}

/** Hides the new values of sensitive parameters in anything shown, also in what NiFi says. */
function hider(items: readonly Planned[]): (text: string) => string {
	return hideValues(items.flatMap(item => item.sensitive && item.value ? [item.value] : []));
}
