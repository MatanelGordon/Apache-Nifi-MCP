/**
 * What creating a processor and creating a controller service have in common: the checks before
 * anything happens, and one line in the change log for what NiFi made, whatever goes wrong after that.
 */
import { describeError, getGroupFlow, type GroupFlow, type NiFiClient, type Point } from 'nifi-analyzer';
import { z } from 'zod';
import { createChangeLog, type ChangeLog } from '../agent/change-log.js';
import { isExpected, type ChangeTarget, type ToolContext } from '../agent/tool.js';
import { describe, findComponent, quoteName, singleLine, type Found } from '../changes/resolve.js';
import { componentReference, createGroupFields } from '../changes/steps.js';
import { bundleName, readDefinition, resolveType, shortType, type ComponentType, type TypeDefinition, type TypeKind } from '../nifi/component-types.js';
import { createComponent, refuseTakenName } from '../nifi/create-components.js';
import { showPoint } from '../nifi/positions.js';
import { watchWrites } from '../nifi/writes.js';
import { pathOf } from './format.js';
import { planProperties, updateFields } from './processor-settings.js';
import { placeTarget } from './targets.js';

export const creationFields = {
	group: componentReference.default('root').describe('The process group to create it in: name, id or path.'),
	type: z.string().trim().min(1).max(300).describe('The short type name or the full class, as the search for types shows it.'),
	bundle: z.string().trim().min(1).max(600).optional().describe('group:artifact:version. Only needed when the type is installed more than once.'),
	name: createGroupFields.name.optional().describe('Its name, which nothing else in the group may have. The short type name when left out.'),
	properties: updateFields.properties.describe('Property values by name or display name, such as {"Number of Records": "10"}. A controller service is given by its name or id.'),
};

export type CreationArgs = z.output<z.ZodObject<typeof creationFields>>;

/** How a request says that something goes on the top level, besides naming the whole flow. */
const TOP_LEVEL_NAMES: readonly string[] = ['canvas', 'top level'];

/**
 * The group it goes into. Unlike a new group, which is empty, a new processor can do anything NiFi
 * can, and the model picks its name. So at the top level its own name does not count either: a hidden
 * instruction could name it after any word of the request.
 */
export const creationTarget = async ({ group }: Pick<CreationArgs, 'group'>, { client }: ToolContext): Promise<readonly ChangeTarget[]> =>
	[await placeTarget(client, group, TOP_LEVEL_NAMES)];

export interface Creating {
	readonly kind: TypeKind;
	readonly args: CreationArgs;
	/** Null for what is not drawn on the canvas. */
	readonly place: (flow: GroupFlow) => Point | null;
	/** Sets what was asked for besides the type and the name. Records what it did in the log it is given. */
	readonly setUp: (created: Found, log: ChangeLog, acceptsOwn: boolean | null) => Promise<string | null>;
	/** Said when `setUp` could not do all of it. */
	readonly advice: string;
	/** What keeps it from running. Problems that `said` already names are not repeated. */
	readonly outlook: (created: Found, said: string) => Promise<string>;
}

export async function create({ client, changes }: ToolContext, { kind, args, place, setUp, advice, outlook }: Creating): Promise<string> {
	const type = await resolveType(client, kind, args.type, args.bundle);
	const group = await findComponent(client, args.group, ['PROCESS_GROUP']);
	const flow = await getGroupFlow(client, group.id);
	const name = args.name ?? shortType(type.type);

	await refuseTakenName(client, flow, kind, name);
	const definition = Object.keys(args.properties ?? {}).length > 0 ? await readDefinition(client, kind, type) : null;

	// A wrong property name is better refused now than found on a component that is there already.
	if (definition) {
		planProperties(definition.properties, args.properties ?? {}, definition.acceptsOwn, `type ${quoteName(shortType(type.type))}`);
	}

	const position = place(flow);

	const made: Omit<Found, 'id'> = { kind: kind === 'processor' ? 'PROCESSOR' : 'CONTROLLER_SERVICE', name, groupId: flow.id, groupPath: pathOf(flow) };
	const text = describe({ ...made, id: '' });
	const watched = watchWrites(client);
	const id = await createComponent(watched.client, flow.id, kind, type, name, position).catch((error: unknown) => {
		// What NiFi refused is not there. What it may have made all the same is listed.
		if (watched.mayHaveChanged()) changes.record(`Failed: Create ${text}. ${singleLine(describeError(error))}`);

		throw error;
	});
	const created: Found = { ...made, id };
	const line = `Created ${text} of type ${quoteName(type.type)} (${quoteName(bundleName(type.bundle))})${position ? ` at ${showPoint(position)}` : ''}, id ${id}.`;

	// From here on it exists. So nothing below may end as a failure that reads as if it did not.
	const details = createChangeLog();

	try {
		const settings = await setUp(created, details, definition?.acceptsOwn ?? null).catch((error: unknown) => {
			if (!isExpected(error)) throw error;

			return `It was created, but not everything was set: ${describeError(error)}\n${advice}`;
		});
		const problems = await outlook(created, settings ?? '').catch((error: unknown) => {
			if (!isExpected(error)) throw error;

			return `What it still needs could not be read: ${describeError(error)}`;
		});

		return [`Done: ${line}`, settings, problems].filter(Boolean).join('\n');
	} finally {
		changes.record([line, ...details.lines()].join(' '));
	}
}

export const problemList = (problems: readonly string[]): string => problems.map(problem => `- ${singleLine(problem)}`).join('\n');

export interface CreationChecked {
	readonly type: ComponentType;
	readonly group: Found;
	readonly flow: GroupFlow;
	readonly name: string;
	readonly definition: TypeDefinition | null;
}

/** Validates that a component can be created without actually creating it. */
export async function checkCreation(client: NiFiClient, kind: TypeKind, args: CreationArgs): Promise<CreationChecked> {
	const type = await resolveType(client, kind, args.type, args.bundle);
	const group = await findComponent(client, args.group, ['PROCESS_GROUP']);
	const flow = await getGroupFlow(client, group.id);
	const name = args.name ?? shortType(type.type);

	await refuseTakenName(client, flow, kind, name);

	const definition = Object.keys(args.properties ?? {}).length > 0 ? await readDefinition(client, kind, type) : null;

	if (definition) {
		planProperties(definition.properties, args.properties ?? {}, definition.acceptsOwn, `type ${quoteName(shortType(type.type))}`);
	}

	return { type, group, flow, name, definition };
}
