import { describeError, getGroupFlow, type NiFiClient } from 'nifi-analyzer';
import { createConnection, createPort, createProcessGroup } from '../nifi/mutations.js';
import { componentBasis, digest, parentBasis, readContents, type Located } from './basis.js';
import { ensurePort, findEnd, looseEnds, planConnection, relationshipsOf, type CreatedPortInfo, type End, type Side } from './connect.js';
import { bendsFor, freePosition } from './layout.js';
import { planImport } from './import.js';
import { shownName, ChangeError, describe, findComponent, NOT_FOUND, quoteName, type ComponentKind, type Found } from './resolve.js';
import { capitalize, finishDisabling, planState, StateError, type Action, type StatePlan } from './state.js';
import { affectedByState, createPathReader, stateDependency, type Effect, type PathReader, type StateDependency } from './state-dependency.js';
import type { Step, StepOf } from './steps.js';

/** What earlier steps of the same request created, by label. */
export type Created = ReadonlyMap<string, Found>;

export interface StepResult { readonly text: string; readonly created?: Found }

export interface PlannedStep {
	/** What the step does, in words. The change log names a failed step with it. */
	readonly summary: string;
	readonly warnings: readonly string[];
	/** A group action or connection can also touch the processors or ports inside a group. */
	readonly affectedIds?: readonly string[];
	readonly coveredIds?: readonly string[];
	/** Ids of the existing groups this step puts something in, directly or through a group that is new itself. */
	readonly within: readonly string[];
	/** The actual group name of an import may differ from its registry id. */
	readonly createdName?: string;
	readonly label: string | null;
	/** The same request with references and defaults fixed to what the summary says. */
	readonly step: Step;
	/** A digest of everything in NiFi that the summary relies on. */
	readonly basis: string;
	/** Changes NiFi. */
	run(created: Created, requireComplete?: boolean): Promise<StepResult>;
}

interface Draft extends PlannedStep {
	readonly effect?: Partial<Effect>;
	/** A new group or imported flow is placed directly inside this earlier label. */
	readonly parentLabel?: string | null;
	/** An import adds unknown content under this label. */
	readonly importsIntoLabel?: string | null;
	readonly createdPorts?: readonly { readonly group: Target; readonly kind: 'INPUT_PORT' | 'OUTPUT_PORT'; readonly name: string }[];
}

const ALIAS = /^\$([a-z][a-z0-9_]*)$/i;
/** What can be started, stopped, enabled or disabled. */
export const STATE_KINDS: readonly ComponentKind[] = ['PROCESSOR', 'PROCESS_GROUP', 'INPUT_PORT', 'OUTPUT_PORT', 'CONTROLLER_SERVICE'];
/** What an arrow can start or end at. */
export const CONNECT_KINDS: readonly ComponentKind[] = ['PROCESSOR', 'PROCESS_GROUP', 'INPUT_PORT', 'OUTPUT_PORT', 'FUNNEL'];

/**
 * Checks a request against the live flow and describes it. Reads only.
 *
 * Names are resolved to ids here, so what runs is what the summary says, even if a component
 * with the same name appears in between. Planning the returned steps again and comparing `basis`
 * tells whether the components themselves changed.
 */
export async function planSteps(client: NiFiClient, steps: readonly Step[]): Promise<PlannedStep[]> {
	const planned: Draft[] = [];
	const labels = new Map<string, Label>();
	const readPath = createPathReader(client);

	for (const [index, step] of steps.entries()) {
		try {
			planned.push(await planStep(client, step, { labels, planned, readPath }));
		} catch (error) {
			if (!(error instanceof ChangeError) || steps.length === 1) throw error;

			throw new ChangeError(`Step ${index + 1}: ${error.message}${labelHint(steps.slice(0, index), step, error.message)}`);
		}

		if ('as' in step && step.as) {
			if (labels.has(step.as)) throw new ChangeError(`Step ${index + 1}: the label ${quoteName(step.as)} is used twice.`);

			labels.set(step.as, {
				name: planned[index]?.createdName ?? ('name' in step && step.name ? step.name : ('flow' in step ? step.flow : step.as)),
				within: planned[index]?.within ?? [],
				parentLabel: planned[index]?.parentLabel ?? null,
				isImport: step.do === 'import_flow',
				kind: step.do === 'create_port' ? (step.direction === 'input' ? 'INPUT_PORT' : 'OUTPUT_PORT') : 'PROCESS_GROUP',
			});
		}
	}

	return planned;
}

/** Names are looked up before anything runs, so what an earlier step creates can only be used by its label. */
function labelHint(earlier: readonly Step[], step: Step, problem: string): string {
	if (!problem.startsWith(NOT_FOUND)) return '';

	const values: unknown[] = Object.values(step);
	const missing = values.find(value => typeof value === 'string' && problem.includes(quoteName(value)));
	const name = typeof missing === 'string' ? missing.split('/').at(-1)?.trim().toLowerCase() : undefined;
	const number = earlier.findIndex(candidate => 'name' in candidate && candidate.name?.toLowerCase() === name) + 1;
	const creator = earlier[number - 1];

	if (!name || !creator || creator.do === 'set_state' || creator.do === 'connect') return '';

	const label = creator.as ?? `new${number}`;

	return ` Step ${number} creates it: ${creator.as ? '' : `give that step "as": "${label}" and `}write "$${label}" here.`;
}

/** Something an earlier step will create. */
interface Label {
	readonly name: string;
	readonly within: readonly string[];
	readonly parentLabel: string | null;
	readonly isImport: boolean;
	readonly kind: 'PROCESS_GROUP' | 'INPUT_PORT' | 'OUTPUT_PORT';
}
type Labels = ReadonlyMap<string, Label>;

/** The steps before this one. They have not run yet, so the live flow does not show what they will do. */
interface Before {
	readonly labels: Labels;
	readonly planned: readonly Draft[];
	readonly readPath: PathReader;
}

function planStep(client: NiFiClient, step: Step, before: Before): Promise<Draft> {
	switch (step.do) {
		case 'set_state': return planSetState(client, step, before);
		case 'create_group': return planCreateGroup(client, step, before.labels);
		case 'import_flow': return target(client, step.parent, ['PROCESS_GROUP'], before.labels).then(parent => planImport(client, step, parent));
		case 'create_port': return planCreatePort(client, step, before.labels);
		case 'connect': return planConnect(client, step, before);
	}
}

/** A component that exists now, or one an earlier step will create. */
interface Target {
	readonly text: string;
	readonly known: Found | null;
	/** The group itself if it exists, otherwise the existing group it will be in. */
	readonly within: readonly string[];
	readonly label: string | null;
	readonly kind: ComponentKind;
	get(created: Created): Found;
}

async function target(client: NiFiClient, reference: string, kinds: readonly ComponentKind[], labels: Labels): Promise<Target> {
	const alias = ALIAS.exec(reference.trim())?.[1];

	if (!alias) {
		const found = await findComponent(client, reference, kinds);

		return { text: describe(found), known: found, within: found.kind === 'PROCESS_GROUP' ? [found.id] : [], label: null, kind: found.kind, get: () => found };
	}

	const label = labels.get(alias);

	if (!label) throw new ChangeError(`No earlier step creates ${quoteName(`$${alias}`)}.`);

	if (!kinds.includes(label.kind)) throw new ChangeError(`${quoteName(`$${alias}`)} is not a ${kinds.map(kind => kind.toLowerCase().replaceAll('_', ' ')).join(' or ')}.`);

	return {
		text: `the new ${quoteName(label.name)}`,
		known: null,
		within: label.within,
		label: alias,
		kind: label.kind,
		get(created) {
			const found = created.get(alias);

			if (!found) throw new ChangeError(`${quoteName(`$${alias}`)} was not created.`);

			return found;
		},
	};
}

async function planSetState(client: NiFiClient, step: StepOf<'set_state'>, { labels, planned, readPath }: Before): Promise<Draft> {
	const component = await target(client, step.component, STATE_KINDS, labels);
	const { known } = component;

	if (known) {
		const affects = await affectedByState(client, known);
		const earlier = planned.map(({ effect }) => ({ affects: [], addsTo: [], action: null, ...effect }));
		const plan = await planStateAfter(client, known, step.action, await stateDependency(readPath, known, affects, earlier));

		return {
			...plan,
			coveredIds: plan.coveredIds ?? affects.map(item => item.id),
			label: null,
			step: { ...step, component: known.id },
			basis: digest(plan.basis),
			within: [],
			effect: { affects, action: step.action },
			run: async (_created, requireComplete) => ({ text: await plan.run(requireComplete) }),
		};
	}

	const isImported = component.label !== null && hasImportedContent(component.label, labels, planned);

	return {
		summary: `${capitalize(step.action)} ${isImported ? 'everything in ' : ''}${component.text}`,
		warnings: isImported ? ['What the flow contains is only known after the import.'] : [],
		label: null,
		step,
		basis: digest({ label: component.label }),
		within: [],
		run: async created => ({ text: await (await planState(client, component.get(created), step.action)).run() }),
	};
}

function hasImportedContent(label: string, labels: Labels, planned: readonly Draft[]): boolean {
	if (labels.get(label)?.isImport) return true;

	return planned.some(draft => draft.importsIntoLabel !== undefined && draft.importsIntoLabel !== null
		&& labelIsWithin(draft.importsIntoLabel, label, labels));
}

function labelIsWithin(label: string, ancestor: string, labels: Labels): boolean {
	for (let current: string | null = label; current; current = labels.get(current)?.parentLabel ?? null) {
		if (current.toLowerCase() === ancestor.toLowerCase()) return true;
	}

	return false;
}

/**
 * A component often only gets ready through an earlier step: stop it and start it again, or
 * enable its service first. Then the check waits until it is this step's turn.
 */
async function planStateAfter(client: NiFiClient, component: Found, action: Action, dependency: StateDependency): Promise<StatePlan> {
	try {
		const live = await planState(client, component, action);

		return dependency.depends ? dependentStatePlan(client, component, action, live.basis, dependency.startsBefore) : live;
	} catch (error) {
		if (!(error instanceof StateError) || !dependency.depends) throw error;

		const basis = component.kind === 'PROCESS_GROUP' ? (await readContents(client, component.id)).basis : await componentBasis(client, component);

		return dependentStatePlan(client, component, action, basis, dependency.startsBefore);
	}
}

function dependentStatePlan(client: NiFiClient, component: Found, action: Action, basis: object, startsBefore: boolean): StatePlan {
	const planNow = (what: Action): Promise<StatePlan> => planState(client, component, what);
	const stopFirst = action === 'disable' && startsBefore && component.kind !== 'CONTROLLER_SERVICE';

	return {
		summary: `${stopFirst ? 'Stop if running, then disable' : capitalize(action)} ${component.kind === 'PROCESS_GROUP' ? 'everything in ' : ''}${describe(component)}`,
		warnings: ['This depends on the steps before it.'],
		basis,
		run: async () => {
			// Disabling a single component stops it as well. In a group NiFi skips what is running.
			const stop = stopFirst && component.kind === 'PROCESS_GROUP' ? await planNow('stop').catch(nothingToDo) : null;

			if (!stop) return (await planNow(action)).run();

			return finishDisabling(await stop.run(), async () => (await planNow('disable')).run());
		},
	};
}

function nothingToDo(error: unknown): null {
	if (error instanceof StateError) return null;

	throw error;
}

async function planCreateGroup(client: NiFiClient, step: StepOf<'create_group'>, labels: Labels): Promise<Draft> {
	const parent = await target(client, step.parent, ['PROCESS_GROUP'], labels);
	const siblings = parent.known ? (await getGroupFlow(client, parent.known.id)).groups : [];
	const isTaken = siblings.some(group => group.name.toLowerCase() === step.name.toLowerCase());

	return {
		summary: `Create process group ${quoteName(step.name)} in ${parent.text}`,
		warnings: isTaken ? [`There already is a group called ${quoteName(step.name)} there.`] : [],
		label: step.as ?? null,
		createdName: step.name,
		step: { ...step, parent: parent.known?.id ?? step.parent },
		basis: await targetBasis(client, parent),
		within: parent.within,
		parentLabel: parent.label,
		async run(created) {
			const flow = await getGroupFlow(client, parent.get(created).id);
			const { id } = await createProcessGroup(client, flow.id, step.name, freePosition(flow, 'group'));

			return createdResult({ kind: 'PROCESS_GROUP', id, name: step.name, groupId: flow.id, groupPath: pathOf(flow) });
		},
	};
}

async function planCreatePort(client: NiFiClient, step: StepOf<'create_port'>, labels: Labels): Promise<Draft> {
	const group = await target(client, step.group, ['PROCESS_GROUP'], labels);
	const kind = step.direction === 'input' ? 'INPUT_PORT' : 'OUTPUT_PORT';

	if (group.known) {
		const { ports } = await getGroupFlow(client, group.known.id);

		if (ports.some(port => port.kind === kind && port.name.toLowerCase() === step.name.toLowerCase())) {
			throw new ChangeError(`There already is an ${step.direction} port called ${quoteName(step.name)} in ${describe(group.known)}.`);
		}
	}

	return {
		summary: `Create ${step.direction} port ${quoteName(step.name)} in ${group.text}`,
		warnings: [],
		label: step.as ?? null,
		createdName: step.name,
		step: { ...step, group: group.known?.id ?? step.group },
		basis: await targetBasis(client, group),
		within: group.within,
		effect: { addsTo: group.within },
		createdPorts: [{ group, kind, name: step.name }],
		async run(created) {
			const flow = await getGroupFlow(client, group.get(created).id);
			const { id } = await createPort(client, kind, flow.id, step.name, freePosition(flow, 'port'));

			return createdResult({ kind, id, name: step.name, groupId: flow.id, groupPath: pathOf(flow) });
		},
	};
}

async function planConnect(client: NiFiClient, step: StepOf<'connect'>, { labels, planned }: Before): Promise<Draft> {
	const from = await target(client, step.from, CONNECT_KINDS, labels);
	const to = await target(client, step.to, CONNECT_KINDS, labels);
	const [fromPort, toPort] = await Promise.all([
		choosePort(client, from, 'source', step.from_port, step.create_missing_ports, labels, planned),
		choosePort(client, to, 'destination', step.to_port, step.create_missing_ports, labels, planned),
	]);
	const resolved = { ...step, from_port: fromPort.name, to_port: toPort.name };
	const show = async (end: Target, side: Side, port: PortChoice): Promise<Pick<End, 'label'> & { readonly canvasId: string | null }> => {
		if (end.known && !port.open) return findEnd(client, end.known, side, port.name, step.create_missing_ports);

		if (end.kind !== 'PROCESS_GROUP' || !port.name) return { label: end.text, canvasId: null };

		const word = side === 'source' ? 'output' : 'input';
		const prefix = port.createdByConnection ? 'new ' : '';
		const label = end.known ? `group ${quoteName(end.known.name)}${end.known.showId ? ` (id ${end.known.id})` : ''}` : end.text;

		return { label: `${label} (${prefix}${word} port ${quoteName(port.name)})`, canvasId: end.known ? await canvasOfGroup(client, end.known.id) : null };
	};
	// With both ends known, problems surface now instead of half way through a run.
	const preview = from.known && to.known && !fromPort.open && !toPort.open ? await planConnection(client, from.known, to.known, resolved) : null;
	const relationships = preview?.relationships ?? (from.known ? await relationshipsOf(client, from.known, step.relationships) : step.relationships ?? []);
	const source = preview?.source ?? await show(from, 'source', fromPort);
	const destination = preview?.destination ?? await show(to, 'destination', toPort);
	// Many components share a name, so say where the arrow is drawn.
	const canvasId = source.canvasId ?? destination.canvasId;
	const place = canvasId ? ` in ${pathOf(await getGroupFlow(client, canvasId))}` : '';
	const via = relationships.length > 0 ? ` for ${relationships.map(quoteName).join(', ')}` : '';
	const explicit = {
		...resolved, from: from.known?.id ?? step.from, to: to.known?.id ?? step.to, relationships: [...relationships],
	};
	const ends = [preview?.source.end, preview?.destination.end].flatMap(end => end ? [{ kind: end.type, id: end.id, groupId: end.groupId }] : []);
	const within = [...from.within, ...to.within];
	const known = [from.known, to.known].filter(found => found !== null);

	return {
		summary: `Connect ${source.label} to ${destination.label}${via}${place}`,
		warnings: [...(preview?.warnings ?? []), ...fromPort.warnings, ...toPort.warnings],
		label: null,
		affectedIds: ends.map(end => end.id),
		step: explicit,
		basis: digest({ components: await basisOfAll(client, [...known, ...ends]), from: from.label, to: to.label, canvasId, relationships, ports: [fromPort.name, toPort.name] }),
		within: canvasId ? [...within, canvasId] : within,
		effect: { affects: known, addsTo: step.create_missing_ports ? within : [] },
		createdPorts: [
			...(from.kind === 'PROCESS_GROUP' && fromPort.createdByConnection && fromPort.name
				? [{ group: from, kind: 'OUTPUT_PORT' as const, name: fromPort.name }] : []),
			...(to.kind === 'PROCESS_GROUP' && toPort.createdByConnection && toPort.name
				? [{ group: to, kind: 'INPUT_PORT' as const, name: toPort.name }] : []),
		],
		async run(created, requireComplete) {
			// What was planned is done as the summary says, also if the ports of a group changed since.
			const plan = preview ?? await planConnection(client, from.get(created), to.get(created), { ...resolved, relationships: [...relationships] });
			const made: CreatedPortInfo[] = [];

			try {
				const sourceEnd = await ensurePort(client, plan.source, made, requireComplete);
				const destinationEnd = await ensurePort(client, plan.destination, made, requireComplete);
				const bends = bendsFor(await getGroupFlow(client, plan.source.canvasId), sourceEnd, destinationEnd);
				const { id } = await createConnection(client, plan.source.canvasId, sourceEnd, destinationEnd, plan.relationships, bends);
				const chosen = plan.relationships.length > 0 ? ` (${plan.relationships.join(', ')})` : '';
				const open = await looseEnds(client, plan.source.canvasId, sourceEnd, destinationEnd);

				return { text: `Connected ${plan.source.label} to ${plan.destination.label}${chosen}, id ${id}${open.length > 0 ? `. ${open.join(' ')}` : ''}` };
			} catch (error) {
				if (made.length === 0) throw error;

				const ports = made.map(port => `${port.kind === 'INPUT_PORT' ? 'input' : 'output'} port ${quoteName(port.name)} in group ${quoteName(port.groupName)}`).join(', ');

				throw new ChangeError(`${describeError(error)} The ${ports}${made.length === 1 ? ' was' : ' were'} created and ${made.length === 1 ? 'is' : 'are'} still there.`);
			}
		},
	};
}

/** The same component can be named by the request and be an end of the arrow. */
function basisOfAll(client: NiFiClient, components: readonly Located[]): Promise<object[]> {
	const unique = [...new Map(components.map(component => [component.id, component])).values()];

	return Promise.all(unique.map(component => componentBasis(client, component)));
}

const targetBasis = async (client: NiFiClient, { known, label }: Target): Promise<string> => digest(known ? await parentBasis(client, known) : { label });

interface PortChoice {
	readonly name: string | undefined;
	readonly open: boolean;
	readonly createdByConnection: boolean;
	readonly warnings: readonly string[];
}

async function choosePort(
	client: NiFiClient, group: Target, side: Side, wanted: string | undefined, createMissing: boolean, labels: Labels, planned: readonly Draft[]
): Promise<PortChoice> {
	if (group.kind !== 'PROCESS_GROUP') return { name: wanted, open: group.known === null, createdByConnection: false, warnings: [] };

	const kind = side === 'source' ? 'OUTPUT_PORT' : 'INPUT_PORT';
	const word = side === 'source' ? 'output' : 'input';
	const option = side === 'source' ? 'from_port' : 'to_port';
	const pending = planned.flatMap(draft => (draft.createdPorts ?? []).filter(port => sameTarget(port.group, group) && port.kind === kind)
		.map(port => ({ name: port.name, pending: true })));
	const flow = group.known ? await getGroupFlow(client, group.known.id) : null;

	if (flow && !flow.path.at(-2)) throw new ChangeError('The top level of NiFi has no outside to connect to.');

	const live = flow ? flow.ports.filter(port => port.kind === kind).map(port => ({ name: port.name, pending: false })) : [];
	const all = [...live, ...pending];
	const matching = wanted ? all.filter(port => port.name.toLowerCase() === wanted.toLowerCase()) : all;

	if (matching.length === 1) return { name: matching[0]?.name, open: matching[0]?.pending ?? false, createdByConnection: false, warnings: [] };

	const imported = group.label !== null && labels.get(group.label)?.isImport === true;

	if (!wanted && imported) {
		return { name: undefined, open: true, createdByConnection: false, warnings: ['The port is only known after the import.'] };
	}

	if (matching.length > 1) {
		const name = group.known?.name ?? labels.get(group.label ?? '')?.name ?? 'new group';

		if (!wanted) throw new ChangeError(`Group ${quoteName(name)} has several ${word} ports. Set ${option} to one of: ${matching.map(port => quoteName(port.name)).join(', ')}.`);

		throw new ChangeError(`Group ${quoteName(name)} has several ${word} ports called ${quoteName(wanted)}. Set ${option} to exactly one port.`);
	}

	// A new port on a known group already has a canvas. Only a port from an earlier step has to wait.
	if (wanted && createMissing) return { name: wanted, open: !group.known, createdByConnection: true, warnings: [] };

	if (wanted && imported) return { name: wanted, open: true, createdByConnection: false, warnings: [] };

	const names = all.map(port => quoteName(port.name)).join(', ');
	const name = group.known?.name ?? labels.get(group.label ?? '')?.name ?? 'new group';

	throw new ChangeError(all.length === 0
		? `Group ${quoteName(name)} has no ${word} port. Set ${option} to a name and create_missing_ports to true to add one.`
		: (wanted
			? `Group ${quoteName(name)} has no ${word} port called ${quoteName(wanted)}. It has: ${names}.`
			: `Group ${quoteName(name)} has several ${word} ports. Set ${option} to one of: ${names}.`));
}

function sameTarget(one: Target, other: Target): boolean {
	return one.known !== null && other.known !== null
		? one.known.id === other.known.id
		: one.label !== null && other.label !== null && one.label.toLowerCase() === other.label.toLowerCase();
}

async function canvasOfGroup(client: NiFiClient, id: string): Promise<string> {
	const parent = (await getGroupFlow(client, id)).path.at(-2);

	if (!parent) throw new ChangeError('The top level of NiFi has no outside to connect to.');

	return parent.id;
}

function pathOf(flow: { readonly path: readonly { readonly name: string }[] }): string {
	return flow.path.map(crumb => shownName(crumb.name)).join(' / ');
}

function createdResult(created: Found): StepResult {
	return { text: `Created ${describe(created)}, id ${created.id}`, created };
}
