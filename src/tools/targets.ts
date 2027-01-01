/** What a change tool would change, found in NiFi, and the names by which a request can name it (see `agent/scope.ts`). */
import { getGroupFlow, type NiFiClient } from 'nifi-analyzer';
import type { ChangeTarget } from '../agent/tool.js';
import { findComponent, kindName, quoteName, type ComponentKind, type Found } from '../changes/resolve.js';

/** How a request names the whole flow, besides the name and id of the root group, as in “start everything”. */
export const ROOT_NAMES: readonly string[] = ['root', 'whole flow', 'entire flow', 'everything'];

/** One component, found as the tool itself will find it. */
export async function componentTarget(client: NiFiClient, reference: string, kinds: readonly ComponentKind[]): Promise<ChangeTarget> {
	return targetOf(client, await findComponent(client, reference, kinds));
}

/**
 * The group something new goes into. At the top level a request may name the new thing instead, as in
 * “create a group Archive”: it changes nothing that is there. Deeper down the group must be named,
 * so the model cannot pick some group the request never mentions.
 */
export async function placeTarget(client: NiFiClient, group: string, newNames: readonly string[]): Promise<ChangeTarget> {
	const found = await findComponent(client, group, ['PROCESS_GROUP']);
	const target = await targetOf(client, found);

	return found.groupId === null ? { ...target, names: [...target.names, ...newNames] } : target;
}

/**
 * A component is named by its name, its id, or the name of a group it is in. The root group is not
 * such a group: naming the flow is not naming everything in it.
 */
async function targetOf(client: NiFiClient, found: Found): Promise<ChangeTarget> {
	if (found.groupId === null) return { label: `the whole flow (process group ${quoteName(found.name)})`, names: [found.name, found.id, ...ROOT_NAMES] };

	const groups = (await getGroupFlow(client, found.groupId)).path.slice(1).map(crumb => crumb.name);
	const what = found.kind === 'FUNNEL' ? `funnel (id ${found.id})` : `${kindName(found.kind)} ${quoteName(found.name)}`;

	return { label: `${what}${groups.length > 0 ? ` in ${quoteName(groups.join(' / '))}` : ''}`, names: [found.name, found.id, ...groups] };
}
