import { afterEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startApp } from '../support/app.js';
import { startFakeBuildingNiFi } from '../support/fake-building.js';
import { startFakeVllm, type Turn } from '../support/fake-vllm.js';
import { connectTo } from '../support/mcp.js';

const resources = useResources();
const AUTH_TOKEN = 'a-configured-test-token';
const INITIALIZE = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } };
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
const OVERVIEW: Turn = { calls: [{ name: 'overview' }] };

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function setUp(env: Readonly<Record<string, string>> = {}, turns: readonly Turn[] = []) {
	const nifi = await resources.nifi();

	addSampleFlow(nifi);
	const vllm = await startFakeVllm(resources, { turns });
	const app = await startApp(resources, { VLLM_URL: vllm.url, ...env });
	/** A plain request, for what the SDK would not send. */
	const raw = async (body: unknown, headers: Readonly<Record<string, string>> = {}, method = 'POST') => {
		const response = await fetch(`${app.url}/mcp`, {
			method,
			headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...(env.MCP_AUTH_TOKEN && { authorization: `Bearer ${env.MCP_AUTH_TOKEN}` }), ...headers },
			...(method === 'POST' && { body: JSON.stringify(body) }),
		});

		return { status: response.status, headers: response.headers, text: await response.text() };
	};
	const openSession = async (): Promise<string> => (await raw(INITIALIZE)).headers.get('mcp-session-id') ?? '';
	const ask = { nifi: nifi.url, request: 'What is in the flow?' };

	return { nifi, vllm, app, raw, openSession, ask, connect: () => connectTo(resources, app.url, env.MCP_AUTH_TOKEN ? { token: env.MCP_AUTH_TOKEN } : {}) };
}

/** The model answers the first call only once `release` is called. */
async function setUpWaitingCall() {
	let open = (): void => undefined;
	const gate = new Promise<void>(resolve => { open = resolve; });
	const waiting: Turn = async () => {
		await gate;

		return { text: 'Done at last.' };
	};

	return { ...await setUp({}, [waiting]), release: () => open() };
}

describe('the MCP endpoint', () => {
	it('introduces itself and answers with the official client', async () => {
		const { connect, ask } = await setUp({}, [OVERVIEW, { text: 'A flow with three groups.' }]);
		const ai = await connect();

		expect(ai.client.getServerVersion()).toMatchObject({ name: 'nifi-mcp', version: expect.stringMatching(/^\d/) });
		expect((await ai.client.listTools()).tools.map(tool => tool.name)).toEqual(['nifi', 'nifi_layout_preview', 'nifi_layout_apply']);
		expect(await ai.ask(ask)).toEqual({ isError: false, text: 'A flow with three groups.\n\nNothing was changed in NiFi.' });
	});

	it('sends progress while the model works', async () => {
		const { connect, ask } = await setUp({}, [OVERVIEW, { text: 'Done.' }]);
		const ai = await connect();
		let messages: readonly string[] = [];

		await ai.ask(ask, { onprogress: progress => { messages = [...messages, progress.message ?? '']; } });
		expect(messages).toEqual(['Step 1: overview']);
	});

	it('stops the work when the client cancels the call', async () => {
		const { vllm, connect, ask } = await setUp({}, [() => new Promise(resolve => { setTimeout(() => resolve(OVERVIEW), 300); })]);
		const ai = await connect();
		const stop = new AbortController();
		const answer = ai.ask(ask, { signal: stop.signal });

		await vi.waitFor(() => expect(vllm.requests).toHaveLength(1));
		stop.abort();
		await expect(answer).rejects.toThrow();
		await new Promise(resolve => { setTimeout(resolve, 600); });
		expect(vllm.requests).toHaveLength(1);
	});

	it('wants the token of MCP_AUTH_TOKEN on every request, not only on the first', async () => {
		const { raw, openSession, connect } = await setUp({ MCP_AUTH_TOKEN: AUTH_TOKEN });
		const session = await openSession();

		for (const authorization of ['', 'Bearer', 'Bearer wrong', `Bearer ${AUTH_TOKEN}x`, 'Basic YTpi']) {
			for (const headers of [{ authorization }, { authorization, 'mcp-session-id': session }]) {
				const reply = await raw(headers['mcp-session-id'] ? LIST : INITIALIZE, headers);

				expect(reply.status).toBe(401);
				expect(reply.headers.get('www-authenticate')).toBe('Bearer');
				expect(reply.text).toContain('Send the token of MCP_AUTH_TOKEN as: Authorization: Bearer <token>.');
			}
		}

		expect((await raw(LIST, { 'mcp-session-id': session })).status).toBe(200);
		expect((await (await connect()).client.listTools()).tools).toHaveLength(3);
		await expect(connectTo(resources, (await setUp({ MCP_AUTH_TOKEN: AUTH_TOKEN })).app.url)).rejects.toThrow();
	});

	it('needs no token without MCP_AUTH_TOKEN', async () => {
		const { raw } = await setUp();

		expect((await raw(INITIALIZE, { authorization: 'Bearer anything' })).status).toBe(200);
	});

	it('refuses browsers, so that a web page cannot use a server on this computer', async () => {
		const { raw, openSession } = await setUp();
		const session = await openSession();

		for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null', 'mcp-session-id': session }]) {
			expect(await raw(INITIALIZE, headers)).toMatchObject({ status: 403, text: expect.stringContaining('Browsers may not call this endpoint.') });
		}
	});

	it('wants clients to begin at the beginning, and to begin again after a restart', async () => {
		const { raw } = await setUp();

		expect(await raw(LIST)).toMatchObject({ status: 400, text: expect.stringContaining('Start with an initialize request.') });
		expect((await raw(null, {}, 'GET')).status).toBe(400);
		expect(await raw(LIST, { 'mcp-session-id': 'from-before-the-restart' })).toMatchObject({ status: 404, text: expect.stringContaining('Session not found.') });
	});

	it('ends a session when the client says goodbye', async () => {
		const { raw, openSession } = await setUp();
		const [first, second] = [await openSession(), await openSession()];

		expect((await raw(null, { 'mcp-session-id': first }, 'DELETE')).status).toBe(200);
		expect((await raw(LIST, { 'mcp-session-id': first })).status).toBe(404);
		expect((await raw(LIST, { 'mcp-session-id': second })).status).toBe(200);
	});

	it('makes room for new sessions by closing the one that was not used for longest', async () => {
		const { raw, openSession } = await setUp();
		const [inUse, forgotten] = [await openSession(), await openSession()];

		await Promise.all(Array.from({ length: 97 }, openSession));
		expect((await raw(LIST, { 'mcp-session-id': inUse })).status).toBe(200);
		await openSession();
		await openSession();
		expect((await raw(LIST, { 'mcp-session-id': forgotten })).status).toBe(404);
		expect((await raw(LIST, { 'mcp-session-id': inUse })).status).toBe(200);
	});

	it('never closes a session with a call in progress to make room', async () => {
		const { vllm, raw, openSession, connect, ask, release } = await setUpWaitingCall();
		const ai = await connect();
		const answer = ai.ask(ask);

		await vi.waitFor(() => expect(vllm.requests).toHaveLength(1));
		const idle = await openSession();

		await Promise.all(Array.from({ length: 98 }, openSession));
		await openSession();
		expect((await raw(LIST, { 'mcp-session-id': idle })).status).toBe(404);
		release();
		expect(await answer).toEqual({ isError: false, text: 'Done at last.\n\nNothing was changed in NiFi.' });
		expect((await ai.client.listTools()).tools).toHaveLength(3);
	});

	it('does not forget a session with a call in progress, however long the call takes', async () => {
		vi.useFakeTimers({ toFake: ['setInterval'] });
		const { vllm, connect, ask, release } = await setUpWaitingCall();
		const ai = await connect();
		const answer = ai.ask(ask);

		await vi.waitFor(() => expect(vllm.requests).toHaveLength(1));
		const start = Date.now();

		vi.spyOn(Date, 'now').mockReturnValue(start + 125 * 60_000);
		vi.advanceTimersByTime(5 * 60_000);
		release();
		expect(await answer).toEqual({ isError: false, text: 'Done at last.\n\nNothing was changed in NiFi.' });
		vi.spyOn(Date, 'now').mockReturnValue(start + 180 * 60_000);
		vi.advanceTimersByTime(5 * 60_000);
		expect((await ai.client.listTools()).tools).toHaveLength(3);
	});

	describe('with a layout tool in progress', () => {
		/** An AI client whose layout call waits for the model, and as many sessions beside it as it takes to push one out. */
		async function setUpLayoutCall(env: Readonly<Record<string, string>>, answer: string) {
			let open = (): void => undefined;
			const gate = new Promise<void>(resolve => { open = resolve; });
			const nifi = await startFakeBuildingNiFi(resources);
			const { deliverId } = addSampleFlow(nifi);

			nifi.addLabel({ text: 'Orders', groupId: deliverId, x: 500, y: 0, width: 200, height: 80 });
			const vllm = await startFakeVllm(resources, { otherwise: async () => {
				await gate;

				return { text: answer };
			} });
			const app = await startApp(resources, { VLLM_URL: vllm.url, VLLM_MODEL: 'test-model', ...env });
			const { client } = await connectTo(resources, app.url);
			const call = async (name: string, input: object) => {
				const { content, isError = false } = await client.callTool({ name, arguments: { nifi: nifi.url, ...input } });

				return { text: (content as readonly { readonly text: string }[])[0]!.text, isError };
			};

			return {
				vllm, call, release: () => open(),
				crowd: () => Promise.all(Array.from({ length: 101 }, async () => {
					const reply = await fetch(`${app.url}/mcp`, { method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, body: JSON.stringify(INITIALIZE) });

					expect(reply.status).toBe(200);
					await reply.text();
				})),
			};
		}

		it('never closes the session of a preview to make room', async () => {
			const { vllm, call, release, crowd } = await setUpLayoutCall({}, '{"kind":"uncertain","relatedNodeIds":[]}');
			const answer = call('nifi_layout_preview', { group: 'Deliver' }).catch((error: unknown) => error);

			await vi.waitFor(() => expect(vllm.requests).toHaveLength(1));
			await crowd();
			release();
			expect(await answer).toMatchObject({ isError: false, text: expect.stringContaining('preview_id: ') });
		});

		it('never closes the session of an apply to make room, which would leave it half done', async () => {
			// The decision layer asks before each move, so the apply waits for the model as well.
			const { vllm, call, release, crowd } = await setUpLayoutCall({ MCP_DECISION_LAYER: 'on' }, 'Y');
			const { text } = await call('nifi_layout_preview', { group: 'Deliver', classify_notes: false });
			const asked = vllm.requests.length;
			const answer = call('nifi_layout_apply', { preview_id: /^preview_id: (\S+)$/m.exec(text)?.[1], option: 'B' }).catch((error: unknown) => error);

			await vi.waitFor(() => expect(vllm.requests.length).toBeGreaterThan(asked));
			await crowd();
			release();
			expect(await answer).toMatchObject({ isError: false, text: expect.stringContaining('Applied option B') });
		});
	});

	it('forgets a session after an hour without use', async () => {
		vi.useFakeTimers({ toFake: ['setInterval'] });
		const { raw, openSession } = await setUp();
		const session = await openSession();
		const start = Date.now();

		vi.spyOn(Date, 'now').mockReturnValue(start + 59 * 60_000);
		vi.advanceTimersByTime(5 * 60_000);
		expect((await raw(LIST, { 'mcp-session-id': session })).status).toBe(200);
		vi.spyOn(Date, 'now').mockReturnValue(start + 125 * 60_000);
		vi.advanceTimersByTime(5 * 60_000);
		expect((await raw(LIST, { 'mcp-session-id': session })).status).toBe(404);
	});
});
