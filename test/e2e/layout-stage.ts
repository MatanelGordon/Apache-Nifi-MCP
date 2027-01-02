/**
 * What the live layout tests work with: a process group of their own, built through the `nifi` tool
 * over HTTP (the model is scripted, everything behind it is real), a second server whose model is
 * the live one for the layout tools, and raw REST calls that check in NiFi what the tools say.
 *
 * REST also does what no tool can: labels, back pressure, emptying queues, and deleting.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { request as forward, type RequestOptions } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { eventually } from '../../nifi-analyzer/test/e2e/own-group.js';
import { connect, type Target } from '../../nifi-analyzer/test/e2e/seed.js';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startApp } from '../support/app.js';
import { startFakeVllm, toolResults, type ScriptedCall, type Turn } from '../support/fake-vllm.js';
import { connectTo, type Ai, type Answer } from '../support/mcp.js';
import { disableService, isGone, type Http } from './rest.js';

/** LM Studio on this computer, unless told otherwise. */
const MODEL_URL = process.env.LAYOUT_E2E_MODEL_URL ?? 'http://127.0.0.1:5000/v1';
export const MODEL = process.env.LAYOUT_E2E_MODEL ?? 'qwen/qwen3.5-9b';
/** Set it to keep what NiFi answered and the preview pages. They never hold a login. */
const EVIDENCE_DIR = process.env.LAYOUT_E2E_EVIDENCE_DIR;
/** Few enough that no queue grows, and far more than these flows make in a minute. */
const QUEUE_LIMIT = 200;

export interface Box { readonly id: string; readonly name: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export interface Arrow { readonly id: string; readonly from: string; readonly to: string; readonly relationships: readonly string[]; readonly bends: readonly { readonly x: number; readonly y: number }[] }

/** One level of the canvas, as NiFi has it. */
export interface Canvas { readonly nodes: readonly Box[]; readonly arrows: readonly Arrow[]; readonly labels: readonly Box[] }

export interface Counts { readonly in: number; readonly out: number }

export interface LayoutStage {
	readonly target: Target;
	readonly version: string;
	readonly http: Http;
	readonly groupId: string;
	readonly groupName: string;
	/** One request to the `nifi` tool. The scripted model makes these calls, one per turn, and each has to succeed. */
	build(calls: readonly ScriptedCall[]): Promise<readonly string[]>;
	preview(group: string, classifyNotes: boolean, login?: Readonly<Record<string, string>>): Promise<Preview>;
	apply(previewId: string, option: string, login?: Readonly<Record<string, string>>): Promise<Answer>;
	record(name: string, content: unknown): void;
}

export interface Preview { readonly answer: Answer; readonly id: string; readonly html: string }

const SIZES = { processors: [352, 128], processGroups: [384, 176], inputPorts: [240, 48], outputPorts: [240, 48], funnels: [48, 48], remoteProcessGroups: [384, 176] } as const;

/** Opens the group and both servers. What it makes is removed after the tests, also when one fails. */
export async function openLayoutStage(resources: Resources, target: Target): Promise<LayoutStage> {
	const http = await connect(target);
	const version = (await http.get('/flow/about')).data.about.version as string;
	const groupName = `layout e2e ${target.name} ${Date.now()} ${randomUUID().slice(0, 8)}`;
	const login = { nifi: `${target.url}/nifi`, user: target.username ?? '', password: target.password ?? '' };
	let script: readonly Turn[] = [];
	const scripted = await startFakeVllm(resources, {
		otherwise: () => {
			const [turn = { text: 'Ready.' }, ...rest] = script;

			script = rest;

			return turn;
		},
	});
	const builder = await connectTo(resources, (await startApp(resources, { VLLM_URL: scripted.url, AGENT_CONTEXT_TOKENS: '100000' })).url);
	const layoutApp = await startApp(resources, { VLLM_URL: MODEL_URL, VLLM_MODEL: MODEL });
	const layouts = await connectTo(resources, layoutApp.url);

	const build = async (calls: readonly ScriptedCall[]): Promise<readonly string[]> => {
		script = [...calls.map(call => ({ calls: [call] })), { text: 'Ready.' }];
		const answer = await builder.ask({ ...login, request: `Build the test flow in ${groupName}.`, allow_changes: true });
		const results = toolResults(scripted.requests.at(-1));
		const failed = results.filter(result => !result.startsWith('Done:') || result.includes('not everything was set'));

		if (answer.isError || results.length !== calls.length || failed.length > 0) {
			throw new Error(`The nifi tool did not build everything: ${failed.join('\n') || answer.text}`);
		}

		return results;
	};

	const [created = ''] = await build([{ name: 'create_group', arguments: { name: groupName } }]);
	const root = (await http.get('/flow/process-groups/root')).data.processGroupFlow;
	const groupId = (root.flow.processGroups as readonly { id: string; component: { name: string } }[]).find(group => group.component.name === groupName)?.id;

	if (!groupId) throw new Error(`The group was not created: ${created}`);

	resources.defer(() => removeGroup(http, groupId));

	return {
		target, version, http, groupId, groupName, build,
		async preview(group, classifyNotes, other = {}) {
			const answer = await callLayout(layouts, 'nifi_layout_preview', { ...login, ...other, group, classify_notes: classifyNotes });
			const id = /^preview_id: ([0-9a-f-]{36})$/m.exec(answer.text)?.[1];

			if (answer.isError || !id) throw new Error(`No preview: ${answer.text}`);

			const page = await fetch(`${layoutApp.url}/preview/${id}`);

			if (!page.ok) throw new Error(`The preview page answered HTTP ${page.status}.`);

			return { answer, id, html: await page.text() };
		},
		apply: (previewId, option, other = {}) => callLayout(layouts, 'nifi_layout_apply', { ...login, ...other, preview_id: previewId, option }),
		record(name, content) {
			if (!EVIDENCE_DIR) return;

			mkdirSync(EVIDENCE_DIR, { recursive: true });
			writeFileSync(join(EVIDENCE_DIR, `nifi-${version}-${name}`), typeof content === 'string' ? content : `${JSON.stringify(content, null, '\t')}\n`);
		},
	};
}

export interface BreakingProxy {
	/** For `nifi` in place of the address of NiFi itself. */
	readonly url: string;
	/** NiFi makes the next change of this component, and then 503 is the answer. */
	breakAnswer(id: string): void;
	/** Changes of this component never reach NiFi. */
	refuse(id: string): void;
	/** How often an answer was broken after NiFi had accepted the change. */
	broken(): number;
	/** The next changes of this component are answered with 504 and kept here, until `deliverLate`. */
	holdBack(id: string, times?: number): void;
	/** Sends NiFi what was held back, as it was and in that order. Returns the status NiFi answered each with. */
	deliverLate(): Promise<readonly number[]>;
}

/** A proxy in front of NiFi that loses NiFi after it passed a change on, as real ones do. Only on this computer. */
export async function startBreakingProxy(resources: Resources, { url }: Target): Promise<BreakingProxy> {
	const nifi = new URL(url);
	const toBreak = new Set<string>();
	const refused = new Set<string>();
	const holding = new Map<string, number>();
	let late: readonly { readonly request: IncomingMessage; readonly body: Buffer }[] = [];
	let broken = 0;
	// A local test container with a certificate of its own.
	const onwardOptions = ({ method, url: path, headers }: IncomingMessage): RequestOptions => ({ hostname: nifi.hostname, port: nifi.port, method, path, headers: { ...headers, host: nifi.host }, rejectUnauthorized: false });
	const server = createServer((incoming, outgoing) => {
		const id = incoming.method === 'PUT' ? incoming.url?.split('/').at(-1) ?? '' : '';

		if (refused.has(id)) return void outgoing.writeHead(403, { 'Content-Type': 'text/plain' }).end('The proxy refuses this.');

		const left = holding.get(id) ?? 0;

		if (left > 0) {
			holding.set(id, left - 1);

			const keep = async (): Promise<void> => {
				late = [...late, { request: incoming, body: await buffer(incoming) }];
				outgoing.writeHead(504, { 'Content-Type': 'text/plain' }).end('NiFi did not answer the proxy in time.');
			};

			return void keep().catch(() => outgoing.destroy());
		}

		const onward = forward(onwardOptions(incoming), answer => {
			if (answer.statusCode === 200 && toBreak.delete(id)) {
				broken += 1;
				answer.resume();
				outgoing.writeHead(503, { 'Content-Type': 'text/plain' }).end('The proxy lost NiFi.');
			} else {
				outgoing.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
				answer.pipe(outgoing);
			}
		});

		onward.on('error', () => { outgoing.destroy(); });
		incoming.pipe(onward);
	});

	await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
	resources.defer(() => new Promise<void>(resolve => {
		server.closeAllConnections();
		server.close(() => resolve());
	}));

	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		breakAnswer: id => void toBreak.add(id),
		refuse: id => void refused.add(id),
		broken: () => broken,
		holdBack: (id, times = Infinity) => void holding.set(id, times),
		async deliverLate() {
			const arriving = late;
			let statuses: readonly number[] = [];

			late = [];
			holding.clear();

			for (const { request, body } of arriving) {
				const status = await new Promise<number>((resolve, reject) => {
					forward(onwardOptions(request), answer => { answer.resume().on('end', () => resolve(answer.statusCode ?? 0)); }).on('error', reject).end(body);
				});

				statuses = [...statuses, status];
			}

			return statuses;
		},
	};
}

async function callLayout({ client }: Ai, name: string, input: Readonly<Record<string, unknown>>): Promise<Answer> {
	const result = await client.callTool({ name, arguments: { ...input } }, undefined, { timeout: 600_000 });
	const content = result.content as readonly { readonly text?: string }[];

	return { text: content.map(part => part.text ?? '').join('\n'), isError: result.isError === true };
}

export async function canvasOf(http: Http, groupId: string): Promise<Canvas> {
	const { flow } = (await http.get(`/flow/process-groups/${groupId}`)).data.processGroupFlow;
	const nodes = Object.entries(SIZES).flatMap(([kind, [width, height]]) =>
		(flow[kind] as readonly { id: string; component: { name?: string }; position: { x: number; y: number } }[])
			.map(({ id, component, position }): Box => ({ id, name: component.name ?? '', ...position, width, height })));
	const ids = new Set(nodes.map(node => node.id));
	const endOf = (end: End): string => ids.has(end.id) ? end.id : end.groupId;

	return {
		nodes: nodes.sort(byId),
		arrows: (flow.connections as readonly ArrowEntity[]).map(({ id, component, bends }): Arrow => ({
			id, from: endOf(component.source), to: endOf(component.destination), relationships: component.selectedRelationships ?? [], bends: bends ?? [],
		})).sort(byId),
		labels: (flow.labels as readonly LabelEntity[]).map(({ id, component, position }): Box => ({
			id, name: component.label ?? '', ...position, width: component.width, height: component.height,
		})).sort(byId),
	};
}

interface End { readonly id: string; readonly groupId: string }
interface ArrowEntity { readonly id: string; readonly component: { readonly source: End; readonly destination: End; readonly selectedRelationships?: readonly string[] }; readonly bends?: Arrow['bends'] }
interface LabelEntity { readonly id: string; readonly component: { readonly label?: string; readonly width: number; readonly height: number }; readonly position: { readonly x: number; readonly y: number } }

const byId = (a: { readonly id: string }, b: { readonly id: string }): number => a.id.localeCompare(b.id);

/** The ids of everything that is somewhere else, or bends differently, than before. */
export function movedBetween(before: Canvas, after: Canvas): readonly string[] {
	const places = (canvas: Canvas): ReadonlyMap<string, string> => new Map([
		...[...canvas.nodes, ...canvas.labels].map(({ id, x, y }) => [id, JSON.stringify([x, y])] as const),
		...canvas.arrows.map(({ id, bends }) => [id, JSON.stringify(bends)] as const),
	]);
	const now = places(after);

	return [...places(before)].flatMap(([id, place]) => now.get(id) === place ? [] : [id]);
}

export const contains = (outer: Box, inner: Box): boolean =>
	inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;

/** How far apart the edges of two boxes are. 0 when they touch or overlap. */
export function gapBetween(a: Box, b: Box): number {
	const dx = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width), 0);
	const dy = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height), 0);

	return Math.hypot(dx, dy);
}

export function overlapping(boxes: readonly Box[]): readonly string[] {
	return boxes.flatMap((a, i) => boxes.slice(i + 1)
		.filter(b => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height)
		.map(b => `${a.name} / ${b.name}`));
}

/** The one component of that name. */
export function byName<T extends { readonly name: string }>(items: readonly T[], name: string): T {
	const found = items.filter(item => item.name === name);

	if (found.length !== 1) throw new Error(`Expected one “${name}”, found ${found.length}.`);

	return found[0]!;
}

/** FlowFiles that went through a processor or a connection within the last five minutes, as NiFi counts them. */
export async function countsOf(http: Http, kind: 'processors' | 'connections', id: string): Promise<Counts> {
	const { data } = await http.get(`/flow/${kind}/${id}/status`);
	const { flowFilesIn, flowFilesOut } = (data.processorStatus ?? data.connectionStatus).aggregateSnapshot;

	if (typeof flowFilesIn !== 'number' || typeof flowFilesOut !== 'number') throw new Error(`NiFi gave no counts for ${id}.`);

	return { in: flowFilesIn, out: flowFilesOut };
}

/** Every processor of the group has to be valid, or the failure says what NiFi finds wrong. */
export async function checkValid(http: Http, groupId: string): Promise<void> {
	const invalid = async (): Promise<readonly string[]> => {
		const { processors } = (await http.get(`/process-groups/${groupId}/processors`)).data as { processors: readonly { component: { name: string; validationStatus: string; validationErrors?: readonly string[] } }[] };

		return processors.flatMap(({ component: { name, validationStatus, validationErrors = [] } }) => validationStatus === 'VALID' ? [] : [`${name} is ${validationStatus}: ${validationErrors.join('; ')}`]);
	};

	await eventually('NiFi has checked every processor', async () => (await invalid()).every(line => !line.includes(' is VALIDATING'))).catch(() => {});
	const problems = await invalid();

	if (problems.length > 0) throw new Error(`Not valid:\n${problems.join('\n')}`);
}

/** There is no tool for it. Keeps a mistake in a loop from filling NiFi. */
export async function limitQueues(http: Http, groupId: string): Promise<void> {
	const { connections } = (await http.get(`/process-groups/${groupId}/connections`)).data as { connections: readonly { id: string; revision: unknown }[] };

	for (const { id, revision } of connections) await http.put(`/connections/${id}`, { revision, component: { id, backPressureObjectThreshold: QUEUE_LIMIT } });
}

/** There is no tool that makes one. Its target does not exist, and nothing is ever sent there. */
export async function addRemoteGroup(http: Http, groupId: string, position: { readonly x: number; readonly y: number }): Promise<string> {
	return (await http.post(`/process-groups/${groupId}/remote-process-groups`, { revision: { version: 0 }, component: { targetUris: 'http://127.0.0.1:9/nifi', position } })).data.id as string;
}

/** As somebody does who drags a processor in NiFi. */
export async function dragProcessor(http: Http, id: string, position: { readonly x: number; readonly y: number }): Promise<void> {
	const { revision } = (await http.get(`/processors/${id}`)).data;

	await http.put(`/processors/${id}`, { revision, component: { id, position } });
}

/** As somebody does who bends an arrow in NiFi, which has no limit for it. */
export async function bendArrow(http: Http, id: string, bends: Arrow['bends']): Promise<void> {
	const { revision } = (await http.get(`/connections/${id}`)).data;

	await http.put(`/connections/${id}`, { revision, component: { id, bends } });
}

/** There is no tool that makes labels. */
export async function addLabel(http: Http, groupId: string, label: string, box: Omit<Box, 'id' | 'name'>): Promise<string> {
	const { x, y, width, height } = box;

	return (await http.post(`/process-groups/${groupId}/labels`, { revision: { version: 0 }, component: { label, position: { x, y }, width, height } })).data.id as string;
}

/** What NiFi recorded about the FlowFiles that ended at a processor, with the attributes they had. */
export async function provenanceOf(http: Http, processorId: string, eventType: string): Promise<readonly Readonly<Record<string, string>>[]> {
	// NiFi 1 and 2 take the same form here.
	const { provenance } = (await http.post('/provenance', { provenance: { request: {
		maxResults: 100, summarize: false, incrementalResults: false, searchTerms: { ProcessorID: { value: processorId, inverse: false }, EventType: { value: eventType, inverse: false } },
	} } })).data;

	try {
		const done = await eventually('the provenance query has ended', async () => {
			const now = (await http.get(`/provenance/${provenance.id}`)).data.provenance;

			return now.finished ? now : null;
		});

		return await Promise.all((done.results.provenanceEvents as readonly { eventId: number }[]).slice(0, 20).map(async ({ eventId }) => {
			const { attributes } = (await http.get(`/provenance-events/${eventId}`)).data.provenanceEvent as { attributes: readonly { name: string; value: string }[] };

			return Object.fromEntries(attributes.map(({ name, value }) => [name, value]));
		}));
	} finally {
		await http.delete(`/provenance/${provenance.id}`);
	}
}

async function emptyQueues(http: Http, id: string): Promise<void> {
	const requests = `/process-groups/${id}/empty-all-connections-requests`;
	const { dropRequest } = (await http.post(requests)).data;

	await eventually('the queues are empty', async () => (await http.get(`${requests}/${dropRequest.id}`)).data.dropRequest.finished as boolean);
	await http.delete(`${requests}/${dropRequest.id}`);
}

/** Stops, empties and deletes the group of this test and nothing else, then checks that it is gone. */
async function removeGroup(http: Http, id: string): Promise<void> {
	await http.put(`/flow/process-groups/${id}`, { id, state: 'STOPPED' });
	await eventually('the last tasks have ended', async () => (await http.get(`/process-groups/${id}`)).data.status.aggregateSnapshot.activeThreadCount === 0);

	// NiFi 1.28 answers 500 when it has to empty a group without connections.
	if ((await http.get(`/process-groups/${id}`)).data.status.aggregateSnapshot.flowFilesQueued > 0) await emptyQueues(http, id);

	const { controllerServices } = (await http.get(`/flow/process-groups/${id}/controller-services?includeAncestorGroups=false&includeDescendantGroups=true`)).data as { controllerServices: readonly { id: string }[] };

	for (const service of controllerServices) await disableService(http, service.id);

	const { revision } = (await http.get(`/process-groups/${id}`)).data;

	await http.delete(`/process-groups/${id}?version=${revision.version}`);

	if (!await isGone(() => http.get(`/process-groups/${id}`))) throw new Error(`The test group ${id} is still there.`);
}
