import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startApp } from '../support/app.js';

const resources = useResources();
const VLLM_URL = 'http://127.0.0.1:9/v1';
const JSON_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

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

	it('believes the proxy in front of it only when told to', async () => {
		const { url } = await startApp(resources, { VLLM_URL, TRUST_PROXY: 'true' });
		expect((await request(`${url}/health`, { headers: { 'x-forwarded-for': '10.0.0.1' } })).status).toBe(200);
	});
});
