/** Creates one processor or controller service. NiFi creates them stopped and disabled. */
import type { GroupFlow, NiFiClient, Point } from 'nifi-analyzer';
import { ChangeError, quoteName, shownPath } from '../changes/resolve.js';
import type { ComponentType, TypeKind } from './component-types.js';
import { change, NEW_REVISION, type RevisionedEntity } from './revision.js';
import { getControllerServices } from './services.js';

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * NiFi allows the same name twice, but the next call could then not tell the two apart. What this
 * user may not view does not count, because no name leads to it anyway.
 */
export async function refuseTakenName(client: NiFiClient, flow: GroupFlow, kind: TypeKind, name: string): Promise<void> {
	const place = shownPath(flow.path.map(crumb => crumb.name).join(' / '));

	if (kind === 'processor') {
		const taken = [...flow.processors, ...flow.ports, ...flow.groups].some(component => component.readable && same(component.name, name));

		if (taken) throw new ChangeError(`There already is a component called ${quoteName(name)} in ${place}. Use that one, or give another name.`);

		return;
	}

	// A processor picks its service by name among those of its group and of every group around it.
	const services = await getControllerServices(client, flow.id, { includeAncestors: true, includeDescendants: false });
	const taken = services.find(service => same(service.name, name));

	if (taken) throw new ChangeError(`There already is a controller service called ${quoteName(name)} that ${place} can use, id ${taken.id}. Use that one, or give another name.`);
}

export async function createComponent(
	client: NiFiClient, groupId: string, kind: TypeKind, { type, bundle }: ComponentType, name: string, position: Point | null
): Promise<string> {
	const component = { type, bundle, name, ...position && { position } };
	const { id } = await change(client.post<RevisionedEntity>(`/process-groups/${encodeURIComponent(groupId)}/${kind}s`, { revision: NEW_REVISION, component }));

	if (!id) throw new ChangeError(`NiFi accepted ${quoteName(name)} but did not say its id. Look in the group before you create it again.`);

	return id;
}
