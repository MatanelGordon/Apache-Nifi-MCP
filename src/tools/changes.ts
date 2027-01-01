import { withHeartbeat } from '../agent/heartbeat.js';
import { defineTool, type AgentTool, type ToolContext } from '../agent/tool.js';
import { CONNECT_KINDS, planSteps, STATE_KINDS } from '../changes/plan.js';
import { ChangeError, quoteName, singleLine } from '../changes/resolve.js';
import { runSteps, type DoneStep, type FailedStep } from '../changes/run.js';
import { connectFields, createGroupFields, createPortFields, importFlowFields, setStateFields, type Step } from '../changes/steps.js';
import { watchWrites } from '../nifi/writes.js';
import { componentTarget, placeTarget } from './targets.js';

/** The place at the top level is called the whole flow, which reads as if an import changed all of it. */
const importNote = ({ version, parent }: { readonly version?: unknown; readonly parent: string }): string => [
	parent === 'root' ? 'It adds one new group at the top level, which is right only when the request names no other place, and changes nothing that is there.' : 'It adds one new group in that place, and changes nothing that is there.',
	version === undefined ? 'No version is given, so it takes the latest.' : '',
].filter(Boolean).join(' ');

/**
 * The tools that change NiFi. Each checks the change against the live flow first, refuses what
 * cannot work, then makes it at once and records it in the change log (ADR-0003).
 */
export const changeTools: readonly AgentTool[] = [
	defineTool({
		name: 'set_state',
		description: 'Starts, stops, enables or disables a processor, port, process group or controller service. On a group it acts on everything inside that can be changed, and says what it left out.',
		input: setStateFields,
		changesNiFi: true,
		decide: true,
		targets: async ({ component }, { client }) => [await componentTarget(client, component, STATE_KINDS)],
		run: (fields, context) => change(context, { do: 'set_state', ...fields }),
	}),
	defineTool({
		name: 'create_group',
		description: 'Creates an empty process group on a free spot of the canvas.',
		input: createGroupFields,
		changesNiFi: true,
		targets: async ({ parent, name }, { client }) => [await placeTarget(client, parent, [name])],
		run: (fields, context) => change(context, { do: 'create_group', ...fields }),
	}),
	defineTool({
		name: 'create_port',
		description: 'Creates an input or output port, through which a process group exchanges FlowFiles with its surroundings.',
		input: createPortFields,
		changesNiFi: true,
		targets: async ({ group, name }, { client }) => [await placeTarget(client, group, [name])],
		run: (fields, context) => change(context, { do: 'create_port', ...fields }),
	}),
	defineTool({
		name: 'import_flow',
		description: 'Adds a versioned flow from a NiFi Registry bucket as a new process group. Nothing in it is started.',
		input: importFlowFields,
		changesNiFi: true,
		decide: { describe: importNote },
		// What arrives is the flow, so at the top level the request must name the flow, not only the name the new group gets.
		targets: async ({ parent, flow }, { client }) => [await placeTarget(client, parent, [flow])],
		run: (fields, context) => change(context, { do: 'import_flow', ...fields }),
	}),
	defineTool({
		name: 'connect',
		description: 'Connects two components on the same canvas: processors, process groups, ports or funnels. For a process group it picks the right port, or creates one when create_missing_ports is true.',
		input: connectFields,
		changesNiFi: true,
		decide: true,
		targets: async ({ from, to }, { client }) => [await componentTarget(client, from, CONNECT_KINDS), await componentTarget(client, to, CONNECT_KINDS)],
		run: (fields, context) => change(context, { do: 'connect', ...fields }),
	}),
];

function change({ client, changes, progress }: ToolContext, step: Step): Promise<string> {
	return withHeartbeat(progress, `Waiting for NiFi to ${waitingFor(step)}`, planAndRun(client, changes, step));
}

async function planAndRun(client: ToolContext['client'], changes: ToolContext['changes'], step: Step): Promise<string> {
	const watched = watchWrites(client);
	const planned = await planSteps(watched.client, [step]);
	// A step that NiFi refused before it took any part of it changed nothing, so it is not listed.
	const outcome = await runSteps(planned, ran => {
		if (ran.state === 'done' || watched.mayHaveChanged()) changes.record(logLine(ran));
	});

	if (outcome.state === 'failed') throw new ChangeError(outcome.error);

	return outcome.steps.map(done => [`Done: ${done.result}`, ...done.warnings.map(warning => `Note: ${warning}`)].join('\n')).join('\n');
}

/** For the heartbeat, in the words of the call, since the components are only found later. */
function waitingFor(step: Step): string {
	switch (step.do) {
		case 'set_state': return `${step.action} ${quoteName(step.component)}`;
		case 'create_group': return `create group ${quoteName(step.name)}`;
		case 'create_port': return `create ${step.direction} port ${quoteName(step.name)}`;
		case 'import_flow': return `import flow ${quoteName(step.flow)}`;
		case 'connect': return `connect ${quoteName(step.from)} to ${quoteName(step.to)}`;
	}
}

/** What the person reads under the answer. Text from NiFi stays on one line, so that it cannot add items to the list. */
function logLine({ state, summary, result }: DoneStep | FailedStep): string {
	return state === 'done' ? result : `Failed: ${summary}. ${singleLine(result)}`;
}
