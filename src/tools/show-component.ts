import { getGroupFlow, type NiFiClient, searchFlow } from 'nifi-analyzer';
import { findComponent, kindName, UUID, type ComponentKind } from '../changes/resolve.js';
import { getControllerServices } from '../nifi/services.js';
import { arrow, connectionDetails, groupNames, groupOutline, processorDetails } from './format.js';

const KINDS: readonly ComponentKind[] = ['PROCESSOR', 'INPUT_PORT', 'OUTPUT_PORT', 'CONTROLLER_SERVICE', 'PROCESS_GROUP'];

export async function showComponent(client: NiFiClient, reference: string): Promise<string> {
	const connection = UUID.test(reference) ? await showConnection(client, reference) : null;

	if (connection) return connection;

	const found = await findComponent(client, reference, KINDS);

	if (found.kind === 'PROCESS_GROUP') return groupOutline(await getGroupFlow(client, found.id));

	if (found.kind === 'CONTROLLER_SERVICE') {
		const services = await getControllerServices(client, found.groupId ?? 'root', { includeAncestors: true, includeDescendants: false });
		const service = services.find(candidate => candidate.id === found.id);

		return service
			? `# ${service.name} (${service.type})\nid ${service.id}\n\nState: ${service.state}\n${service.validationErrors.map(e => `Problem: ${e}`).join('\n')}\nUsed by: ${service.usedBy.map(u => `${u.name} (${u.state.toLowerCase()})`).join(', ') || 'nothing'}`
			: `“${found.name}” can no longer be found.`;
	}

	const flow = await getGroupFlow(client, found.groupId ?? 'root');
	const processor = flow.processors.find(candidate => candidate.id === found.id);

	if (processor) return processorDetails(processor, found.groupPath, flow);

	const port = flow.ports.find(candidate => candidate.id === found.id);
	const connections = flow.connections.filter(c => c.source.id === found.id || c.destination.id === found.id);

	return [
		`# ${found.name} (${kindName(found.kind)})\nin ${found.groupPath} · id ${found.id}`,
		`Status: ${port?.status ?? 'Unknown'}`,
		...(port?.validationErrors ?? []).map(error => `Problem: ${error}`),
		...connections.map(c => arrow(c, groupNames(flow))),
	].join('\n');
}

/** Only by id, because connections often have the name of a port or a relationship. */
async function showConnection(client: NiFiClient, id: string): Promise<string | null> {
	const hit = (await searchFlow(client, id)).find(candidate => candidate.kind === 'CONNECTION' && candidate.id === id.toLowerCase());

	if (!hit?.groupId) return null;

	const flow = await getGroupFlow(client, hit.groupId);
	const connection = flow.connections.find(candidate => candidate.id === hit.id);

	return connection ? connectionDetails(connection, flow) : null;
}
