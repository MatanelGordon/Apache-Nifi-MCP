import { getGroupFlow, type NiFiClient } from 'nifi-analyzer';
import type { Located } from './basis.js';
import type { ComponentKind } from './resolve.js';
import type { Action } from './state.js';

/** What an earlier step of the same plan touches. It has not run yet when later steps are planned. */
export interface Effect {
	/** Components that exist now and whose state or validity the step can change. */
	readonly affects: readonly Located[];
	/** Groups that exist now and that the step puts something in. */
	readonly addsTo: readonly string[];
	readonly action: Action | null;
}

export interface StateDependency {
	/** The state of the component may be another one by the time it is its turn. */
	readonly depends: boolean;
	/** An earlier step may have started it. */
	readonly startsBefore: boolean;
}

/** The ids of the groups around a group, itself included. */
export type PathReader = (groupId: string) => Promise<readonly string[]>;

/** Plans ask for the same few groups over and over, so each is read once. */
export function createPathReader(client: NiFiClient): PathReader {
	const paths = new Map<string, Promise<readonly string[]>>();

	return groupId => {
		const path = paths.get(groupId) ?? getGroupFlow(client, groupId).then(flow => flow.path.map(group => group.id));

		paths.set(groupId, path);

		return path;
	};
}

const REFERENCE_KINDS: Readonly<Record<string, ComponentKind>> = { Processor: 'PROCESSOR', ControllerService: 'CONTROLLER_SERVICE' };

interface ServiceDto {
	readonly component?: { readonly referencingComponents?: readonly { readonly id?: string; readonly component?: { readonly groupId?: string; readonly referenceType?: string } }[] };
}

/** Changing a service also changes whether the components that use it are valid. */
export async function affectedByState(client: NiFiClient, component: Located): Promise<readonly Located[]> {
	if (component.kind !== 'CONTROLLER_SERVICE') return [component];

	const service = await client.get<ServiceDto>(`/controller-services/${component.id}`);
	const users = (service.component?.referencingComponents ?? []).flatMap(({ id, component: user }) => {
		const kind = REFERENCE_KINDS[user?.referenceType ?? ''];

		return id && kind ? [{ kind, id, groupId: user?.groupId ?? null }] : [];
	});

	return [component, ...users];
}

/** `affected` is what changing the state of `component` affects, see `affectedByState`. */
export async function stateDependency(
	readPath: PathReader, component: Located, affected: readonly Located[], earlier: readonly Effect[]
): Promise<StateDependency> {
	const touches = (one: Located, effect: Effect): Promise<boolean> => some(effect.affects, other => isSameOrInside(readPath, one, other));
	const addsTo = async (effect: Effect): Promise<boolean> =>
		component.kind === 'PROCESS_GROUP' && some(effect.addsTo, async id => (await readPath(id)).includes(component.id));

	return {
		depends: await some(earlier, async effect => await addsTo(effect) || some(affected, one => touches(one, effect))),
		startsBefore: await some(earlier.filter(effect => effect.action === 'start'), effect => touches(component, effect)),
	};
}

async function isSameOrInside(readPath: PathReader, one: Located, other: Located): Promise<boolean> {
	if (one.id === other.id) return true;

	return await isInside(readPath, one, other) || isInside(readPath, other, one);
}

async function isInside(readPath: PathReader, component: Located, group: Located): Promise<boolean> {
	if (group.kind !== 'PROCESS_GROUP') return false;

	const place = component.kind === 'PROCESS_GROUP' ? component.id : component.groupId;

	return place !== null && (await readPath(place)).includes(group.id);
}

async function some<T>(items: readonly T[], test: (item: T) => boolean | Promise<boolean>): Promise<boolean> {
	// oxlint-disable-next-line typescript/await-thenable -- Promise.all supports mixtures of immediate booleans and promises.
	return (await Promise.all(items.map(test))).some(Boolean);
}
