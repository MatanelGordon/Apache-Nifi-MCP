import type { NiFiClient } from 'nifi-analyzer';

export interface ControllerService {
	readonly id: string;
	readonly name: string;
	readonly type: string;
	readonly groupId: string | null;
	readonly state: string;
	readonly validationErrors: readonly string[];
	readonly usedBy: ReadonlyArray<{ readonly id: string; readonly name: string; readonly state: string }>;
}

interface ControllerServiceDto {
	readonly id?: string;
	readonly parentGroupId?: string;
	readonly component?: {
		readonly name?: string; readonly type?: string; readonly state?: string; readonly parentGroupId?: string;
		readonly validationErrors?: readonly string[];
		readonly referencingComponents?: ReadonlyArray<{ readonly id?: string; readonly component?: { readonly name?: string; readonly state?: string } }>;
	};
}

export async function getControllerServices(
	client: NiFiClient,
	groupId: string,
	scope: { readonly includeAncestors: boolean; readonly includeDescendants: boolean }
): Promise<ControllerService[]> {
	const { controllerServices = [] } = await client.get<{ controllerServices?: ControllerServiceDto[] }>(
		`/flow/process-groups/${encodeURIComponent(groupId)}/controller-services`,
		{ query: { includeAncestorGroups: scope.includeAncestors, includeDescendantGroups: scope.includeDescendants } }
	);
	return controllerServices.map(toControllerService);
}

function toControllerService(entity: ControllerServiceDto): ControllerService {
	const { component } = entity;
	return {
		id: entity.id ?? '',
		name: component?.name ?? 'No permission to view',
		type: component?.type?.split('.').at(-1) ?? 'Unknown',
		groupId: component?.parentGroupId ?? entity.parentGroupId ?? null,
		state: component?.state ?? 'UNKNOWN',
		validationErrors: component?.validationErrors ?? [],
		usedBy: (component?.referencingComponents ?? []).map(r => ({
			id: r.id ?? '',
			name: r.component?.name ?? 'No permission to view',
			state: r.component?.state ?? 'UNKNOWN',
		})),
	};
}
