import { z } from 'zod';
import type { NiFiClient } from 'nifi-analyzer';
import { withHeartbeat } from '../agent/heartbeat.js';
import { defineTool, type AgentTool, type PreparedChange, type ToolContext } from '../agent/tool.js';
import { parentBasis, digest } from '../changes/basis.js';
import { freePosition } from '../changes/layout.js';
import { describe, quoteName, singleLine, type Found } from '../changes/resolve.js';
import { pointFields } from '../changes/steps.js';
import { shortType } from '../nifi/component-types.js';
import { readProcessor, TIMING, waitFor, type Timing } from '../nifi/processor-config.js';
import { create, checkCreation, creationFields, creationTarget, problemList } from './creating.js';
import { checkPeriod, createProcessorSettingsTools, updateFields } from './processor-settings.js';

/** What NiFi gives a new processor. */
const DEFAULT_STRATEGY = 'TIMER_DRIVEN';
const DEFAULT_PERIOD = '0 sec';

const fields = {
	...creationFields,
	scheduling: z.object({
		strategy: updateFields.scheduling_strategy,
		period: updateFields.scheduling_period,
	}).optional().describe('When it runs, such as {"period": "1 sec"}. Without it a processor runs as often as it can.'),
	auto_terminate: updateFields.auto_terminate.describe('Relationships whose FlowFiles end here, such as ["failure"].'),
	position: z.object(pointFields).optional().describe('Where its top left corner goes. A free spot when left out.'),
};

type Args = z.output<z.ZodObject<typeof fields>>;

/** With other timing in tests, which cannot wait for real checks. */
export function createProcessorTool(timing: Timing = TIMING): AgentTool {
	return defineTool({
		name: 'create_processor',
		description: 'Creates one processor in a process group, sets its properties, schedule and auto-terminated relationships, and says what it still needs to be valid. It is stopped: start it with set_state. Look its type up with find_processor_types first. Create the controller services it uses before it.',
		input: fields,
		changesNiFi: true,
		decide: true,
		targets: creationTarget,
		prepare: (args, context) => prepareCreate(args, context, timing),
		run: (args, context) => withHeartbeat(context.progress, `Waiting for NiFi to create processor ${quoteName(args.name ?? args.type)}`, createOne(args, context, timing)),
	});
}

async function prepareCreate(args: Args, context: ToolContext, timing: Timing): Promise<PreparedChange> {
	const { type, group, name } = await checkCreation(context.client, 'processor', args);
	const parent = await parentBasis(context.client, group);
	const summary = singleLine(`Create processor ${quoteName(name)} of type ${quoteName(shortType(type.type))} in ${describe(group)}`);

	return {
		summary,
		basis: digest([type.type, type.bundle, group.id, name, parent]),
		references: { group: group.id },
		touches: [`${group.id}/processor/${name.toLowerCase()}`],
		run: () => withHeartbeat(context.progress, `Waiting for NiFi to create processor ${quoteName(name)}`, createOne(args, context, timing)),
	};
}

export const createProcessor: AgentTool = createProcessorTool();

async function createOne(args: Args, context: ToolContext, timing: Timing): Promise<string> {
	const { scheduling } = args;

	// This needs no processor to check, so it is refused before there is one.
	if (scheduling) checkPeriod(scheduling.strategy ?? DEFAULT_STRATEGY, scheduling.period ?? DEFAULT_PERIOD);

	return create(context, {
		kind: 'processor', args,
		place: flow => args.position ?? freePosition(flow, 'processor'),
		setUp: (created, log) => applySettings(created, args, { ...context, changes: log }, timing),
		advice: 'Set the rest with update_processor_settings. Do not create it again.',
		outlook: (created, said) => outlook(context.client, created, said, timing),
	});
}

/** By the tool that changes settings, so that a new processor gets the same checks and the same words. */
async function applySettings({ id }: Found, { properties, scheduling, auto_terminate }: Args, context: ToolContext, timing: Timing): Promise<string | null> {
	const settings = {
		...properties && Object.keys(properties).length > 0 && { properties },
		...scheduling?.strategy && { scheduling_strategy: scheduling.strategy },
		...scheduling?.period && { scheduling_period: scheduling.period },
		...auto_terminate && auto_terminate.length > 0 && { auto_terminate },
	};

	if (Object.keys(settings).length === 0) return null;

	const update = createProcessorSettingsTools(timing).find(tool => tool.name === 'update_processor_settings');

	if (!update) throw new Error('There is no tool update_processor_settings.');

	return update.run({ processor: id, ...settings }, context);
}

async function outlook(client: NiFiClient, { id }: Found, said: string, timing: Timing): Promise<string> {
	const now = await waitFor(() => readProcessor(client, id), ({ runStatus }) => runStatus !== 'Validating', timing.checkMs, timing.pollMs);
	const schedule = `It is stopped. Once started it runs ${now.config.schedulingStrategy} every ${quoteName(now.config.schedulingPeriod)}.`;

	if (now.runStatus === 'Validating') return `${schedule} NiFi is still checking its settings.`;

	if (now.validationErrors.length === 0) return `${schedule} It is valid.`;

	const unsaid = now.validationErrors.filter(problem => !said.includes(singleLine(problem)));

	return unsaid.length === 0 ? schedule : `${schedule} It is not valid yet. What is missing:\n${problemList(unsaid)}`;
}
