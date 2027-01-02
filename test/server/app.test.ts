import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startApp } from '../support/app.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeBuildingNiFi } from '../support/fake-building.js';
import { startFakeVllm } from '../support/fake-vllm.js';
import { connectTo } from '../support/mcp.js';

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
			status: 400, body: { jsonrpc: '2.0', error: { code: -32_700 }, id: null },
		});
	});

	it('serves the preview page that a layout preview names', async () => {
		const nifi = await startFakeBuildingNiFi(resources);

		addSampleFlow(nifi);
		const { url } = await startApp(resources, { VLLM_URL });
		const { client } = await connectTo(resources, url);
		const result = await client.callTool({ name: 'nifi_layout_preview', arguments: { nifi: nifi.url, group: 'Deliver', classify_notes: false } });
		const { text } = (result.content as readonly { readonly text: string }[])[0]!;
		// The test listens on a free port instead of the configured one.
		const address = new URL(/^Preview page: (\S+) \(valid 15 min\)$/m.exec(text)![1]!);
		const page = await fetch(`${url}${address.pathname}`);

		expect(page.status).toBe(200);
		expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
		expect(await page.text()).toContain('Layout Preview: Deliver');
		expect((await fetch(`${url}/preview/unknown`)).status).toBe(404);
	});

	it('takes the address of the preview page from its settings alone, never asks it, and redirects nowhere', async () => {
		const nifi = await startFakeBuildingNiFi(resources);
		// Stands for the public address. Nothing may arrive there.
		let arrived = 0;
		const elsewhere = createServer((_req, res) => {
			arrived += 1;
			res.end();
		}).listen(0, '127.0.0.1');

		await once(elsewhere, 'listening');
		resources.defer(() => { elsewhere.close(); });
		const origin = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;

		addSampleFlow(nifi);
		const { url } = await startApp(resources, { VLLM_URL, TRUST_PROXY: 'true', MCP_PUBLIC_URL: `${origin}/nifi-mcp` });
		const { client } = await connectTo(resources, url, {
			fetch: (address, init) => {
				const headers = new Headers(init?.headers);

				for (const name of ['x-forwarded-host', 'forwarded', 'x-original-host']) headers.set(name, name === 'forwarded' ? 'host=evil.example' : 'evil.example');

				return fetch(address, { ...init, headers });
			},
		});
		const result = await client.callTool({ name: 'nifi_layout_preview', arguments: { nifi: nifi.url, group: 'Deliver', classify_notes: false } });
		const { text } = (result.content as readonly { readonly text: string }[])[0]!;
		const id = /^preview_id: (\S+)$/m.exec(text)![1]!;

		expect(text).toContain(`Preview page: ${origin}/nifi-mcp/preview/${id} (valid 15 min)`);
		expect(text).not.toContain('evil.example');
		expect((await fetch(`${url}/preview/${id}`, { redirect: 'manual' })).status).toBe(200);

		for (const path of ['/preview/%2F%2Fevil.example', '/preview/https:%2F%2Fevil.example', '//evil.example/preview/x']) {
			const response = await fetch(`${url}${path}`, { redirect: 'manual' });

			expect(response.status).toBe(404);
			expect(response.headers.get('location')).toBeNull();
		}

		expect(arrived).toBe(0);
	});

	it('refuses a request that is too large', async () => {
		const { url } = await startApp(resources, { VLLM_URL });
		const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { padding: 'x'.repeat(1_100_000) } });

		expect(await request(`${url}/mcp`, { method: 'POST', headers: JSON_HEADERS, body })).toMatchObject({
			status: 413, body: { jsonrpc: '2.0', error: { code: -32_600, message: 'request entity too large' }, id: null },
		});
	});

	it('warns at start when the decision layer is on and the model cannot decide', async () => {
		const warned = vi.spyOn(console, 'error').mockImplementation(() => {});
		const clear = await startFakeVllm(resources, { turns: [{ text: 'Y' }] });
		const unclear = await startFakeVllm(resources, { otherwise: { text: '' } });

		await startApp(resources, { VLLM_URL: clear.url, MCP_DECISION_LAYER: 'on' });
		await expect.poll(() => clear.requests.length).toBe(1);
		await startApp(resources, { VLLM_URL: unclear.url, MCP_DECISION_LAYER: 'on' });
		await expect.poll(() => warned.mock.calls.filter(([line]) => String(line).startsWith('Warning'))).toEqual([[expect.stringMatching(/^Warning: MCP_DECISION_LAYER is on, but .* gave no usable Y or N/)]]);
	});

	it.each(['0.0.0.0', '::', '192.168.1.20', 'nifi-mcp.example.com'])('warns once at start when it listens on %s without a token', async host => {
		const warned = vi.spyOn(console, 'error').mockImplementation(() => {});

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
		const warned = vi.spyOn(console, 'error').mockImplementation(() => {});

		await startApp(resources, { VLLM_URL, ...env });
		expect(warned).not.toHaveBeenCalled();
	});

	it('believes the proxy in front of it only when told to', async () => {
		const { url } = await startApp(resources, { VLLM_URL, TRUST_PROXY: 'true' });

		expect((await request(`${url}/health`, { headers: { 'x-forwarded-for': '10.0.0.1' } })).status).toBe(200);
	});
});
