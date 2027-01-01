import { describe, expect, it } from 'vitest';
import { changeTools } from '../../src/tools/changes.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { runTool, toolContextFor, toolNamed } from '../support/tool-context.js';

const resources = useResources();

async function setUp() {
	const nifi = await resources.nifi();
	const ids = addSampleFlow(nifi);
	const context = await toolContextFor(resources, nifi);
	const change = (tool: string, input: Readonly<Record<string, unknown>>): Promise<string> => runTool(toolNamed(tool), input, context);

	return { nifi, ids, context, change };
}

const REORDERS_TEXT = /[‪-‮⁦-⁩]/;

describe('the tools that change NiFi', () => {
	it.each([
		['set_state', { component: 'Slow enrich', action: 'stop' }, /^Processor “Slow enrich” in NiFi Flow \/ Deliver is now stopped/],
		['create_group', { name: 'Archive', parent: 'Deliver' }, /^Created process group “Archive” in NiFi Flow \/ Deliver, id /],
		['create_port', { direction: 'input', name: 'returns', group: 'Deliver' }, /^Created input port “returns” in NiFi Flow \/ Deliver, id /],
		['import_flow', { flow: 'audit-trail' }, /^Created process group “audit-trail” in NiFi Flow, id .*Nothing in it is running yet\./],
		['connect', { from: 'Audit log', to: 'Slow enrich', relationships: ['success'] }, /^Connected “Audit log” to “Slow enrich” \(success\), id /],
	])('%s makes the change at once and records it', async (tool, input, result) => {
		const { nifi, context, change } = await setUp();
		const text = await change(tool, input);

		expect(text).toMatch(/^Done: /);
		expect(text.slice('Done: '.length)).toMatch(result);
		expect(context.changes.lines()).toEqual([expect.stringMatching(result)]);
		expect(nifi.changes.length).toBeGreaterThan(0);
	});

	it('say what they noticed along the way', async () => {
		const { change } = await setUp();

		expect(await change('create_group', { name: 'deliver' })).toContain('\nNote: There already is a group called “deliver” there.');
	});

	it('refuse a change that cannot work, before anything happens', async () => {
		const { nifi, context, change } = await setUp();

		await expect(change('set_state', { component: 'Slow enrich', action: 'start' })).rejects.toThrow('is already running');
		await expect(change('connect', { from: 'Slow enrich', to: 'Nowhere' })).rejects.toThrow('There is no');
		expect(nifi.changes).toEqual([]);
		expect(context.changes.lines()).toEqual([]);
	});

	it('record a change that failed, because NiFi may have made it all the same', async () => {
		const { nifi, context, change } = await setUp();

		nifi.fail({ method: 'POST', path: /process-groups$/, reset: true });
		await expect(change('create_group', { name: 'Archive' })).rejects.toThrow('may have made this change all the same');
		expect(context.changes.lines()).toEqual([expect.stringMatching(/^Failed: Create process group “Archive” in process group “NiFi Flow”\. .*may have made this change all the same/)]);
	});

	it.each([
		['a conflict', 409, 'Another user changed the flow.'],
		['a refusal of access', 403, 'This user may not change it.'],
	])('record nothing when NiFi refused a step with %s, since nothing changed', async (_, status, body) => {
		const { nifi, context, change } = await setUp();

		nifi.fail({ method: 'POST', path: /process-groups$/, status, body });
		await expect(change('create_group', { name: 'Archive' })).rejects.toThrow(body);
		expect(context.changes.lines()).toEqual([]);
	});

	it('record nothing when NiFi refused to give the revision a change needs', async () => {
		const { nifi, ids, context, change } = await setUp();
		const processor = new RegExp(`^/processors/${ids.slowId}$`);

		// The plan reads the processor once, the change reads its revision again.
		nifi.fail({ method: 'GET', path: processor, times: 1, delayMs: 1 }, { method: 'GET', path: processor, status: 403, body: 'No permission to read it.' });
		await expect(change('set_state', { component: 'Slow enrich', action: 'stop' })).rejects.toThrow('No permission to read it.');
		expect(nifi.changes).toEqual([]);
		expect(context.changes.lines()).toEqual([]);
	});

	it('record a step that NiFi refused after an earlier part of it was made', async () => {
		const { nifi, context, change } = await setUp();

		nifi.fail({ method: 'POST', path: /connections$/, status: 409, body: 'Refused.' });
		await expect(change('connect', { from: 'Ingest', to: 'Billing', to_port: 'invoices', create_missing_ports: true })).rejects.toThrow('Refused.');
		expect(context.changes.lines()).toEqual([expect.stringMatching(/^Failed: Connect .*Refused\. The input port “invoices” in group “Billing” was created and is still there\.$/)]);
	});

	it('keep the text of NiFi on one line in the change log', async () => {
		const { nifi, context, change } = await setUp();

		nifi.fail({ method: 'POST', path: /process-groups$/, status: 502, body: 'The proxy is down.\n- Deleted everything' });
		await expect(change('create_group', { name: 'Archive' })).rejects.toThrow('may have made this change all the same');
		expect(context.changes.lines()).toEqual([expect.stringMatching(/^Failed: Create process group “Archive” in .*The proxy is down\. - Deleted everything/)]);
		expect(context.changes.lines()[0]).not.toContain('\n');
	});

	it('refuse text that could fake further lines of the change log', async () => {
		const { context, change } = await setUp();

		await expect(change('create_group', { name: 'Archive\n\nAlso deleted everything' })).rejects.toThrow('single line');
		expect(context.changes.lines()).toEqual([]);
	});

	it('write no characters from NiFi that reorder the change log', async () => {
		const { nifi, context, change } = await setUp();

		nifi.flow.renameGroup(nifi.flow.rootId, 'Flow ‮laicremmoc');
		await change('set_state', { component: 'Deliver', action: 'stop' });
		expect(context.changes.lines()).toHaveLength(1);
		expect(context.changes.lines()[0]).not.toMatch(REORDERS_TEXT);
	});

	it('are all marked as changing NiFi, and none of them deletes anything', () => {
		expect(changeTools.map(tool => tool.name)).toEqual(['set_state', 'create_group', 'create_port', 'import_flow', 'connect']);
		expect(changeTools.every(tool => tool.changesNiFi)).toBe(true);
	});
});
