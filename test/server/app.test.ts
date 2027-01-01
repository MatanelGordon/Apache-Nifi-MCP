import { afterEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startApp } from '../support/app.js';
import { startFakeVllm } from '../support/fake-vllm.js';

const resources = useResources();
const VLLM_URL = 'http://127.0.0.1:9/v1';
const JSON_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
const AUTH_TOKEN = 'a-configured-test-token';

afterEach(() => {
	vi.restoreAllMocks();
});

async function request(url: string, init?: RequestInit) {
	const response = await fetch(url, init);
	const text = await response.text();
	return { status: response.status, headers: response.headers, body: JSON.parse(text) as unknown };
}

describe('the server', () => {
	it('answers a health check, without telling what it is built with', async () => {
		const { url } = await startApp(resources, { VLLM_URL });
		const health = await request(`${url}/health`);
		expect(health).toMatchObject({ status: 200, body: { status: 'ok' } });
		expect(health.headers.get('x-powered-by')).toBeNull();
	});

	it.each(['/', '/connect', '/api/session', '/mcp/x'])('has nothing at %s, and says where AI clients go', async address => {
		const { url } = await startApp(resources, { VLLM_URL });
		expect(await request(`${url}${address}`)).toMatchObject({ status: 404, body: { error: 'Not found. AI clients connect to /mcp.' } });
	});

	it('answers a request that is not JSON in the words of the protocol', async () => {
		const { url } = await startApp(resources, { VLLM_URL });
		expect(await request(`${url}/mcp`, { method: 'POST', headers: JSON_HEADERS, body: '{"jsonrpc":' })).toMatchObject({
			status: 400, body: { jsonrpc: '2.0', error: { code: -32700 }, id: null },
		});
	});

	it('refuses a request that is too large', async () => {
		const { url } = await startApp(resources, { VLLM_URL });
		const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { padding: 'x'.repeat(1_100_000) } });
		expect(await request(`${url}/mcp`, { method: 'POST', headers: JSON_HEADERS, body })).toMatchObject({
			status: 413, body: { jsonrpc: '2.0', error: { code: -32600, message: 'request entity too large' }, id: null },
		});
	});

	it('warns at start when the decision layer is on and the model cannot decide', async () => {
		const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const clear = await startFakeVllm(resources, { turns: [{ text: 'Y' }] });
		const unclear = await startFakeVllm(resources, { otherwise: { text: '' } });
		await startApp(resources, { VLLM_URL: clear.url, MCP_DECISION_LAYER: 'on' });
		await expect.poll(() => clear.requests.length).toBe(1);
		await startApp(resources, { VLLM_URL: unclear.url, MCP_DECISION_LAYER: 'on' });
		await expect.poll(() => warned.mock.calls.filter(([line]) => String(line).startsWith('Warning'))).toEqual([[expect.stringMatching(/^Warning: MCP_DECISION_LAYER is on, but .* gave no usable Y or N/)]]);
	});

	it.each(['0.0.0.0', '::', '192.168.1.20', 'nifi-mcp.example.com'])('warns once at start when it listens on %s without a token', async host => {
		const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		await startApp(resources, { VLLM_URL, HOST: host, PORT: '3456' });
		expect(warned.mock.calls).toEqual([[
			`Warning: NiFi MCP listens on ${host} without MCP_AUTH_TOKEN. If other computers can reach port 3456, anyone there can use this server, and every NiFi it can reach. `
			+ 'Then set MCP_AUTH_TOKEN. In Docker, a port published only on 127.0.0.1, as docker-compose.yml does, stays on this computer.',
		]]);
	});

	it.each([
		['this computer only', { HOST: '127.0.0.1' }],
		['localhost', { HOST: 'localhost' }],
		['the IPv6 loopback', { HOST: '::1' }],
		['another loopback address', { HOST: '127.0.0.2' }],
		['a token', { HOST: '0.0.0.0', MCP_AUTH_TOKEN: AUTH_TOKEN }],
	])('does not warn with %s', async (_, env) => {
		const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		await startApp(resources, { VLLM_URL, ...env });
		expect(warned).not.toHaveBeenCalled();
	});

	it('believes the proxy in front of it only when told to', async () => {
		const { url } = await startApp(resources, { VLLM_URL, TRUST_PROXY: 'true' });
		expect((await request(`${url}/health`, { headers: { 'x-forwarded-for': '10.0.0.1' } })).status).toBe(200);
	});
});
