import { defineChangeTool, type PreparedChange, type AgentTool, type ToolContext } from '../agent/tool.js';
import { digest } from '../changes/basis.js';
import { CONNECT_KINDS, planSteps, STATE_KINDS, type PlannedStep } from '../changes/plan.js';
import { ChangeError, quoteName, singleLine } from '../changes/resolve.js';
import { runSteps, type DoneStep, type FailedStep } from '../changes/run.js';
import { connectFields, createGroupFields, createPortFields, importFlowFields, setStateFields, type Step } from '../changes/steps.js';
import { watchWrites, type WatchedClient } from '../nifi/writes.js';
import { componentTarget, placeTarget } from './targets.js';

/** The place at the top level is called the whole flow, which reads as if an import changed all of it. */
const importNote = ({ version, parent }: { readonly version?: unknown; readonly parent: string }): string => [
	parent === 'root' ? 'It adds one new group at the top level, which is right only when the request names no other place, and changes nothing that is there.' : 'It adds one new group in that place, and changes nothing that is there.',
	version === undefined ? 'No version is given, so it takes the latest.' : '',
].filter(Boolean).join(' ');

/**
 * The tools that change NiFi. Each checks the change against the live flow first, refuses what
 * cannot work, then leaves the write and the log for when it runs.
 */
export const changeTools: readonly AgentTool[] = [
	defineChangeTool({
		name: 'set_state',
		description: 'Starts, stops, enables or disables a processor, port, process group or controller service. On a group it acts on everything inside that can be changed, and says what it left out.',
		input: setStateFields,
		decide: true,
		targets: async ({ component }, { client }) => [await componentTarget(client, component, STATE_KINDS)],
		waitingFor: ({ action, component }) => `${action} ${quoteName(component)}`,
		prepare: (fields, context) => prepare(context, { do: 'set_state', ...fields }),
	}),
	defineChangeTool({
		name: 'create_group',
		description: 'Creates an empty process group on a free spot of the canvas.',
		input: createGroupFields,
		targets: async ({ parent, name }, { client }) => [await placeTarget(client, parent, [name])],
		waitingFor: ({ name }) => `create group ${quoteName(name)}`,
		prepare: (fields, context) => prepare(context, { do: 'create_group', ...fields }),
	}),
	defineChangeTool({
		name: 'create_port',
		description: 'Creates an input or output port, through which a process group exchanges FlowFiles with its surroundings.',
		input: createPortFields,
		targets: async ({ group, name }, { client }) => [await placeTarget(client, group, [name])],
		waitingFor: ({ direction, name }) => `create ${direction} port ${quoteName(name)}`,
		prepare: (fields, context) => prepare(context, { do: 'create_port', ...fields }),
	}),
	defineChangeTool({
		name: 'import_flow',
		description: 'Adds a versioned flow from a NiFi Registry bucket as a new process group. Nothing in it is started.',
		input: importFlowFields,
		decide: { describe: importNote },
		// What arrives is the flow, so at the top level the request must name the flow, not only the name the new group gets.
		targets: async ({ parent, flow }, { client }) => [await placeTarget(client, parent, [flow])],
		waitingFor: ({ flow }) => `import flow ${quoteName(flow)}`,
		prepare: (fields, context) => prepare(context, { do: 'import_flow', ...fields }),
	}),
	defineChangeTool({
		name: 'connect',
		description: 'Connects two components on the same canvas: processors, process groups, ports or funnels. For a process group it picks the right port, or creates one when create_missing_ports is true.',
		input: connectFields,
		decide: true,
		targets: async ({ from, to }, { client }) => [await componentTarget(client, from, CONNECT_KINDS), await componentTarget(client, to, CONNECT_KINDS)],
		waitingFor: ({ from, to }) => `connect ${quoteName(from)} to ${quoteName(to)}`,
		prepare: (fields, context) => prepare(context, { do: 'connect', ...fields }),
	}),
];

async function prepare({ client, changes }: ToolContext, step: Step): Promise<PreparedChange> {
	const watched = watchWrites(client);
	const [planned] = await planSteps(watched.client, [step]);

	if (!planned) throw new ChangeError('NiFi could not plan this step.');

	return {
		summary: [planned.summary, ...planned.warnings.map(warning => `Note: ${warning}`)].map(singleLine).join(' '),
		basis: digest([planned.step, planned.basis, planned.affectedIds]),
		references: references(planned.step),
		touches: [...touches(planned), ...planned.coveredIds ?? planned.affectedIds ?? []],
		reads: planned.within,
		run: requireComplete => execute(watched, changes, planned, requireComplete),
	};
}

// Keep the caller's flow name for a top-level import. The parent is the component in NiFi.
function references(step: Step): Record<string, string> {
	switch (step.do) {
		case 'set_state': return { component: step.component };
		case 'create_group': case 'import_flow': return { parent: step.parent };
		case 'create_port': return { group: step.group };
		case 'connect': return { from: step.from, to: step.to };
	}
}

/** Two different additions to the same group can be planned together. */
function touches({ step, createdName }: PlannedStep): readonly string[] {
	switch (step.do) {
		case 'set_state': return [step.component];
		case 'create_group': return [`${step.parent}/group/${step.name.toLowerCase()}`];
		case 'import_flow': return [`${step.parent}/group/${(createdName ?? step.name ?? step.flow).toLowerCase()}`];
		case 'create_port': return [`${step.group}/${step.direction}/${step.name.toLowerCase()}`];
		case 'connect': return [
			step.from, step.to,
			...step.create_missing_ports && step.from_port ? [`${step.from}/output/${step.from_port.toLowerCase()}`] : [],
			...step.create_missing_ports && step.to_port ? [`${step.to}/input/${step.to_port.toLowerCase()}`] : [],
		];
	}
}

async function execute(watched: WatchedClient, changes: ToolContext['changes'], planned: PlannedStep, requireComplete = false): Promise<string> {
	// A step that NiFi refused before it took any part of it changed nothing, so it is not listed.
	const outcome = await runSteps([planned], ran => {
		if (ran.state === 'done' || watched.mayHaveChanged()) changes.record(logLine(ran));
	}, requireComplete);

	if (outcome.state === 'failed') throw new ChangeError(outcome.error);

	return outcome.steps.map(done => [`Done: ${done.result}`, ...done.warnings.map(warning => `Note: ${warning}`)].join('\n')).join('\n');
}

/** What the person reads under the answer. Text from NiFi stays on one line, so that it cannot add items to the list. */
function logLine({ state, summary, result }: DoneStep | FailedStep): string {
	return state === 'done' ? result : `Failed: ${summary}. ${singleLine(result)}`;
}
