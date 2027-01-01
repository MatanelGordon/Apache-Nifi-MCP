import { describeError, mapLimit, mayHaveHappened, type NiFiClient, NiFiError } from 'nifi-analyzer';
import { z } from 'zod';
import { defineChangeTool, defineTool, type PreparedChange, type AgentTool, type ToolContext } from '../agent/tool.js';
import { count } from '../agent/words.js';
import { digest, readContents } from '../changes/basis.js';
import { ChangeError, findComponent, type Found, quoteName, shownName, shownPath, singleLine } from '../changes/resolve.js';
import { componentReference } from '../changes/steps.js';
import { componentTarget } from './targets.js';
import { getControllerServices } from '../nifi/services.js';
import type { FlowVersion, FlowVersionInfo } from '../nifi/registry.js';
import {
	type ComponentChanges, countRunning, findVersionedGroups, listLocalChanges, listVersionsOf, readVersioning,
	UPDATE_TIMING, updateGroupVersion, type UpdateResult, type VersionControl, type VersionedGroup,
} from '../nifi/versions.js';

/** Each group takes a request. With more groups than this, ask about one group at a time. */
const MAX_GROUP_READS = 200;
const MAX_PARALLEL_READS = 4;
const MAX_VERSIONS_SHOWN = 20;
const MAX_COMPONENTS_SHOWN = 30;
const MAX_DIFFERENCES_SHOWN = 10;
const MAX_TEXT = 300;
const TIMEOUT_MINUTES = Math.round(UPDATE_TIMING.timeoutMs / 60_000);

const STATE_WORDS: Readonly<Record<string, string>> = {
	UP_TO_DATE: 'up to date',
	LOCALLY_MODIFIED: 'changed locally, not committed to the registry',
	STALE: 'behind, a newer version is in the registry',
	LOCALLY_MODIFIED_AND_STALE: 'changed locally, and a newer version is in the registry',
	SYNC_FAILURE: 'out of sync, NiFi could not compare it with the registry',
};
const LOCALLY_MODIFIED: ReadonlySet<string> = new Set(['LOCALLY_MODIFIED', 'LOCALLY_MODIFIED_AND_STALE']);
const STALE: ReadonlySet<string> = new Set(['STALE', 'LOCALLY_MODIFIED_AND_STALE']);

export const versionTools: readonly AgentTool[] = [
	defineTool({
		name: 'list_versioned_groups',
		description: 'Lists the process groups under version control (NiFi Registry or Git) at every level inside a group: their flow, bucket, registry, current version and whether they are up to date, changed locally or behind a newer version. Use it to find versioned or outdated groups.',
		input: { group: componentReference.default('root').describe('Process group to look inside, with all levels below it: name, id or path. "root" is the whole flow.') },
		changesNiFi: false,
		run: ({ group }, { client }) => listVersionedGroups(client, group),
	}),
	defineTool({
		name: 'show_group_version',
		description: 'Version control of one process group: its registry, bucket, flow, version and state, the local changes not yet committed (each component and what differs), and the versions in the registry with author, date and comment. Call it before change_group_version.',
		input: { group: componentReference.describe('The process group: name, id or path such as "Sales / Orders".') },
		changesNiFi: false,
		run: ({ group }, { client }) => showGroupVersion(client, group),
	}),
	defineChangeTool({
		name: 'change_group_version',
		description: 'Changes a process group under version control to another version from its registry, the newest when version is left out. NiFi stops and restarts the affected components itself. A group with local changes is refused: they must first be committed or reverted in NiFi.',
		input: {
			group: componentReference.describe('The versioned process group: name, id or path such as "Sales / Orders".'),
			version: z.union([z.number().int().nonnegative(), z.string().trim().min(1).max(100)]).optional()
				.describe('The version to change to, as show_group_version lists it: a number, or a commit id with a Git registry on NiFi 2. The newest when left out.'),
		},
		decide: { describe: ({ version }) => version === undefined ? 'No version is given, so it takes the newest.' : '' },
		targets: async ({ group }, { client }) => [await componentTarget(client, group, ['PROCESS_GROUP'])],
		waitingFor: ({ group }) => `change the version of group ${quoteName(group)}`,
		prepare: ({ group, version }, context) => prepareVersion(context, group, version),
	}),
];

async function listVersionedGroups(client: NiFiClient, reference: string): Promise<string> {
	const found = await findComponent(client, reference, ['PROCESS_GROUP']);
	const path = pathOf(found);
	const own = found.groupId === null ? null : (await readVersioning(client, found.id)).control;
	const scan = await findVersionedGroups(client, { id: found.id, path }, MAX_GROUP_READS);
	const groups: readonly VersionedGroup[] = [...(own ? [{ id: found.id, path, control: own }] : []), ...scan.groups];
	const newest = await newestOfStale(client, groups.map(group => group.control));
	const notes = [
		scan.isCut ? `Stopped after reading ${scan.groupsRead} groups, so groups further down were not looked at. Ask about one of the groups inside to see them.` : '',
		scan.hidden > 0 ? `${count(scan.hidden, 'group')} could not be looked into: this NiFi user may not view ${scan.hidden === 1 ? 'it' : 'them'}.` : '',
	].filter(Boolean);

	if (groups.length === 0) return [`No process group in ${quoteName(path)} is under version control.`, ...notes].join('\n');

	const lines = groups.map(({ id, path: where, control }) =>
		`- ${shownPath(where)}: ${flowOf(control)}, version ${shown(control.version)}, ${stateOf(control)}${newest.get(flowKey(control)) ?? ''} · id ${id}`);

	return [`${count(groups.length, 'process group')} under version control in ${quoteName(path)}:`, ...lines, ...notes].join('\n');
}

/** `, newest 5` for each flow that has a newer version than a group uses. */
async function newestOfStale(client: NiFiClient, controls: readonly VersionControl[]): Promise<ReadonlyMap<string, string>> {
	const stale = [...new Map(controls.filter(control => STALE.has(control.state)).map(control => [flowKey(control), control])).values()];
	const entries = await mapLimit(stale, MAX_PARALLEL_READS, async control => {
		const versions = await orProblem(listVersionsOf(client, control));

		if (typeof versions === 'string') return [flowKey(control), `, newest version unknown: ${text(versions)}`] as const;

		const [first] = versions;

		return [flowKey(control), first ? `, newest ${shown(first.version)}` : ''] as const;
	});

	return new Map(entries);
}

async function showGroupVersion(client: NiFiClient, reference: string): Promise<string> {
	const found = await findComponent(client, reference, ['PROCESS_GROUP']);
	const { control } = await readVersioning(client, found.id);

	if (!control) return `${quoteName(found.name)} is not under version control. list_versioned_groups finds the groups inside it that are.`;

	const [changes, versions] = await Promise.all([orProblem(listLocalChanges(client, found.id)), orProblem(listVersionsOf(client, control))]);

	return [
		`# Version control of ${quoteName(found.name)}\n${shownPath(pathOf(found))} · id ${found.id}`,
		`${capitalized(flowOf(control))}\nVersion ${shown(control.version)}, ${stateOf(control)}.`,
		localChangesText(changes, control),
		versionsText(versions, control),
	].join('\n\n');
}

function localChangesText(changes: readonly ComponentChanges[] | string, control: VersionControl): string {
	if (typeof changes === 'string') return `## Local changes\nCould not be read: ${text(changes)}`;

	if (changes.length === 0) return `## Local changes\nNone: the group is as version ${shown(control.version)} in the registry.`;

	const lines = changes.slice(0, MAX_COMPONENTS_SHOWN).map(component => {
		const differences = component.differences.slice(0, MAX_DIFFERENCES_SHOWN).map(d => `  - ${text(d.type)}: ${text(d.text)}`);
		const more = component.differences.length - differences.length;
		const name = component.componentName ? ` ${quoteName(component.componentName)}` : '';
		const id = component.componentId ? ` (id ${component.componentId})` : '';

		return [`- ${text(component.componentType)}${name}${id}`, ...differences, ...(more > 0 ? [`  - and ${more} more`] : [])].join('\n');
	});
	const more = changes.length - lines.length;

	return [
		`## Local changes: ${count(differencesIn(changes), 'difference')} in ${count(changes.length, 'component')}`,
		...lines,
		...(more > 0 ? [`- and ${count(more, 'more component')}`] : []),
	].join('\n');
}

function versionsText(versions: readonly FlowVersionInfo[] | string, control: VersionControl): string {
	if (typeof versions === 'string') return `## Versions in the registry\nCould not be read: ${text(versions)}`;

	if (versions.length === 0) return '## Versions in the registry\nNone are listed.';

	const isCurrent = (info: FlowVersionInfo): boolean => sameVersion(info.version, control.version);
	const older = versions.slice(MAX_VERSIONS_SHOWN);
	// The current version is always shown, even when it is old.
	const shownVersions = [...versions.slice(0, MAX_VERSIONS_SHOWN), ...older.filter(isCurrent)];
	const line = (info: FlowVersionInfo): string => {
		const date = info.createdAt > 0 ? `${new Date(info.createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'date unknown';
		const comment = info.comments ? text(info.comments) : 'no comment';

		return `- ${shown(info.version)}${isCurrent(info) ? ' (current)' : ''}, ${date}, by ${info.author ? shownName(info.author) : 'unknown'}: ${comment}`;
	};
	const hidden = versions.length - shownVersions.length;

	return ['## Versions in the registry, newest first', ...shownVersions.map(line), ...(hidden > 0 ? [`- and ${count(hidden, 'older version')}`] : [])].join('\n');
}

async function prepareVersion({ client, changes, forPlan }: ToolContext, reference: string, wanted: FlowVersion | undefined): Promise<PreparedChange> {
	const found = await findComponent(client, reference, ['PROCESS_GROUP']);
	const name = `group ${quoteName(found.name)}${found.showId ? ` (id ${found.id})` : ''}`;
	const { revision, control } = await readVersioning(client, found.id);

	if (!control) throw new ChangeError(`${capitalized(name)} is not under version control, so it has no versions to change to. list_versioned_groups shows the groups that are.`);

	if (wanted !== undefined && sameVersion(wanted, control.version)) throw new ChangeError(`${capitalized(name)} already has version ${shown(control.version)}.`);

	const target = pickVersion(await listVersionsOf(client, control), wanted, name);

	if (sameVersion(target.version, control.version)) throw new ChangeError(`${capitalized(name)} already has version ${shown(control.version)}, the newest.`);

	await refuseLocalChanges(client, found.id, name, control);
	const runningBefore = await countRunning(client, found.id);
	const affected = forPlan ? await versionedMembers(client, found.id) : [];

	const summary = `${name} from ${shown(control.version)} to ${shown(target.version)}`;

	return {
		summary: `Change version of ${summary}. NiFi stops and restarts affected components.`,
		basis: digest([found.id, revision.version, control.registryId, control.bucketId, control.flowId, control.branch, control.version, target.version, affected]),
		references: { group: found.id },
		touches: [found.id, ...affected],
		async run(requireComplete) {
			const result = await updateGroupVersion(client, found.id, { revision, control }, target.version).catch((error: unknown) => {
				if (mayHaveHappened(error)) changes.record(`Failed: Change version of ${summary}. ${text(describeError(error))}`);

				throw error;
			});
			const answer = report({ changes, summary, name, before: control, target: target.version, result, ...await readAfterwards(client, found.id, result, runningBefore) });

			if (requireComplete && result.state !== 'done') throw new ChangeError(howItWent(result));

			return answer;
		},
	};
}

// NiFi may replace or restart members at any level when the version changes.
async function versionedMembers(client: NiFiClient, id: string): Promise<string[]> {
	const [{ groupIds, items }, services] = await Promise.all([
		readContents(client, id),
		getControllerServices(client, id, { includeAncestors: false, includeDescendants: true }),
	]);

	return [...groupIds, ...items.map(item => item.id), ...services.map(service => service.id)].sort();
}

function pickVersion(versions: readonly FlowVersionInfo[], wanted: FlowVersion | undefined, name: string): FlowVersionInfo {
	const [newest] = versions;

	if (!newest) throw new ChangeError(`The registry lists no versions of the flow of ${name}.`);

	if (wanted === undefined) return newest;

	const match = versions.find(info => sameVersion(info.version, wanted));

	if (match) return match;

	const listed = versions.slice(0, MAX_VERSIONS_SHOWN).map(info => shown(info.version)).join(', ');

	throw new ChangeError(`The flow of ${name} has no version ${quoteName(String(wanted))}. It has these, newest first: ${listed}${versions.length > MAX_VERSIONS_SHOWN ? ', …' : ''}.`);
}

/** NiFi would refuse the change, or lose the local changes with it. */
async function refuseLocalChanges(client: NiFiClient, groupId: string, name: string, control: VersionControl): Promise<void> {
	const local = await listLocalChanges(client, groupId);

	if (local.length === 0 && !LOCALLY_MODIFIED.has(control.state)) return;

	const what = local.length > 0 ? `${count(differencesIn(local), 'local change')} in ${count(local.length, 'component')}` : 'local changes';

	throw new ChangeError(`${capitalized(name)} has ${what} that are not in the registry. They must be committed or reverted in NiFi first (Version, then Commit local changes or Revert local changes); otherwise NiFi would refuse the change or lose them. show_group_version lists them.`);
}

interface Afterwards {
	/** Null when the group is no longer versioned, or could not be read. */
	readonly after: VersionControl | null;
	/** Why the group could not be read back, if it could not. */
	readonly unread: string | null;
	/** What ran before the change and does not now, in words. */
	readonly stopped: string;
}

async function readAfterwards(client: NiFiClient, groupId: string, result: UpdateResult, runningBefore: number): Promise<Afterwards> {
	const read = await readVersioning(client, groupId).then(
		({ control }) => ({ after: control, unread: null }),
		(error: unknown) => ({ after: null, unread: describeError(error) }),
	);

	return { ...read, stopped: result.state === 'done' ? '' : await stoppedSince(client, groupId, runningBefore) };
}

/** NiFi stops what the change affects, and starts it again only when the change runs to its end. */
async function stoppedSince(client: NiFiClient, groupId: string, runningBefore: number): Promise<string> {
	const running = await countRunning(client, groupId).catch((error: unknown) => describeError(error));

	if (typeof running === 'string') return `Whether NiFi started again what it had stopped could not be read: ${sentence(running)}`;

	const stopped = runningBefore - running;

	return stopped > 0 ? `${count(stopped, 'component')} that ran in the group before ${stopped === 1 ? 'is' : 'are'} stopped now.` : '';
}

interface Outcome extends Afterwards {
	readonly changes: ToolContext['changes'];
	readonly summary: string;
	readonly name: string;
	readonly before: VersionControl;
	readonly target: FlowVersion;
	readonly result: UpdateResult;
}

/** Records what happened, once it is known, and tells the model what did not. */
function report(outcome: Outcome): string {
	const { changes, summary, name, before, target, result, after, unread, stopped } = outcome;
	const isCancelled = result.state === 'timed-out' || result.state === 'lost';
	const mayGoOn = isCancelled && result.leftover !== null;
	const how = howItWent(result);
	const advice = stopped ? ' Start what should run with set_state, and check the controller services of the group with list_services.' : '';
	const cleanup = result.leftover !== null && !mayGoOn ? ` NiFi could not remove the finished update request: ${sentence(result.leftover)}` : '';

	if (unread !== null) {
		const whatIsKnown = [how || 'NiFi reported it as done.', `The group could not be read back: ${sentence(unread)}`, stopped].filter(Boolean).join(' ');

		changes.record(`Failed: Change version of ${summary}. ${whatIsKnown}`);
		throw new ChangeError(`${whatIsKnown} Look at it with show_group_version.${advice}`);
	}

	if (after && sameVersion(after.version, target)) {
		const line = [`Changed version of ${summary}.`, how, stopped].filter(Boolean).join(' ');

		changes.record(line);

		return `Done: ${line} It is now ${stateOf(after)}.${advice}${cleanup}`;
	}

	const why = how || 'NiFi reported the change as done, but it did not take effect.';
	const now = after
		? `${capitalized(name)} has version ${shown(after.version)} and is ${stateOf(after)}.`
		: `${capitalized(name)} is no longer under version control.`;
	const isDifferent = !after || after.state !== before.state || !sameVersion(after.version, before.version) || stopped !== '' || mayGoOn;
	const whatHappened = [why, now, stopped].filter(Boolean).join(' ');

	if (isDifferent) changes.record(`Failed: Change version of ${summary}. ${whatHappened}`);

	throw new ChangeError(`${whatHappened}${isDifferent ? '' : ' Nothing was changed.'}${advice}${cleanup}`);
}

/** Empty for a change that ran to its end. */
function howItWent(result: UpdateResult): string {
	const notCancelled = result.leftover === null ? '' : ` NiFi could not cancel it: ${sentence(result.leftover)} It may still change the group.`;

	switch (result.state) {
		case 'done': return '';
		case 'failed': return `NiFi reported a failure: ${sentence(result.reason)}`;
		case 'timed-out': return `It did not finish within ${TIMEOUT_MINUTES} minutes${notCancelled ? `.${notCancelled}` : ', so it was cancelled.'}`;
		case 'lost': return `${sentence(result.reason)}${notCancelled || ' So it was cancelled.'}`;
	}
}

/** A model may write the number 5 as "5", and NiFi 2 sends version 5 of a NiFi Registry as text. */
const sameVersion = (a: FlowVersion, b: FlowVersion): boolean => String(a).trim() === String(b).trim();

const differencesIn = (components: readonly ComponentChanges[]): number => components.reduce((sum, component) => sum + component.differences.length, 0);

const flowKey = (control: VersionControl): string => JSON.stringify([control.registryId, control.bucketId, control.flowId, control.branch]);

function flowOf(control: VersionControl): string {
	const branch = control.branch === null ? '' : `, branch ${quoteName(control.branch)}`;

	return `flow ${quoteName(control.flowName)} in bucket ${quoteName(control.bucketName)} of registry ${quoteName(control.registryName)}${branch}`;
}

function stateOf({ state, explanation }: VersionControl): string {
	const words = STATE_WORDS[state] ?? (state ? text(state).toLowerCase().replaceAll('_', ' ') : 'in an unknown state');

	return state === 'SYNC_FAILURE' && explanation ? `${words}: ${text(explanation)}` : words;
}

const pathOf = (found: Found): string => [found.groupPath, found.name].filter(Boolean).join(' / ');

const shown = (version: FlowVersion): string => shownName(String(version));

/** Text from NiFi on one line, and not too long. */
function text(value: string): string {
	const line = singleLine(value);

	return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT)}…` : line;
}

/** NiFi's messages do not always end with a full stop, and another sentence follows. */
function sentence(value: string): string {
	const line = text(value);

	return /[.!?…]$/.test(line) ? line : `${line}.`;
}

const capitalized = (value: string): string => `${value.charAt(0).toUpperCase()}${value.slice(1)}`;

/** A part of an answer that NiFi could not give, such as the versions of a registry that is down, becomes a sentence. */
function orProblem<T>(work: Promise<T>): Promise<T | string> {
	return work.catch((error: unknown) => {
		if (error instanceof NiFiError) return error.message;

		throw error;
	});
}
