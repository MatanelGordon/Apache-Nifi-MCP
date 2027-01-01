/**
 * The fake NiFi of nifi-analyzer, with a front server that answers endpoints it does not know.
 *
 * Each feature brings its own routes in `test/support/fake-<feature>.ts`, as a function of the fake
 * NiFi, so that it can read and change `nifi.flow`. Every other request passes through unchanged.
 * The front sees every request, so `requests`, `changes`, `count`, `fail` and `recover` of the
 * returned NiFi cover the extra routes too.
 */
import { createServer, request as forward, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { HttpReply, type FakeRequest, type Fault } from '../../nifi-analyzer/test/support/fake-http.js';
import { startFakeNiFi, type FakeNiFi, type FakeNiFiOptions } from '../../nifi-analyzer/test/support/fake-nifi.js';

export { at, HttpReply, json, textAt, type FakeRequest, type Fault } from '../../nifi-analyzer/test/support/fake-http.js';
export type { FakeNiFi, FakeNiFiOptions } from '../../nifi-analyzer/test/support/fake-nifi.js';

/** An endpoint of NiFi that the fake does not know. `reply` may throw an `HttpReply` to end early, as NiFi does with an error. */
export interface ExtraRoute {
	readonly method: string;
	/** Matched against the path without `/nifi-api` and without the query. Groups are passed to `reply`, decoded. */
	readonly path: RegExp;
	reply(request: FakeRequest, ...groups: string[]): HttpReply | Promise<HttpReply>;
}

export type RouteSet = (nifi: FakeNiFi) => readonly ExtraRoute[];

export interface FakeNiFiPlusOptions extends FakeNiFiOptions {
	readonly routes?: readonly RouteSet[];
}

export async function startFakeNiFiPlus(resources: Resources, options: FakeNiFiPlusOptions = {}): Promise<FakeNiFi> {
	const { routes: routeSets = [], ...fakeOptions } = options;
	const back = await startFakeNiFi(fakeOptions);

	resources.defer(back.stop);
	const backUrl = new URL(back.url);

	let requests: readonly FakeRequest[] = [];
	let faults: readonly (Fault & { readonly left: number })[] = [];

	function takeFault(request: FakeRequest): Fault | undefined {
		const index = faults.findIndex(f => f.left > 0 && (f.method ?? request.method) === request.method && f.path.test(request.path));

		faults = faults.map((fault, i) => i === index ? { ...fault, left: fault.left - 1 } : fault);

		return faults[index];
	}

	/** Passes a request on and its answer back, both as they are. */
	function passOn(incoming: IncomingMessage, outgoing: ServerResponse, body: Buffer): Promise<void> {
		return new Promise(resolve => {
			const headers = { ...incoming.headers, host: backUrl.host };
			const onward = forward({ host: backUrl.hostname, port: backUrl.port, method: incoming.method, path: incoming.url, headers }, answer => {
				outgoing.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
				answer.pipe(outgoing);
				answer.on('end', resolve);
			});

			onward.on('error', () => {
				incoming.socket.destroy();
				resolve();
			});
			onward.end(body);
		});
	}

	/** The extra routes need the same login as the rest. The fake NiFi knows the tokens, so it is asked. */
	async function isSignedIn(incoming: IncomingMessage): Promise<boolean> {
		if (!options.login) return true;

		const { authorization } = incoming.headers;
		const reply = await fetch(`${back.url}/nifi-api/flow/about`, { headers: authorization ? { authorization } : {} });

		await reply.arrayBuffer();

		return reply.ok;
	}

	async function respond(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
		const body = await readBody(incoming);
		const request = toFakeRequest(incoming, body);

		requests = [...requests, request];
		const fault = takeFault(request);

		if (fault?.delayMs) await wait(fault.delayMs, undefined, { ref: false });

		if (fault?.reset) return void incoming.socket.destroy();

		if (fault?.status !== undefined || fault?.body !== undefined) {
			return send(outgoing, new HttpReply(fault.status ?? 200, fault.body ?? '', { 'Content-Type': fault.contentType ?? 'text/plain', ...fault.headers }));
		}

		const [match] = extraRoutes.flatMap(route => {
			const found = route.method === request.method ? route.path.exec(request.path) : null;

			return found ? [{ route, groups: found.slice(1).map(group => decodeURIComponent(group ?? '')) }] : [];
		});

		if (!match) return passOn(incoming, outgoing, body);

		if (!await isSignedIn(incoming)) return send(outgoing, new HttpReply(401, 'Unauthorized'));

		send(outgoing, await replyOf(() => match.route.reply(request, ...match.groups)));
	}

	const server = createServer((incoming, outgoing) => {
		respond(incoming, outgoing).catch((error: unknown) => {
			if (!outgoing.headersSent) outgoing.writeHead(500, { 'Content-Type': 'text/plain' });

			outgoing.end(`The fake front server failed: ${String(error)}`);
		});
	});

	await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
	const stopFront = (): Promise<void> => new Promise(resolve => {
		server.closeAllConnections();
		server.close(() => resolve());
	});

	resources.defer(stopFront);

	const front = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const nifi: FakeNiFi = Object.create(Object.getPrototypeOf(back) as object, {
		...Object.getOwnPropertyDescriptors(back),
		url: { value: front, enumerable: true },
		requests: { get: () => requests, enumerable: true },
		changes: {
			get: () => requests.filter(r => r.method !== 'GET' && !/^\/(access|provenance)/.test(r.path)).map(r => `${r.method} ${r.path}`),
			enumerable: true,
		},
		count: { value: (method: string, path: RegExp): number => requests.filter(r => r.method === method && path.test(r.path)).length, enumerable: true },
		fail: { value: (...more: readonly Fault[]): void => { faults = [...faults, ...more.map(fault => ({ ...fault, left: fault.times ?? Infinity }))]; }, enumerable: true },
		recover: { value: (): void => { faults = []; }, enumerable: true },
		stop: { value: async (): Promise<void> => { await stopFront(); await back.stop(); }, enumerable: true },
	}) as FakeNiFi;
	const extraRoutes = routeSets.flatMap(routes => routes(nifi));

	return nifi;
}

function readBody(incoming: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];

		incoming.on('data', (chunk: Buffer) => { chunks.push(chunk); });
		incoming.on('end', () => resolve(Buffer.concat(chunks)));
		incoming.on('error', reject);
	});
}

/** The same shape as the fake NiFi gives its routes. */
function toFakeRequest(incoming: IncomingMessage, body: Buffer): FakeRequest {
	const text = body.toString('utf8');
	const url = new URL(incoming.url ?? '/', 'http://fake');
	const isJson = incoming.headers['content-type']?.includes('json') ?? false;

	return {
		method: incoming.method ?? 'GET',
		path: url.pathname.replace(/^.*\/nifi-api/, ''),
		query: Object.fromEntries(url.searchParams),
		headers: incoming.headers,
		body: isJson && text ? JSON.parse(text) as unknown : text,
	};
}

async function replyOf(work: () => HttpReply | Promise<HttpReply>): Promise<HttpReply> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof HttpReply) return error;

		throw error;
	}
}

function send(outgoing: ServerResponse, { status, body, headers }: HttpReply): void {
	if (outgoing.destroyed) return;

	const isText = typeof body === 'string';

	outgoing.writeHead(status, { 'Content-Type': isText ? 'text/plain' : 'application/json', ...headers });
	outgoing.end(isText ? body : JSON.stringify(body));
}
