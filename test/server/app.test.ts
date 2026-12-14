import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Config from '../../src/config.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { startApp } from '../support/app.js';
import type * as AppSupport from '../support/app.js';

const resources = useResources();
const HOUR_MS = 3_600_000;

afterEach(() => void vi.restoreAllMocks());

describe('the server', () => {
	it('tells the page its defaults and where changes are approved', async () => {
		const browser = (await startApp(resources, { NIFI_URL: 'https://nifi.example:8443', NIFI_VERIFY_TLS: 'true' })).browser();
		expect((await browser.get('/app')).body).toEqual({
			version: expect.stringMatching(/^\d+\.\d+\.\d+/), defaultUrl: 'https://nifi.example:8443', verifyTlsByDefault: true, approval: 'web',
		});
		expect(await browser.fetch('/health')).toMatchObject({ status: 200, body: { status: 'ok' } });
	});

	it('serves the page for every address of it, but never in place of the API or the AI endpoint', async () => {
		const root = resources.tempDir();
		mkdirSync(path.join(root, 'dist', 'web'), { recursive: true });
		writeFileSync(path.join(root, 'dist', 'web', 'index.html'), '<title>NiFi MCP</title>');
		vi.resetModules();
		vi.doMock('../../src/config.js', async original => ({ ...await original<typeof Config>(), PROJECT_ROOT: root }));
		try {
			const support = await import('../support/app.js') as typeof AppSupport;
			const browser = (await support.startApp(resources)).browser();
			for (const address of ['/', '/changes', '/connect']) expect(await browser.fetch(address)).toMatchObject({ status: 200, body: '<title>NiFi MCP</title>' });
			expect((await browser.fetch('/api/nope')).headers.get('content-type')).toContain('json');
			expect((await browser.fetch('/mcp')).status).toBe(401);
		} finally {
			vi.doUnmock('../../src/config.js');
			vi.resetModules();
		}
	});
});

describe('a session', () => {
	it.each(['/session', '/changes', '/mcp-token'])('is needed for %s', async address => {
		expect(await (await startApp(resources)).browser().get(address)).toMatchObject({ status: 401, body: { kind: 'signed-out' } });
	});

	it('is needed to approve something or to get a key', async () => {
		const browser = (await startApp(resources)).browser();
		const replies = [await browser.post('/changes/x', { decision: 'approve' }), await browser.post('/mcp-token'), await browser.delete('/mcp-token')];
		expect(replies.map(reply => reply.status)).toEqual([401, 401, 401]);
	});

	it('does not stay open because a forgotten tab keeps looking for changes', async () => {
		const [nifi, app] = [await resources.nifi({ login: LOGIN }), await startApp(resources)];
		const browser = app.browser();
		await browser.signIn(nifi);
		const start = Date.now();
		const later = (hours: number) => vi.spyOn(Date, 'now').mockReturnValue(start + hours * HOUR_MS);
		later(7);
		expect((await browser.get('/changes')).status).toBe(200);
		later(13);
		expect((await browser.get('/changes')).status).toBe(401);
	});

	it('lives in a cookie of its own, because the analyzer may run on the same computer', async () => {
		const [nifi, app] = [await resources.nifi({ login: LOGIN }), await startApp(resources)];
		const browser = app.browser();
		await browser.signIn(nifi);
		expect([...browser.cookies.keys()]).toEqual(['nifi_mcp_session']);
	});
});

describe('a request forged by another site', () => {
	it('cannot approve anything or create a key, because it lacks the header only the own page can set', async () => {
		const [nifi, app] = [await resources.nifi({ login: LOGIN }), await startApp(resources)];
		const browser = app.browser();
		await browser.signIn(nifi);
		const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"decision":"approve"}' };
		for (const address of ['/api/changes/x', '/api/mcp-token']) expect(await browser.fetch(address, init)).toMatchObject({ status: 403, body: { kind: 'invalid' } });
	});
});
