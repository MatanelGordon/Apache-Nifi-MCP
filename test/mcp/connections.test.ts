import { REFUSED_LOGIN_PAUSE_MS } from 'nifi-analyzer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import type { FakeNiFi } from '../../nifi-analyzer/test/support/fake-nifi.js';
import { createConnectionCache, type ConnectionCache } from '../../src/mcp/connections.js';

const resources = useResources();
const SETTINGS = { verifyTls: false, caFile: undefined, localhostAddress: undefined };

afterEach(() => {
	vi.useRealTimers();
});

function cacheOf(idleMs?: number): ConnectionCache {
	const cache = createConnectionCache(SETTINGS, idleMs);

	resources.defer(cache.close);

	return cache;
}

const signIns = (nifi: FakeNiFi): number => nifi.requests.filter(request => request.path === '/access/token').length;
const loginTo = (nifi: FakeNiFi, password: string = LOGIN.password) => ({ url: `${nifi.url}/nifi`, username: LOGIN.username, password });

describe('the signed-in clients', () => {
	it('are shared by calls with the same login, owned by NiFi and user', async () => {
		const nifi = await resources.nifi({ login: LOGIN });
		const cache = cacheOf();
		const [first, second] = await Promise.all([cache.open(loginTo(nifi)), cache.open({ ...loginTo(nifi), url: ` ${nifi.url}/nifi ` })]);

		expect(second).toBe(first);
		expect(first.owner).toBe(JSON.stringify([nifi.url, LOGIN.username]));
		expect(signIns(nifi)).toBe(1);
	});

	it('are not shared with another password, even of the same user', async () => {
		const nifi = await resources.nifi({ login: LOGIN });
		const cache = cacheOf();

		await cache.open(loginTo(nifi));
		await expect(cache.open(loginTo(nifi, 'guess'))).rejects.toThrow();
		expect(signIns(nifi)).toBe(2);
	});

	it('are forgotten after a while without use', async () => {
		const nifi = await resources.nifi({ login: LOGIN });
		const cache = cacheOf(20);
		const first = await cache.open(loginTo(nifi));

		await new Promise(resolve => { setTimeout(resolve, 60); });
		expect(await cache.open(loginTo(nifi))).not.toBe(first);
		expect(signIns(nifi)).toBe(2);
	});

	it('are all forgotten when the server closes', async () => {
		const nifi = await resources.nifi({ login: LOGIN });
		const cache = cacheOf();
		const first = await cache.open(loginTo(nifi));

		cache.close();
		expect(await cache.open(loginTo(nifi))).not.toBe(first);
	});

	it('do not sign in again soon with a password that was refused, so that the account is not locked', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout'] });
		const nifi = await resources.nifi({ login: LOGIN });
		const cache = cacheOf();

		await expect(cache.open(loginTo(nifi, 'wrong'))).rejects.toThrow();
		await expect(cache.open(loginTo(nifi, 'wrong'))).rejects.toThrow();
		expect(signIns(nifi)).toBe(1);
		vi.advanceTimersByTime(REFUSED_LOGIN_PAUSE_MS);
		await expect(cache.open(loginTo(nifi, 'wrong'))).rejects.toThrow();
		expect(signIns(nifi)).toBe(2);
	});

	it('try again at once after other failures', async () => {
		const nifi = await resources.nifi();
		const cache = cacheOf();

		nifi.fail({ path: /^\/flow\/about$/, status: 404, times: 1 });
		await expect(cache.open({ url: nifi.url, username: '', password: '' })).rejects.toThrow();
		await expect(cache.open({ url: nifi.url, username: '', password: '' })).resolves.toMatchObject({ nifi: { version: '1.28.0' } });
	});
});
