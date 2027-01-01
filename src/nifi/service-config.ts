/** The properties of one controller service: reading them, and setting them while it is disabled. */
import type { NiFiClient } from 'nifi-analyzer';
import { ChangeError } from '../changes/resolve.js';
import { toProperties, type Property } from './processor-config.js';
import { putWithRevision } from './revision.js';

export interface ServiceSettings {
	readonly properties: readonly Property[];
	readonly validationErrors: readonly string[];
	/** NiFi is still checking them, so the errors may be those of before. */
	readonly isValidating: boolean;
}

interface ServiceDto {
	readonly component?: Parameters<typeof toProperties>[0] & { readonly validationErrors?: readonly string[]; readonly validationStatus?: string };
}

const pathOf = (id: string): string => `/controller-services/${encodeURIComponent(id)}`;

export async function readServiceSettings(client: NiFiClient, id: string): Promise<ServiceSettings> {
	const { component } = await client.get<ServiceDto>(pathOf(id));

	if (!component) throw new ChangeError(`This NiFi user may not view controller service ${id}.`);

	return { properties: toProperties(component), validationErrors: component.validationErrors ?? [], isValidating: component.validationStatus === 'VALIDATING' };
}

export async function setServiceProperties(client: NiFiClient, id: string, properties: Readonly<Record<string, string | null>>): Promise<void> {
	await putWithRevision(client, pathOf(id), { component: { id, properties } });
}
