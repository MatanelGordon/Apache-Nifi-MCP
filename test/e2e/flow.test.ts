/**
 * An AI client against real NiFi: 1.28, 2.2 and a 1.28 cluster.
 *
 *   docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' up -d
 *   pnpm test:e2e
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { eventually, openOwnGroup, type OwnGroup } from '../../nifi-analyzer/test/e2e/own-group.js';
import { TARGETS, type Target } from '../../nifi-analyzer/test/e2e/seed.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import type { ChangeRequest } from '../../src/shared/api.js';
import { startApp, type Browser } from '../support/app.js';
import { connectTo, type Ai } from '../support/mcp.js';

describe.each(Object.values(TARGETS) as readonly Target[])('NiFi $name', target => {
	const resources = useResources('all');
	let own: OwnGroup;
	let browser: Browser;
	let ai: Ai;

	const stateOf = async (id: string): Promise<string> => (await own.http.get(`/processors/${id}`)).data.component.state as string;
	const groupNamed = async (parentId: string, name: string): Promise<{ readonly id: string } | undefined> =>
		(await own.http.get(`/flow/process-groups/${parentId}`)).data.processGroupFlow.flow.processGroups
			.find((group: { component: { name: string } }) => group.component.name === name);

	/** Calls a tool, and answers the approval in the web page. */
	async function decide(decision: 'approve' | 'reject', tool: string, input: Readonly<Record<string, unknown>>, beforehand: () => Promise<unknown> = async () => undefined) {
		const answer = ai.call(tool, input);
		const refused = answer.then(result => { throw new Error(`No approval was asked for: ${result.text}`); });
		const waiting = eventually('a change waits for approval', async () => ((await browser.get('/changes')).body as readonly ChangeRequest[]).find(change => change.state === 'waiting'));
		const change = await Promise.race([waiting, refused]);
		await beforehand();
		await browser.post(`/changes/${change.id}`, { decision });
		return { change, ...await answer };
	}

	beforeAll(async () => {
		own = await openOwnGroup(target);
		resources.defer(own.remove);
		const app = await startApp(resources);
		browser = app.browser();
		const login = { url: target.url, username: target.username ?? '', password: target.password ?? '', verifyTls: false };
		expect((await browser.post('/session', login)).status).toBe(201);
		const { token } = (await browser.post('/mcp-token')).body as { token: string };
		ai = await connectTo(resources, app.url, token);
	});

	it('is described, analyzed and queried', async () => {
		expect((await ai.call('nifi_overview')).text).toMatch(target.name === 'v2' ? /NiFi 2\./ : /NiFi 1\./);
		const analysis = await ai.call('nifi_analyze', { group: own.name });
		expect(analysis).toMatchObject({ isError: false, text: expect.stringContaining('Call billing API') });
		const query = await ai.call('nifi_query', { sql: "SELECT name FROM processors_info WHERE run_status = 'Invalid'" });
		expect(query).toMatchObject({ isError: false, text: expect.stringContaining('Call billing API') });
	});

	it('is changed only after approval: a whole plan at once', async () => {
		const steps = [
			{ do: 'create_group', as: 'archive', name: 'Archive', parent: own.name },
			{ do: 'import_flow', as: 'audit', flow: own.seeded.flowId, registry: own.registryName, bucket: own.seeded.bucketId, parent: '$archive', name: 'Audit of orders' },
			{ do: 'create_port', as: 'door', direction: 'input', name: 'orders', group: '$archive' },
			{ do: 'connect', from: '$door', to: '$audit' },
			{ do: 'set_state', component: '$audit', action: 'start' },
		];
		const { change, text } = await decide('approve', 'nifi_apply_plan', { steps, reason: 'Keep a copy of every order' });
		expect(change.steps.map(step => step.summary)).toEqual([
			expect.stringMatching(/^Create process group “Archive” in process group “e2e /), expect.stringMatching(/^Import “audit-trail” version “?1”? .* as “Audit of orders”$/),
			'Create input port “orders” in the new “Archive”', 'Connect the new “orders” to the new “Audit of orders”', 'Start everything in the new “Audit of orders”',
		]);
		expect(text).toMatch(/^Approved and done\./);

		const archive = await groupNamed(own.id, 'Archive');
		const { flow } = (await own.http.get(`/flow/process-groups/${archive?.id}`)).data.processGroupFlow;
		expect(flow.processGroups[0]).toMatchObject({ component: { name: 'Audit of orders', versionControlInformation: { flowName: 'audit-trail' } } });
		expect(flow.processGroups[0].runningCount).toBeGreaterThan(0);
		expect(flow.connections).toHaveLength(1);
	});

	it('is stopped and started by path, and left alone when the user says no', async () => {
		const component = `${own.name} / Deliver / Slow enrich`;
		const stop = { component, action: 'stop' };
		expect((await decide('reject', 'nifi_set_state', stop)).text).toContain('The user rejected this.');
		expect(await stateOf(own.seeded.slowId)).toBe('RUNNING');
		// It is in the middle of a task, so this has to wait for the end of it.
		expect((await decide('approve', 'nifi_set_state', stop)).text).toContain('is now stopped');
		expect(await stateOf(own.seeded.slowId)).toBe('STOPPED');
		expect((await decide('approve', 'nifi_set_state', { component: own.seeded.slowId, action: 'start' })).text).toContain('Approved and done.');
		expect(await stateOf(own.seeded.slowId)).toBe('RUNNING');
		expect(await ai.call('nifi_set_state', { component: `${own.name} / Billing / Call billing API`, action: 'start' })).toMatchObject({ isError: true, text: expect.stringContaining('cannot start until this is fixed') });
	});

	it('is left alone when something changed between the question and the approval', async () => {
		const { slowId } = own.seeded;
		const stopByHand = async (): Promise<void> => {
			const { revision } = (await own.http.get(`/processors/${slowId}`)).data;
			await own.http.put(`/processors/${slowId}/run-status`, { revision, state: 'STOPPED' });
			await eventually('it has stopped', async () => await stateOf(slowId) === 'STOPPED');
		};
		const { text } = await decide('approve', 'nifi_set_state', { component: slowId, action: 'stop' }, stopByHand);
		expect(text).toMatch(/is no longer possible: .* is not running \(stopped\)\. Nothing was done\./);
		expect((await decide('approve', 'nifi_set_state', { component: slowId, action: 'start' })).text).toContain('Approved and done.');
	});

	it('is left alone when only a setting was edited in between', async () => {
		const { slowId } = own.seeded;
		await decide('approve', 'nifi_set_state', { component: slowId, action: 'stop' });
		const edit = async (): Promise<void> => {
			const { revision } = (await own.http.get(`/processors/${slowId}`)).data;
			await own.http.put(`/processors/${slowId}`, { revision, component: { id: slowId, config: { comments: 'Edited in between' } } });
		};
		expect((await decide('approve', 'nifi_set_state', { component: slowId, action: 'start' }, edit)).text).toContain('has changed since you were asked');
		expect(await stateOf(slowId)).toBe('STOPPED');
		expect((await decide('approve', 'nifi_set_state', { component: slowId, action: 'start' })).text).toContain('Approved and done.');
	});

	it('is not taken for changed when the flow only went on working', async () => {
		const thinkItOver = () => new Promise(resolve => setTimeout(resolve, 10_000));
		const { change, text } = await decide('approve', 'nifi_set_state', { component: own.name, action: 'stop' }, thinkItOver);
		expect(change.steps[0]?.summary).toMatch(/^Stop everything in process group “e2e .*: \d+ components — “/);
		expect(text).toContain('Approved and done.');
		const again = await decide('approve', 'nifi_set_state', { component: own.name, action: 'start' }, thinkItOver);
		expect(again.text).toContain('Approved and done.');
		expect(await stateOf(own.seeded.slowId)).toBe('RUNNING');
	});

	it('has its services enabled and disabled, also within one plan', async () => {
		const { data: service } = await own.http.post(`/process-groups/${own.id}/controller-services`, {
			revision: { version: 0 }, component: { type: 'org.apache.nifi.json.JsonTreeReader', name: 'Order reader' },
		});
		const set = (action: string) => ({ do: 'set_state', component: service.id, action });
		const { change, text } = await decide('approve', 'nifi_apply_plan', { steps: [set('enable'), set('disable'), set('enable')] });
		expect(change.steps.map(step => step.warnings)).toEqual([[], ['This depends on the steps before it.'], ['This depends on the steps before it.']]);
		expect(text).toContain('Approved and done.');
		expect((await own.http.get(`/controller-services/${service.id}`)).data.component.state).toBe('ENABLED');
		expect((await decide('approve', 'nifi_set_state', { component: 'Order reader', action: 'disable' })).text).toContain('Approved and done.');
	});

	it('shows a property that consists of a blank as it is', async () => {
		const { slowId, deliverId } = own.seeded;
		const { data: slow } = await own.http.get(`/processors/${slowId}`);
		const created = await own.http.post(`/process-groups/${deliverId}/processors`, {
			revision: { version: 0 },
			component: { name: 'Blank delimiter', type: slow.component.type, bundle: slow.component.bundle, position: { x: 600, y: 0 }, config: { properties: { 'Argument Delimiter': ' ' } } },
		});
		const { text } = await ai.call('nifi_show_component', { component: created.data.id });
		expect(text).toContain('Argument Delimiter =  ');
		expect(text).not.toContain('Argument Delimiter = ;');
		await own.http.delete(`/processors/${created.data.id}?version=${created.data.revision.version}`);
	});

	it('reports the messages of a group with everything inside it', async () => {
		await eventually('the failing processor has complained', async () =>
			(await ai.call('nifi_messages', { component: `${own.name} / Billing` })).text.includes('Write invoice'), 90_000);
		expect((await ai.call('nifi_messages', { component: own.name })).text).toContain('Write invoice');
	});
});
