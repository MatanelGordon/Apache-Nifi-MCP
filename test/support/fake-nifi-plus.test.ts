import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf, LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { HttpReply, json, startFakeNiFiPlus, type RouteSet } from './fake-nifi-plus.js';

const resources = useResources();

/** A made-up endpoint for parameter contexts, enough to see the front server at work. */
const contexts: RouteSet = nifi => [
	{ method: 'GET', path: /^\/parameter-contexts\/([^/]+)$/, reply: (_, id) => json({ id, component: { name: 'Context', parentGroupId: nifi.flow.rootId } }) },
	{
		method: 'PUT', path: /^\/parameter-contexts\/([^/]+)$/,
		reply: (request, id) => {
			if (id === 'locked') throw new HttpReply(409, 'Context is being changed by another request.');

			return json({ id, received: request.body });
		},
	},
];

describe('the fake NiFi with more endpoints', () => {
	it('answers its own endpoints and passes everything else on', async () => {
		const nifi = await startFakeNiFiPlus(resources, { version: '2.2.0', routes: [contexts] });
		const client = clientFor(nifi);

		expect(await client.get('/parameter-contexts/a%20b')).toEqual({ id: 'a b', component: { name: 'Context', parentGroupId: nifi.flow.rootId } });
		expect(await client.put('/parameter-contexts/c', { component: { name: 'x' } })).toEqual({ id: 'c', received: { component: { name: 'x' } } });
		expect((await failureOf(client.put('/parameter-contexts/locked', {}))).message).toContain('Context is being changed by another request.');
		expect(await client.get('/flow/about')).toMatchObject({ about: { version: '2.2.0' } });
		expect(nifi.changes).toEqual(['PUT /parameter-contexts/c', 'PUT /parameter-contexts/locked']);
		expect(nifi.count('GET', /^\/parameter-contexts\//)).toBe(1);
		expect(nifi.requests.map(request => request.path)).toContain('/flow/about');
	});

	it('fails on request, for its own endpoints and the others alike', async () => {
		const nifi = await startFakeNiFiPlus(resources, { routes: [contexts] });
		const client = clientFor(nifi);

		nifi.fail({ path: /^\/parameter-contexts\//, status: 503, times: 1 }, { path: /^\/flow\/about$/, status: 404, times: 1 });
		await expect(client.get('/parameter-contexts/a')).resolves.toMatchObject({ id: 'a' });
		expect(nifi.count('GET', /^\/parameter-contexts\//)).toBe(2);
		await expect(client.get('/flow/about')).rejects.toThrow();
		nifi.fail({ path: /^\/parameter-contexts\//, status: 500 });
		nifi.recover();
		await expect(client.get('/parameter-contexts/b')).resolves.toMatchObject({ id: 'b' });
	});

	it('wants the same login for its own endpoints as NiFi does', async () => {
		const nifi = await startFakeNiFiPlus(resources, { login: LOGIN, routes: [contexts] });
		const response = await fetch(`${nifi.url}/nifi-api/parameter-contexts/a`);

		expect(response.status).toBe(401);
		const client = clientFor(nifi, LOGIN);

		await client.login();
		expect(await client.get('/parameter-contexts/a')).toMatchObject({ id: 'a' });
	});
});
