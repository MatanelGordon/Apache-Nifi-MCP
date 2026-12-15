import { defineTool, type AgentTool, type ToolContext } from '../agent/tool.js';
import { planSteps } from '../changes/plan.js';
import { ChangeError } from '../changes/resolve.js';
import { runSteps, type DoneStep, type FailedStep } from '../changes/run.js';
import { connectFields, createGroupFields, createPortFields, importFlowFields, setStateFields, type Step } from '../changes/steps.js';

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
		run: (fields, context) => change(context, { do: 'set_state', ...fields }),
	}),
	defineTool({
		name: 'create_group',
		description: 'Creates an empty process group on a free spot of the canvas.',
		input: createGroupFields,
		changesNiFi: true,
		run: (fields, context) => change(context, { do: 'create_group', ...fields }),
	}),
	defineTool({
		name: 'create_port',
		description: 'Creates an input or output port, through which a process group exchanges FlowFiles with its surroundings.',
		input: createPortFields,
		changesNiFi: true,
		run: (fields, context) => change(context, { do: 'create_port', ...fields }),
	}),
	defineTool({
		name: 'import_flow',
		description: 'Adds a versioned flow from a NiFi Registry bucket as a new process group. Nothing in it is started.',
		input: importFlowFields,
		changesNiFi: true,
		run: (fields, context) => change(context, { do: 'import_flow', ...fields }),
	}),
	defineTool({
		name: 'connect',
		description: 'Connects two components on the same canvas: processors, process groups, ports or funnels. For a process group it picks the right port, or creates one when create_missing_ports is true.',
		input: connectFields,
		changesNiFi: true,
		run: (fields, context) => change(context, { do: 'connect', ...fields }),
	}),
];

async function change({ client, changes }: ToolContext, step: Step): Promise<string> {
	const planned = await planSteps(client, [step]);
	const outcome = await runSteps(planned, ran => changes.record(logLine(ran)));
	if (outcome.state === 'failed') throw new ChangeError(outcome.error);
	return outcome.steps.map(done => [`Done: ${done.result}`, ...done.warnings.map(warning => `Note: ${warning}`)].join('\n')).join('\n');
}

/** What the person reads under the answer. A failed step may have changed something too, so it is listed. */
function logLine({ state, summary, result }: DoneStep | FailedStep): string {
	return state === 'done' ? result : `Failed: ${summary}. ${result}`;
}
