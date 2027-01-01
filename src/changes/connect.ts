import { getGroupFlow, type GroupFlow, type NiFiClient, type Port, sleep } from 'nifi-analyzer';
import { createPort, type ConnectionEnd } from '../nifi/mutations.js';
import { freePosition } from './layout.js';
import { shownName, ChangeError, describe, quoteName, type Found } from './resolve.js';
import type { StepOf } from './steps.js';

/** Ports of remote process groups are the only ends of an arrow that cannot be chosen. */
type LocalEnd = ConnectionEnd & { readonly type: 'PROCESSOR' | 'FUNNEL' | Port['kind'] };

export interface End {
	readonly label: string;
	/** Null while the port still has to be created. */
	readonly end: LocalEnd | null;
	readonly newPort: { readonly groupId: string; readonly kind: Port['kind']; readonly name: string; readonly groupName: string } | null;
	/** The group whose canvas shows this end of the arrow. */
	readonly canvasId: string;
}

export interface ConnectionPlan {
	readonly source: End;
	readonly destination: End;
	readonly relationships: readonly string[];
	readonly warnings: readonly string[];
}

type Options = Pick<StepOf<'connect'>, 'relationships' | 'from_port' | 'to_port' | 'create_missing_ports'>;
export type Side = 'source' | 'destination';

/** Works out what NiFi needs for "draw an arrow from A to B", including ports of groups. */
export async function planConnection(client: NiFiClient, from: Found, to: Found, options: Options): Promise<ConnectionPlan> {
	const [source, destination] = await Promise.all([
		findEnd(client, from, 'source', options.from_port, options.create_missing_ports),
		findEnd(client, to, 'destination', options.to_port, options.create_missing_ports),
	]);

	if (source.canvasId !== destination.canvasId) {
		throw new ChangeError(
			`NiFi cannot draw an arrow straight from ${describe(from)} to ${describe(to)}, because they are in different process groups. `
			+ 'Connect them through ports: an output port in the first group, an input port in the second, and an arrow between the two groups.'
		);
	}

	const canvas = await getGroupFlow(client, source.canvasId);
	const relationships = from.kind === 'PROCESSOR' ? chooseRelationships(canvas, from, options.relationships) : [];
	const existing = canvas.connections.find(c => c.source.id === source.end?.id && c.destination.id === destination.end?.id);

	return {
		source, destination, relationships,
		warnings: existing ? [`There already is a connection between them (${shownName(existing.name || 'unnamed')}).`] : [],
	};
}

/** Only processors have relationships to choose from. */
export async function relationshipsOf(client: NiFiClient, from: Found, wanted: readonly string[] | undefined): Promise<readonly string[]> {
	if (from.kind !== 'PROCESSOR' || !from.groupId) return [];

	return chooseRelationships(await getGroupFlow(client, from.groupId), from, wanted);
}

/** Where an arrow starts or ends for a component that exists, such as the right port of a group. */
export async function findEnd(client: NiFiClient, component: Found, side: Side, portName: string | undefined, createMissing: boolean): Promise<End> {
	const { kind, id, name, groupId } = component;

	if (kind === 'CONTROLLER_SERVICE') throw new ChangeError(`${quoteName(name)} is a controller service. Those cannot be connected.`);

	if (kind === 'PROCESS_GROUP') return portOfGroup(client, component, side, portName, createMissing);

	if (!groupId) throw new ChangeError(`Could not tell which group ${quoteName(name)} is in.`);

	const end: LocalEnd = { id, groupId, type: kind };
	const crossesBorder = (kind === 'OUTPUT_PORT' && side === 'source') || (kind === 'INPUT_PORT' && side === 'destination');

	if (!crossesBorder) return { label: shortName(component), end, newPort: null, canvasId: groupId };

	// Seen from outside, a port is part of its group's box on the parent canvas.
	const group = await getGroupFlow(client, groupId);

	return { label: `${shortName(component)} of group ${quoteName(group.name)}`, end, newPort: null, canvasId: parentOf(group) };
}

async function portOfGroup(client: NiFiClient, group: Found, side: Side, portName: string | undefined, createMissing: boolean): Promise<End> {
	const kind = side === 'source' ? 'OUTPUT_PORT' : 'INPUT_PORT';
	const word = side === 'source' ? 'output' : 'input';
	const option = side === 'source' ? 'from_port' : 'to_port';
	const flow = await getGroupFlow(client, group.id);
	const ports = flow.ports.filter(port => port.kind === kind);
	const canvasId = parentOf(flow);

	const matching = portName ? ports.filter(candidate => candidate.name.toLowerCase() === portName.toLowerCase()) : ports;

	if (portName && matching.length > 1) {
		throw new ChangeError(`Group ${quoteName(group.name)} has several ${word} ports${portName ? ` called ${quoteName(portName)}` : ''}. Set ${option} to exactly one port.`);
	}

	const port = matching.length === 1 ? matching[0] : undefined;

	if (port) {
		return { label: `group ${quoteName(group.name)}${group.showId ? ` (id ${group.id})` : ''} (${word} port ${quoteName(port.name)})`, end: { id: port.id, groupId: group.id, type: kind }, newPort: null, canvasId };
	}

	if (portName && createMissing) {
		return {
			label: `group ${quoteName(group.name)}${group.showId ? ` (id ${group.id})` : ''} (new ${word} port ${quoteName(portName)})`, end: null, canvasId,
			newPort: { groupId: group.id, kind, name: portName, groupName: group.name },
		};
	}

	const names = ports.map(candidate => quoteName(candidate.name)).join(', ');

	throw new ChangeError(ports.length === 0
		? `Group ${quoteName(group.name)} has no ${word} port. Set ${option} to a name and create_missing_ports to true to add one.`
		: (portName
			? `Group ${quoteName(group.name)} has no ${word} port called ${quoteName(portName)}. It has: ${names}.`
			: `Group ${quoteName(group.name)} has several ${word} ports. Set ${option} to one of: ${names}.`));
}

function shortName(component: Found): string {
	if (component.kind === 'FUNNEL') return `funnel (id ${component.id})`;

	return `${quoteName(component.name)}${component.showId ? ` (id ${component.id})` : ''}`;
}

function parentOf(flow: GroupFlow): string {
	const parent = flow.path.at(-2);

	if (!parent) throw new ChangeError('The top level of NiFi has no outside to connect to.');

	return parent.id;
}

function chooseRelationships(canvas: GroupFlow, source: Found, wanted: readonly string[] | undefined): string[] {
	const processor = canvas.processors.find(candidate => candidate.id === source.id);
	const available = processor?.relationships ?? [];
	const list = available.map(r => `${quoteName(r.name)}${r.autoTerminated ? ' (auto-terminated)' : ''}`).join(', ');

	if (available.length === 0) throw new ChangeError(`${quoteName(source.name)} has no relationships to connect.`);

	if (wanted?.length) {
		return wanted.map(name => {
			const match = available.find(r => r.name.toLowerCase() === name.trim().toLowerCase());

			if (!match) throw new ChangeError(`${quoteName(source.name)} has no relationship ${quoteName(name)}. It has: ${list}.`);

			return match.name;
		});
	}

	const only = available.length === 1 ? available[0] : available.find(r => r.name === 'success');

	if (!only) throw new ChangeError(`Say which relationships of ${quoteName(source.name)} to connect. It has: ${list}.`);

	return [only.name];
}

const PORT_READY_ATTEMPTS = 5;
const PORT_READY_WAIT_MS = 200;

export interface CreatedPortInfo { readonly id: string; readonly name: string; readonly groupName: string; readonly kind: Port['kind'] }

export async function ensurePort(client: NiFiClient, { end, newPort }: End, created?: CreatedPortInfo[], requireNew = false): Promise<ConnectionEnd> {
	if (end) return end;

	if (!newPort) throw new ChangeError('The connection has no end.');

	const flow = await getGroupFlow(client, newPort.groupId);
	const existing = flow.ports.find(port => port.kind === newPort.kind && port.name.toLowerCase() === newPort.name.toLowerCase());

	if (existing && requireNew) throw new ChangeError(`Port ${quoteName(newPort.name)} appeared after the check. Review the connection again.`);

	if (existing) return { id: existing.id, groupId: newPort.groupId, type: newPort.kind };

	const { id } = await createPort(client, newPort.kind, newPort.groupId, newPort.name, freePosition(flow, 'port'));

	created?.push({ id, name: newPort.name, groupName: newPort.groupName, kind: newPort.kind });

	// On a cluster the port can take a moment to reach every node.
	for (let attempt = 0; attempt < PORT_READY_ATTEMPTS; attempt++) {
		if ((await getGroupFlow(client, newPort.groupId)).ports.some(port => port.id === id)) break;

		await sleep(PORT_READY_WAIT_MS);
	}

	return { id, groupId: newPort.groupId, type: newPort.kind };
}

/** An arrow between two groups looks finished, but does nothing until both ports are connected inside as well. */
export async function looseEnds(client: NiFiClient, canvasId: string, source: ConnectionEnd, destination: ConnectionEnd): Promise<string[]> {
	const inside = async (end: ConnectionEnd, kind: Port['kind'], note: (group: string, port: string) => string): Promise<string[]> => {
		if (end.type !== kind || end.groupId === canvasId) return [];

		// The arrow is there by now, so failing to look any further must not make it a failure.
		const flow = await getGroupFlow(client, end.groupId).catch(() => null);
		const port = flow?.ports.find(candidate => candidate.id === end.id);
		const isConnected = flow?.connections.some(c => (kind === 'OUTPUT_PORT' ? c.destination.id : c.source.id) === end.id);

		return flow && port && !isConnected ? [note(quoteName(flow.name), quoteName(port.name))] : [];
	};

	return (await Promise.all([
		inside(source, 'OUTPUT_PORT', (group, port) => `Nothing inside group ${group} leads to its port ${port} yet, so nothing comes out of it.`),
		inside(destination, 'INPUT_PORT', (group, port) => `Inside group ${group} the port ${port} leads nowhere yet, so FlowFiles will wait in front of it.`),
	])).flat();
}
