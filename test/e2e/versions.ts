/**
 * Version control of the group imported by `building.ts` at version 1, while the setup has
 * published version 2 to the registry behind NiFi's back.
 */
import { expect, it } from 'vitest';
import { eventually } from '../../nifi-analyzer/test/e2e/own-group.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { ARCHIVE, IMPORTED } from './building.js';
import { flowOf, named, runningIn, versionOf, type Http } from './rest.js';
import type { Stage } from './stage.js';
import { dryRun } from './whole-call.js';

/** NiFi compares versioned groups with the registry about once a minute. */
const REGISTRY_SYNC_MS = 150_000;

async function groupsOf(http: Http, ownId: string): Promise<{ readonly archiveId: string; readonly importedId: string }> {
	const archive = named((await flowOf(http, ownId)).processGroups, ARCHIVE);

	return { archiveId: archive.id, importedId: named((await flowOf(http, archive.id)).processGroups, IMPORTED).id };
}

export function versionTests(stage: () => Stage): void {
	const resources = useResources('each');

	it('lists the imported group as behind, with the newest version', async () => {
		const { own, http, call, path } = stage();
		const { importedId } = await groupsOf(http, own.id);

		await eventually('NiFi has seen version 2', async () => (await versionOf(http, importedId)).state === 'STALE', REGISTRY_SYNC_MS);
		const { text } = await call('list_versioned_groups', { group: path() });

		expect(text).toMatch(/^1 process group under version control in “.*e2e /);
		expect(text).toContain(`${ARCHIVE} / ${IMPORTED}: flow “audit-trail” in bucket “shared-flows-`);
		expect(text).toContain(`of registry “${own.registryName}”, version 1, behind, a newer version is in the registry, newest 2 · id ${importedId}`);
	});

	it('shows the version of the group, its local changes and the versions in the registry', async () => {
		const { call, path } = stage();
		const { text } = await call('show_group_version', { group: path(ARCHIVE, IMPORTED) });

		expect(text).toContain('Version 1, behind, a newer version is in the registry.');
		expect(text).toContain('## Local changes\nNone: the group is as version 1 in the registry.');
		expect(text).toMatch(/## Versions in the registry, newest first\n- 2, \d{4}-\d\d-\d\d \d\d:\d\d UTC, by anonymous: Second version\n- 1 \(current\), .* by anonymous: First version/);
	});

	it('changes the group to version 2, and NiFi starts again what ran', async () => {
		const { own, http, call, path } = stage();
		const { archiveId, importedId } = await groupsOf(http, own.id);
		const started = await call('set_state', { component: path(ARCHIVE, IMPORTED), action: 'start' });

		expect(started.text).toMatch(/^Done: Started 2 components in process group “Audit of orders”/);
		expect(await runningIn(http, importedId)).toBe(2);
		// What runs in a group inside counts for the group around it too.
		expect(await runningIn(http, archiveId)).toBe(2);

		const { text, changes } = await call('change_group_version', { group: path(ARCHIVE, IMPORTED), version: 2 });

		expect(text).toBe(`Done: Changed version of group “${IMPORTED}” from 1 to 2. It is now up to date.`);
		expect(changes).toEqual([`Changed version of group “${IMPORTED}” from 1 to 2.`]);
		const control = await versionOf(http, importedId);

		expect({ version: String(control.version), state: control.state }).toEqual({ version: '2', state: 'UP_TO_DATE' });
		const [processor] = (await flowOf(http, importedId)).processors;
		const { data: logEvent } = await http.get(`/processors/${processor?.id}`);

		expect(logEvent.component).toMatchObject({ name: 'Log event', state: 'RUNNING', config: { comments: 'Second version' } });
		expect(await runningIn(http, importedId)).toBe(2);
	});

	it('refuses to change version and stop a processor in that group in one plan', async () => {
		const current = stage();
		const { own, http, path } = current;
		const { importedId } = await groupsOf(http, own.id);
		const { answer } = await dryRun(resources, current, `Change ${IMPORTED} to version 1 and stop Log event`, [
			{ name: 'change_group_version', arguments: { group: path(ARCHIVE, IMPORTED), version: 1 } },
			{ name: 'set_state', arguments: { component: path(ARCHIVE, IMPORTED, 'Log event'), action: 'stop' } },
		]);

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain('Two steps would change the same thing.');
		expect(answer.text).not.toContain('plan_id');
		expect(String((await versionOf(http, importedId)).version)).toBe('2');
		expect(await runningIn(http, importedId)).toBe(2);
	});

	it('refuses to change a group that was changed by hand', async () => {
		const { own, http, refusal, path } = stage();
		const { importedId } = await groupsOf(http, own.id);

		await http.post(`/process-groups/${importedId}/labels`, {
			revision: { version: 0 }, component: { label: 'Changed by hand', position: { x: 400, y: 0 }, width: 150, height: 150 },
		});
		const { text, changes } = await refusal('change_group_version', { group: path(ARCHIVE, IMPORTED), version: 1 });

		expect(text).toMatch(/^Group “Audit of orders” has 1 local change in 1 component that are not in the registry\. They must be committed or reverted in NiFi first/);
		expect(changes).toEqual([]);
		expect(String((await versionOf(http, importedId)).version)).toBe('2');
	});
}
