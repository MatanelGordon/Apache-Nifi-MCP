import type { NiFiClient } from 'nifi-analyzer';
import type { ChangeLog } from '../agent/change-log.js';
import { withHeartbeat } from '../agent/heartbeat.js';
import { defineTool, type AgentTool, type PreparedChange, type ToolContext } from '../agent/tool.js';
import { parentBasis, digest } from '../changes/basis.js';
import { ChangeError, describe, quoteName, singleLine, type Found } from '../changes/resolve.js';
import { shortType } from '../nifi/component-types.js';
import { TIMING, waitFor, type Timing } from '../nifi/processor-config.js';
import { readServiceSettings, setServiceProperties } from '../nifi/service-config.js';
import { watchWrites } from '../nifi/writes.js';
import { checkCreation, create, creationFields, creationTarget, problemList, type CreationArgs } from './creating.js';
import { planProperties, propertyTook, type PropertyChange } from './processor-settings.js';

/** With other timing in tests, which cannot wait for real checks. */
export function createServiceTool(timing: Timing = TIMING): AgentTool {
	return defineTool({
		name: 'create_controller_service',
		description: 'Creates one controller service, such as a record reader or writer, in a process group. Everything inside that group can use it. Sets its properties, and says what it still needs to be valid. It is disabled: enable it with set_state before the processors that use it are started. Look its type up with find_service_types first.',
		input: creationFields,
		changesNiFi: true,
		decide: true,
		targets: creationTarget,
		prepare: (args, context) => prepareCreate(args, context, timing),
		run: (args, context) => withHeartbeat(context.progress, `Waiting for NiFi to create controller service ${quoteName(args.name ?? args.type)}`, create(context, {
			kind: 'controller-service', args,
			place: () => null,
			setUp: (created, log, acceptsOwn) => setProperties(context, created, args.properties ?? {}, log, acceptsOwn),
			advice: 'This server cannot change the properties of a service afterwards. Say so in your answer, and do not create it again.',
			outlook: created => outlook(context.client, created, timing),
		})),
	});
}

async function prepareCreate(args: CreationArgs, context: ToolContext, timing: Timing): Promise<PreparedChange> {
	const { type, group, name } = await checkCreation(context.client, 'controller-service', args);
	const parent = await parentBasis(context.client, group);
	const summary = singleLine(`Create controller service ${quoteName(name)} of type ${quoteName(shortType(type.type))} in ${describe(group)}`);

	return {
		summary,
		basis: digest([type.type, type.bundle, group.id, name, parent]),
		references: { group: group.id },
		touches: [`${group.id}/controller-service/${name.toLowerCase()}`],
		run: () => withHeartbeat(context.progress, `Waiting for NiFi to create controller service ${quoteName(name)}`, create(context, {
			kind: 'controller-service', args,
			place: () => null,
			setUp: (created, log, acceptsOwn) => setProperties(context, created, args.properties ?? {}, log, acceptsOwn),
			advice: 'This server cannot change the properties of a service afterwards. Say so in your answer, and do not create it again.',
			outlook: created => outlook(context.client, created, timing),
		})),
	};
}

export const createControllerService: AgentTool = createServiceTool();

/** NiFi only tells the allowed values of a new service once it exists, such as the other services it can refer to. */
async function setProperties({ client }: ToolContext, created: Found, given: Readonly<Record<string, string | null>>, log: ChangeLog, acceptsOwn: boolean | null): Promise<string | null> {
	if (Object.keys(given).length === 0) return null;

	const before = await readServiceSettings(client, created.id);
	const changes = planProperties(before.properties, given, acceptsOwn, describe(created));

	if (changes.length === 0) return null;

	const watched = watchWrites(client);

	try {
		await setServiceProperties(watched.client, created.id, Object.fromEntries(changes.map(({ property, value }) => [property.name, value])));
	} catch (error) {
		if (watched.mayHaveChanged()) log.record('Setting its properties failed, and may have happened in part.');

		throw error;
	}

	const { properties } = await readServiceSettings(client, created.id);
	const confirmed = changes.filter(change => propertyTook(change, properties));

	if (confirmed.length > 0) log.record(`Set ${confirmed.map(phrase).join(', ')}.`);

	const missed = changes.filter(change => !confirmed.includes(change));

	if (missed.length > 0) throw new ChangeError(`NiFi accepted ${missed.map(({ property }) => quoteName(property.displayName)).join(', ')}, but does not show the new value.`);

	return log.lines().join('\n');
}

/** Sensitive values never appear. */
function phrase({ property, value }: PropertyChange): string {
	const label = quoteName(property.displayName);

	if (value === null) return `${label} to nothing`;

	return property.current.sensitive ? label : `${label} to ${quoteName(value)}`;
}

async function outlook(client: NiFiClient, { id }: Found, timing: Timing): Promise<string> {
	const now = await waitFor(() => readServiceSettings(client, id), ({ isValidating }) => !isValidating, timing.checkMs, timing.pollMs);

	if (now.isValidating) return 'It is disabled, and NiFi is still checking its settings.';

	return now.validationErrors.length === 0
		? 'It is disabled and valid. Enable it with set_state.'
		: `It is disabled, and cannot be enabled until this is fixed:\n${problemList(now.validationErrors)}`;
}
