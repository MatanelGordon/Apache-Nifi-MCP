import { afterEach, describe, expect, it, vi } from 'vitest';
import { preview, replay, startPlan } from '../../src/agent/plans.js';
import { versionTools } from '../../src/tools/versions.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { SAMPLE_NOW } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeNiFiPlus, type Fault } from '../support/fake-nifi-plus.js';
import { addVersionedFlow, COMMITS, createFakeVersions, type UpdateBehaviour } from '../support/fake-versions.js';
import { startFakeVllm, toolResults, toolsOffered } from '../support/fake-vllm.js';
import { connectDirectly } from '../support/mcp.js';
import { runTool, toolContextFor, toolNamed } from '../support/tool-context.js';

const resources = useResources();

afterEach(() => {
	vi.useRealTimers();
});

async function setUp(version = '1.28.0', behaviour: UpdateBehaviour = {}) {
	const versions = createFakeVersions(behaviour);
	const nifi = await startFakeNiFiPlus(resources, { version, routes: [versions.routes] });
	const ids = addVersionedFlow(nifi, versions, version.startsWith('2') ? 'git' : 'registry');
	const context = await toolContextFor(resources, nifi);
	const run = (tool: string, input: Readonly<Record<string, unknown>> = {}): Promise<string> => runTool(toolNamed(tool), input, context);

	return { nifi, versions, ids, context, run };
}

const REGISTRY = 'in bucket “shared-flows” of registry “Shared registry”';

describe('planning a change of version', () => {
	it('keeps a version update separate from a stop inside the group', async () => {
		const { context, nifi } = await setUp();
		const draft = startPlan();
		const scope = { mode: 'named', request: 'Upgrade Sales and stop Split orders' } as const;

		await preview(draft, toolNamed('change_group_version'), { group: 'Sales' }, context, scope);
		await preview(draft, toolNamed('set_state'), { component: 'Split orders', action: 'stop' }, context, scope);
		expect(draft.problem).toContain('separate dry runs');
		expect(nifi.requests.every(request => request.method === 'GET')).toBe(true);
	});

	it('stops confirmation on a failed restart even if the group reached the new version', async () => {
		const { context } = await setUp('1.28.0', { failure: 'Could not restart Split orders', applies: true });
		const tool = toolNamed('change_group_version');
		const draft = startPlan();
		const scope = { mode: 'named', request: 'Upgrade Sales' } as const;

		await preview(draft, tool, { group: 'Sales' }, context, scope);
		await expect(replay(draft.calls, [tool], context, scope)).rejects.toThrow('Could not restart Split orders');
		expect(context.changes.lines()[0]).toContain('Changed version');
	});

	it('refuses to confirm a different latest version after a new publication', async () => {
		const { context, nifi } = await setUp();
		const tool = toolNamed('change_group_version');
		const draft = startPlan();
		const scope = { mode: 'named', request: 'Upgrade Sales' } as const;

		await preview(draft, tool, { group: 'Sales' }, context, scope);
		expect(draft.calls[0]?.summary).toContain('from 3 to 5');
		const versions = [{ version: 6, timestamp: SAMPLE_NOW }];

		nifi.registry.set([{ id: 'registry-1', name: 'Shared registry', buckets: [{ id: 'bucket-1', name: 'shared-flows', flows: [{ id: 'sales', name: 'sales', versions }] }] }]);
		await expect(replay(draft.calls, [tool], context, scope)).rejects.toThrow('no longer matches');
		expect(nifi.changes).toEqual([]);
	});

	it('chooses a version and checks local changes without starting an update', async () => {
		const { nifi, context } = await setUp();
		const tool = toolNamed('change_group_version');

		expect(await tool.prepare?.({ group: 'Sales' }, context)).toMatchObject({ summary: expect.stringContaining('group “Sales” from 3 to 5') });
		await expect(tool.prepare?.({ group: 'Archive', version: 1 }, context)).rejects.toThrow('local change');
		expect(nifi.requests.every(request => request.method === 'GET')).toBe(true);
	});
});

describe('list_versioned_groups', () => {
	it('lists the versioned groups at every level, with their state and the newest version of those behind', async () => {
		const { run, ids } = await setUp();

		expect(await run('list_versioned_groups')).toBe([
			'3 process groups under version control in “NiFi Flow”:',
			`- NiFi Flow / Sales: flow “sales” ${REGISTRY}, version 3, behind, a newer version is in the registry, newest 5 · id ${ids.salesId}`,
			`- NiFi Flow / Sales / Orders: flow “orders” ${REGISTRY}, version 1, up to date · id ${ids.ordersId}`,
			`- NiFi Flow / Ingest / Archive: flow “archive” ${REGISTRY}, version 2, changed locally, not committed to the registry · id ${ids.archiveId}`,
			'1 group could not be looked into: this NiFi user may not view it.',
		].join('\n'));
	});

	it('names the branch and the commit ids of a Git repository on NiFi 2', async () => {
		const { run } = await setUp('2.2.0');

		expect(await run('list_versioned_groups')).toContain(`- NiFi Flow / Sales: flow “sales” in bucket “flows” of registry “GitHub”, branch “main”, version ${COMMITS[2]}, behind, a newer version is in the registry, newest ${COMMITS[4]} · id `);
	});

	it('starts at a group, which is listed too when it is versioned itself', async () => {
		const { run } = await setUp();
		const text = await run('list_versioned_groups', { group: 'Sales' });

		expect(text.split('\n').map(line => line.split(':')[0])).toEqual(['2 process groups under version control in “NiFi Flow / Sales”', '- NiFi Flow / Sales', '- NiFi Flow / Sales / Orders']);
	});

	it('says when there is none', async () => {
		const { run } = await setUp();

		expect(await run('list_versioned_groups', { group: 'Reports' })).toBe('No process group in “NiFi Flow / Sales / Reports” is under version control.');
	});

	it('stops reading at a limit and says so', async () => {
		const { run, nifi } = await setUp();

		for (let i = 0; i < 205; i++) nifi.flow.addGroup({ name: `Team ${i}` });

		const text = await run('list_versioned_groups');

		expect(text).toContain('\nStopped after reading 200 groups, so groups further down were not looked at. Ask about one of the groups inside to see them.');
		expect(nifi.count('GET', /^\/flow\/process-groups\/[^/]+$/)).toBeLessThanOrEqual(200 + 1);
	});

	it('describes every state in words, and says when the newest version cannot be read', async () => {
		const { run, nifi, versions, ids } = await setUp();

		versions.track(nifi, ids.ordersId, { ...ids.salesControl, flowId: 'orders', flowName: 'orders', state: 'SYNC_FAILURE', stateExplanation: 'Registry\nunreachable' });
		versions.track(nifi, ids.archiveId, { ...ids.salesControl, flowId: 'archive', flowName: 'archive', state: 'SOME_NEW_STATE' });
		versions.track(nifi, ids.reportsId, { ...ids.salesControl, flowId: 'reports', flowName: 'reports', state: '' });
		nifi.flow.addGroup({ name: 'Secret too', readable: false });
		nifi.fail({ path: /\/versions$/, status: 404, times: 1, body: 'Unable to find flow sales.' });
		const text = await run('list_versioned_groups');

		expect(text).toContain(', version 3, behind, a newer version is in the registry, newest version unknown: Unable to find flow sales. · id ');
		expect(text).toContain(', out of sync, NiFi could not compare it with the registry: Registry unreachable · id ');
		expect(text).toContain(', some new state · id ');
		expect(text).toContain(', in an unknown state · id ');
		expect(text).toMatch(/\n2 groups could not be looked into: this NiFi user may not view them\.$/);
		nifi.fail({ path: /\/versions$/, times: 1, contentType: 'application/json', body: '{}' });
		expect(await run('list_versioned_groups')).toContain(', version 3, behind, a newer version is in the registry · id ');
	});
});

describe('show_group_version', () => {
	it('shows the flow, each local change, and the versions newest first with the current one marked', async () => {
		const { run, ids } = await setUp();

		expect(await run('show_group_version', { group: 'Archive' })).toBe([
			`# Version control of “Archive”\nNiFi Flow / Ingest / Archive · id ${ids.archiveId}`,
			`Flow “archive” ${REGISTRY}\nVersion 2, changed locally, not committed to the registry.`,
			[
				'## Local changes: 2 differences in 1 component',
				`- Processor “Store order” (id ${ids.storeId})`,
				"  - Property Value Changed: From '/data/archive' to '/mnt/archive'",
				"  - Scheduling Period Changed: From '0 sec' to '5 sec'",
			].join('\n'),
			'## Versions in the registry, newest first\n- 2 (current), 2026-12-10 19:55 UTC, by anonymous: Adds retries\n- 1, 2026-12-09 19:55 UTC, by anonymous: First version',
		].join('\n\n'));
	});

	it('says when nothing was changed locally', async () => {
		const { run } = await setUp();
		const text = await run('show_group_version', { group: 'Sales' });

		expect(text).toContain('## Local changes\nNone: the group is as version 3 in the registry.');
		expect(text).toMatch(/\n- 5, [^\n]+: Adds reports\n- 4, [^\n]+\n- 3 \(current\), [^\n]+\n- 2, [^\n]+\n- 1, [^\n]+: First version$/);
	});

	it('shows the branch and the commit ids of a Git repository on NiFi 2', async () => {
		const { run } = await setUp('2.2.0');
		const text = await run('show_group_version', { group: 'Sales' });

		expect(text).toContain('Flow “sales” in bucket “flows” of registry “GitHub”, branch “main”\nVersion c0ffee1, behind, a newer version is in the registry.');
		expect(text).toContain(`\n- ${COMMITS[2]} (current), 2026-12-11 19:55 UTC, by anonymous: Splits orders`);
	});

	it('says when a group is not versioned', async () => {
		const { run } = await setUp();

		expect(await run('show_group_version', { group: 'Reports' })).toBe('“Reports” is not under version control. list_versioned_groups finds the groups inside it that are.');
	});

	it('still answers when NiFi cannot compare with the registry or list its versions', async () => {
		const { run, nifi } = await setUp();

		nifi.fail({ path: /local-modifications$/, status: 409, body: 'Unable to obtain the flow from the registry' }, { path: /\/versions$/, status: 404, body: 'Unable to find bucket.' });
		const text = await run('show_group_version', { group: 'Sales' });

		expect(text).toContain('## Local changes\nCould not be read: Unable to obtain the flow from the registry');
		expect(text).toMatch(/## Versions in the registry\nCould not be read: Unable to find bucket\.$/);
	});

	it('does not turn an answer it cannot read into text, because that is a bug', async () => {
		const { run, nifi } = await setUp();

		nifi.fail({ path: /local-modifications$/, contentType: 'application/json', body: JSON.stringify({ componentDifferences: 5 }) });
		await expect(run('show_group_version', { group: 'Sales' })).rejects.toThrow(TypeError);
	});

	it('keeps long lists short, and always shows the current version', async () => {
		const { run, nifi, versions, ids } = await setUp();
		const many = Array.from({ length: 25 }, (_, i) => ({ version: i + 1, timestamp: SAMPLE_NOW + i, comments: `Change ${i + 1}` }));

		nifi.registry.set([{ id: 'registry-1', name: 'Shared registry', buckets: [{ id: 'bucket-1', name: 'shared-flows', flows: [{ id: 'sales', name: 'sales', versions: many }] }] }]);
		const differences = Array.from({ length: 12 }, (_, i) => ({ differenceType: 'Property Value Changed', difference: `Change ${i}` }));

		versions.setLocalChanges(ids.salesId, Array.from({ length: 31 }, (_, i) => ({ componentType: 'Processor', componentId: i === 0 ? '' : `p${i}`, componentName: i === 0 ? '' : `P${i}`, differences })));
		const text = await run('show_group_version', { group: 'Sales' });

		expect(text).toContain('## Local changes: 372 differences in 31 components\n- Processor\n');
		expect(text).toContain('  - Property Value Changed: Change 9\n  - and 2 more\n- Processor “P1” (id p1)\n');
		expect(text).toContain('\n- and 1 more component\n');
		expect(text).toMatch(/\n- 6, [^\n]+: Change 6\n- 3 \(current\), [^\n]+: Change 3\n- and 4 older versions$/);
	});

	it('fills in what the registry leaves out', async () => {
		const { run, nifi } = await setUp();
		const versions = [{ versionedFlowSnapshotMetadata: { version: 3 } }, { versionedFlowSnapshotMetadata: { version: 4, timestamp: SAMPLE_NOW, comments: 'x'.repeat(400) } }];

		nifi.fail({ path: /\/versions$/, times: 1, contentType: 'application/json', body: JSON.stringify({ versionedFlowSnapshotMetadataSet: versions }) });
		const text = await run('show_group_version', { group: 'Sales' });

		expect(text).toContain(`\n- 4, 2026-12-14 19:55 UTC, by unknown: ${'x'.repeat(300)}…\n`);
		expect(text).toMatch(/\n- 3 \(current\), date unknown, by unknown: no comment$/);
		nifi.fail({ path: /\/versions$/, times: 1, contentType: 'application/json', body: '{}' });
		expect(await run('show_group_version', { group: 'Sales' })).toMatch(/## Versions in the registry\nNone are listed\.$/);
	});
});

describe('change_group_version', () => {
	it('changes a group to the newest version, confirms it, records one line and removes the request', async () => {
		const { run, nifi, versions, context, ids } = await setUp();

		expect(await run('change_group_version', { group: 'Sales' })).toBe('Done: Changed version of group “Sales” from 3 to 5. It is now up to date.');
		expect(context.changes.lines()).toEqual(['Changed version of group “Sales” from 3 to 5.']);
		expect(nifi.flow.groups.get(ids.salesId)?.versionControl).toMatchObject({ version: 5, state: 'UP_TO_DATE' });
		expect(versions.updates).toEqual([expect.objectContaining({ complete: true, deleted: true })]);
	});

	it('changes to an older version, also when the model writes the number as text', async () => {
		const { run, versions, context } = await setUp();

		expect(await run('change_group_version', { group: 'Sales', version: ' 2' })).toBe('Done: Changed version of group “Sales” from 3 to 2. It is now behind, a newer version is in the registry.');
		expect(versions.updates[0]?.body).toMatchObject({ versionControlInformation: { version: 2 } });
		expect(context.changes.lines()).toEqual(['Changed version of group “Sales” from 3 to 2.']);
	});

	it('changes to a commit of a Git repository on NiFi 2', async () => {
		const { run, versions, context } = await setUp('2.2.0');

		await run('change_group_version', { group: 'Sales' });
		expect(context.changes.lines()).toEqual([`Changed version of group “Sales” from ${COMMITS[2]} to ${COMMITS[4]}.`]);
		expect(versions.updates[0]?.body).toMatchObject({ versionControlInformation: { version: COMMITS[4], branch: 'main', storageLocation: 'sales/sales.json' } });
	});

	it.each([
		[{ group: 'Reports' }, 'Group “Reports” is not under version control, so it has no versions to change to.'],
		[{ group: 'Sales', version: 3 }, 'Group “Sales” already has version 3.'],
		[{ group: 'Orders' }, 'Group “Orders” already has version 1, the newest.'],
		[{ group: 'Sales', version: 9 }, 'The flow of group “Sales” has no version “9”. It has these, newest first: 5, 4, 3, 2, 1.'],
		[{ group: 'Archive', version: 1 }, 'Group “Archive” has 2 local changes in 1 component that are not in the registry. They must be committed or reverted in NiFi first'],
	])('refuses %j before changing anything', async (input, message) => {
		const { run, nifi, context } = await setUp();

		await expect(run('change_group_version', input)).rejects.toThrow(message);
		expect(nifi.changes).toEqual([]);
		expect(context.changes.lines()).toEqual([]);
	});

	it('refuses a group that NiFi calls changed locally even when it lists no change', async () => {
		const { run, nifi, versions, ids } = await setUp();

		versions.track(nifi, ids.salesId, { ...ids.salesControl, state: 'LOCALLY_MODIFIED_AND_STALE' });
		await expect(run('change_group_version', { group: 'Sales' })).rejects.toThrow('Group “Sales” has local changes that are not in the registry.');
		expect(nifi.changes).toEqual([]);
	});

	it('lists only the newest versions when the wanted one does not exist', async () => {
		const { run, nifi } = await setUp();
		const many = Array.from({ length: 25 }, (_, i) => ({ version: i + 1, timestamp: SAMPLE_NOW + i }));

		nifi.registry.set([{ id: 'registry-1', name: 'Shared registry', buckets: [{ id: 'bucket-1', name: 'shared-flows', flows: [{ id: 'sales', name: 'sales', versions: many }] }] }]);
		await expect(run('change_group_version', { group: 'Sales', version: 'latest' })).rejects.toThrow('has no version “latest”. It has these, newest first: 25, 24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, ….');
	});

	it('refuses a flow without versions', async () => {
		const { run, nifi } = await setUp();

		nifi.fail({ path: /\/versions$/, contentType: 'application/json', body: '{}' });
		await expect(run('change_group_version', { group: 'Sales' })).rejects.toThrow('The registry lists no versions of the flow of group “Sales”.');
	});

	it('says why NiFi failed, records nothing when nothing changed, and removes the request', async () => {
		const { run, nifi, versions, context, ids } = await setUp('1.28.0', { failure: 'Unable to stop processor Split orders' });

		nifi.flow.updateProcessor(ids.splitId, { state: 'STOPPED' });
		await expect(run('change_group_version', { group: 'Sales' })).rejects.toThrow(
			'NiFi reported a failure: Unable to stop processor Split orders. Group “Sales” has version 3 and is behind, a newer version is in the registry. Nothing was changed.'
		);
		expect(context.changes.lines()).toEqual([]);
		expect(versions.updates[0]).toMatchObject({ deleted: true });
	});

	it('records what a failed change left behind, such as components that NiFi stopped and did not start again', async () => {
		const { run, context } = await setUp('1.28.0', { failure: 'Flow could not be synchronized', leavesState: 'LOCALLY_MODIFIED_AND_STALE' });

		await expect(run('change_group_version', { group: 'Sales' })).rejects.toThrow('is stopped now. Start what should run with set_state, and check the controller services of the group with list_services.');
		expect(context.changes.lines()).toEqual([
			'Failed: Change version of group “Sales” from 3 to 5. NiFi reported a failure: Flow could not be synchronized. Group “Sales” has version 3 and is changed locally, and a newer version is in the registry. 1 component that ran in the group before is stopped now.',
		]);
	});

	it('records a changed version together with what NiFi did not finish', async () => {
		const { run, context } = await setUp('1.28.0', { failure: 'Could not restart Split orders', applies: true });
		const line = 'Changed version of group “Sales” from 3 to 5. NiFi reported a failure: Could not restart Split orders. 1 component that ran in the group before is stopped now.';

		expect(await run('change_group_version', { group: 'Sales' })).toBe(`Done: ${line} It is now up to date. Start what should run with set_state, and check the controller services of the group with list_services.`);
		expect(context.changes.lines()).toEqual([line]);
	});

	it('does not believe NiFi when the version is the same afterwards', async () => {
		const { run, context } = await setUp('1.28.0', { applies: false });

		await expect(run('change_group_version', { group: 'Sales' })).rejects.toThrow('NiFi reported the change as done, but it did not take effect. Group “Sales” has version 3 and is behind, a newer version is in the registry. Nothing was changed.');
		expect(context.changes.lines()).toEqual([]);
	});

	/** Lets NiFi answer differently once the update has started. */
	async function whileUpdating(setUpDone: Awaited<ReturnType<typeof setUp>>, ...faults: readonly Fault[]): Promise<Error> {
		const work = setUpDone.run('change_group_version', { group: 'Sales' });

		await vi.waitFor(() => expect(setUpDone.versions.updates).toHaveLength(1));
		setUpDone.nifi.fail(...faults);

		return work.then(() => { throw new Error('Expected a failure, but it worked.'); }, (error: unknown) => error as Error);
	}

	it('records it when the group is no longer versioned afterwards', async () => {
		const ready = await setUp('1.28.0', { pollsToFinish: 3 });
		const error = await whileUpdating(ready, { method: 'GET', path: /^\/versions\/process-groups\//, contentType: 'application/json', body: JSON.stringify({ processGroupRevision: { version: 2 } }) });

		expect(error.message).toContain('Group “Sales” is no longer under version control.');
		expect(ready.context.changes.lines()).toEqual(['Failed: Change version of group “Sales” from 3 to 5. NiFi reported the change as done, but it did not take effect. Group “Sales” is no longer under version control.']);
	});

	it('records a change that NiFi reported as done when the group cannot be read back', async () => {
		const ready = await setUp('1.28.0', { pollsToFinish: 3 });
		const error = await whileUpdating(ready, { method: 'GET', path: /^\/versions\/process-groups\//, status: 500, body: 'Node is disconnected' });

		expect(error.message).toBe('NiFi reported it as done. The group could not be read back: Node is disconnected. Look at it with show_group_version.');
		expect(ready.context.changes.lines()).toEqual(['Failed: Change version of group “Sales” from 3 to 5. NiFi reported it as done. The group could not be read back: Node is disconnected.']);
	});

	it('says when it cannot tell whether NiFi started again what it had stopped', async () => {
		const ready = await setUp('1.28.0', { pollsToFinish: 3, failure: 'Unable to stop processor Split orders' });
		const error = await whileUpdating(ready, { method: 'GET', path: /^\/process-groups\/[^/]+$/, status: 500, body: 'Node is disconnected' });

		expect(error.message).toContain('Whether NiFi started again what it had stopped could not be read: Node is disconnected.');
		expect(ready.context.changes.lines()).toEqual([expect.stringContaining('Whether NiFi started again what it had stopped could not be read')]);
	});

	it('cancels a change that takes longer than five minutes, and says what NiFi left stopped', async () => {
		const { run, nifi, versions, context } = await setUp('1.28.0', { hangs: true });

		vi.useFakeTimers({ toFake: ['Date'] });
		const work = run('change_group_version', { group: 'Sales' });

		await vi.waitFor(() => expect(nifi.count('GET', /^\/versions\/update-requests\//)).toBeGreaterThan(0));
		vi.setSystemTime(Date.now() + 6 * 60_000);
		const what = 'It did not finish within 5 minutes, so it was cancelled. Group “Sales” has version 3 and is behind, a newer version is in the registry. 1 component that ran in the group before is stopped now.';

		await expect(work).rejects.toThrow(what);
		expect(versions.updates[0]).toMatchObject({ complete: false, deleted: true });
		expect(context.changes.lines()).toEqual([`Failed: Change version of group “Sales” from 3 to 5. ${what}`]);
	});

	it('records a version that changed although the change took too long and could not be cancelled', async () => {
		const { run, nifi, context } = await setUp('1.28.0', { hangs: true, applies: true });

		nifi.fail({ method: 'DELETE', path: /^\/versions\/update-requests\//, status: 403, body: 'Not allowed.' });
		vi.useFakeTimers({ toFake: ['Date'] });
		const work = run('change_group_version', { group: 'Sales' });

		await vi.waitFor(() => expect(nifi.count('GET', /^\/versions\/update-requests\//)).toBeGreaterThan(0));
		vi.setSystemTime(Date.now() + 6 * 60_000);
		expect(await work).toMatch(/^Done: Changed version of group “Sales” from 3 to 5\. It did not finish within 5 minutes\. NiFi could not cancel it: Not allowed\. It may still change the group\. 1 component that ran in the group before is stopped now\. It is now up to date\./);
		expect(context.changes.lines()).toHaveLength(1);
	});

	it.each([
		['and cancels it', null, 'NiFi could not say how the change went: Node disconnected. So it was cancelled.'],
		['and warns when it could not cancel it either', 'Not allowed.', 'NiFi could not say how the change went: Node disconnected. NiFi could not cancel it: Not allowed. It may still change the group.'],
	])('tells about a change that it lost track of, %s', async (_, refusal, what) => {
		const { run, nifi, context, ids } = await setUp();

		nifi.flow.updateProcessor(ids.splitId, { state: 'STOPPED' });
		nifi.fail({ method: 'GET', path: /^\/versions\/update-requests\//, status: 500, body: 'Node disconnected' });

		if (refusal) nifi.fail({ method: 'DELETE', path: /^\/versions\/update-requests\//, status: 403, body: refusal });

		await expect(run('change_group_version', { group: 'Sales' })).rejects.toThrow(what);
		const now = 'Group “Sales” has version 3 and is behind, a newer version is in the registry.';

		expect(context.changes.lines()).toEqual(refusal ? [`Failed: Change version of group “Sales” from 3 to 5. ${what} ${now}`] : []);
	});

	it('records a change whose answer got lost, because NiFi may have started it', async () => {
		const { run, nifi, context } = await setUp();

		nifi.fail({ method: 'POST', path: /^\/versions\/update-requests\//, reset: true });
		await expect(run('change_group_version', { group: 'Sales' })).rejects.toThrow('NiFi may have made this change all the same');
		expect(context.changes.lines()).toEqual([expect.stringMatching(/^Failed: Change version of group “Sales” from 3 to 5\. .*NiFi may have made this change all the same/)]);
	});

	it('records nothing when NiFi refuses the change', async () => {
		const { run, nifi, context } = await setUp();

		nifi.fail({ method: 'POST', path: /^\/versions\/update-requests\//, status: 409, body: 'Another request is changing this group.' });
		await expect(run('change_group_version', { group: 'Sales' })).rejects.toThrow('Another request is changing this group.');
		expect(context.changes.lines()).toEqual([]);
	});

	it('says when the finished request could not be removed', async () => {
		const { run, nifi } = await setUp();

		nifi.fail({ method: 'DELETE', path: /^\/versions\/update-requests\//, status: 403, body: 'Not allowed.' });
		expect(await run('change_group_version', { group: 'Sales' })).toBe('Done: Changed version of group “Sales” from 3 to 5. It is now up to date. NiFi could not remove the finished update request: Not allowed.');
	});

	it('shows the id in the change log when another group has the same name', async () => {
		const { run, nifi, context, ids } = await setUp();

		nifi.flow.addGroup({ name: 'Sales', y: 1200 });
		await run('change_group_version', { group: ids.salesId });
		expect(context.changes.lines()).toEqual([`Changed version of group “Sales” (id ${ids.salesId}) from 3 to 5.`]);
	});
});

describe('the version tools', () => {
	it('are registered, and only change_group_version changes NiFi', () => {
		expect(versionTools.map(tool => [tool.name, tool.changesNiFi])).toEqual([['list_versioned_groups', false], ['show_group_version', false], ['change_group_version', true]]);
		expect(versionTools.every(tool => toolNamed(tool.name) === tool)).toBe(true);
	});

	it('let the model change a version through the nifi tool, and only when changes are allowed', async () => {
		const versions = createFakeVersions();
		const nifi = await startFakeNiFiPlus(resources, { login: LOGIN, routes: [versions.routes] });

		addVersionedFlow(nifi, versions);
		const vllm = await startFakeVllm(resources, {
			turns: [
				{ calls: [{ name: 'show_group_version', arguments: { group: 'Sales' } }] },
				{ calls: [{ name: 'change_group_version', arguments: { group: 'Sales', version: 5 } }] },
				{ text: 'Sales now runs version 5.' },
				{ text: 'I cannot change it without allow_changes.' },
			],
		});
		const ai = await connectDirectly(resources, { VLLM_URL: vllm.url });
		const input = { nifi: `${nifi.url}/nifi`, user: LOGIN.username, password: LOGIN.password, request: 'Update Sales to version 5' };
		const answer = await ai.ask({ ...input, allow_changes: true });

		expect(answer).toEqual({ isError: false, text: 'Sales now runs version 5.\n\nChanges made in NiFi:\n- Changed version of group “Sales” from 3 to 5.' });
		expect(toolsOffered(vllm.requests[0])).toEqual(expect.arrayContaining(['list_versioned_groups', 'show_group_version', 'change_group_version']));
		expect(toolResults(vllm.requests[2])).toEqual([expect.stringContaining('Version 3, behind'), 'Done: Changed version of group “Sales” from 3 to 5. It is now up to date.']);

		expect((await ai.ask(input)).text).toBe('I cannot change it without allow_changes.\n\nNothing was changed in NiFi.');
		expect(toolsOffered(vllm.requests[3])).not.toContain('change_group_version');
		expect(toolsOffered(vllm.requests[3])).toContain('show_group_version');
	});
});
