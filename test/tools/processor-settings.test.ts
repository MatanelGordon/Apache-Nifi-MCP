import { NiFiError, type NiFiClient, type RequestOptions } from 'nifi-analyzer';
import { describe, expect, it } from 'vitest';
import { preview, replay, startPlan } from '../../src/agent/plans.js';
import type { AgentTool } from '../../src/agent/tool.js';
import { ChangeError, singleLine } from '../../src/changes/resolve.js';
import type { Timing } from '../../src/nifi/processor-config.js';
import { createProcessorSettingsTools, processorSettingsTools } from '../../src/tools/processor-settings.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { failureOf, LOGIN } from '../../nifi-analyzer/test/support/client.js';
import type { FakeProcessor } from '../../nifi-analyzer/test/support/fake-flow.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { ENRICH, MASK, SECRET, startFakeProcessorNiFi, type ProcessorConfigOptions } from '../support/fake-processor-config.js';
import { toolResults, toolsOffered } from '../support/fake-vllm.js';
import { setUpCall } from '../support/nifi-call.js';
import { runTool, toolContextFor, toolNamed } from '../support/tool-context.js';

const resources = useResources();
const FAST: Timing = { stopMs: 200, startMs: 200, checkMs: 200, pollMs: 5 };
const [SHOW, UPDATE] = createProcessorSettingsTools(FAST) as [AgentTool, AgentTool];
const WHERE = 'processor “Enrich” in NiFi Flow / Deliver';
const THE = 'Processor “Enrich” in NiFi Flow / Deliver';
const REORDERS_TEXT = /[‪-‮⁦-⁩]/;

type Options = ProcessorConfigOptions & { readonly processor?: Partial<FakeProcessor> };

async function setUp(options: Options = {}) {
	const nifi = await startFakeProcessorNiFi(resources, options);
	const ids = addSampleFlow(nifi);
	const { id } = nifi.flow.addProcessor({ ...ENRICH, groupId: ids.deliverId, ...options.processor });
	const context = await toolContextFor(resources, nifi);
	const now = (): FakeProcessor => nifi.flow.find(nifi.flow.processors, id, 'processor');
	const show = (args: Readonly<Record<string, unknown>> = {}): Promise<string> => runTool(SHOW, { processor: 'Enrich', ...args }, context);
	const change = (args: Readonly<Record<string, unknown>>): Promise<string> => runTool(UPDATE, { processor: 'Enrich', ...args }, context);

	return { nifi, ids, id, context, now, show, change, lines: () => context.changes.lines() };
}

/** Changes every answer about the processor, as a NiFi that does not cooperate would. */
function tampered(client: NiFiClient, answer: (body: Record<string, unknown>) => Record<string, unknown>): NiFiClient {
	return { ...client, get: async <T>(path: string, options?: RequestOptions) => answer(await client.get(path, options)) as T };
}

describe('the processor settings tools', () => {
	it('refuses to overwrite a property edited after the dry run', async () => {
		const { nifi, id, context } = await setUp();
		const draft = startPlan();
		const scope = { mode: 'named', request: 'Set Batch Size on Enrich to 20' } as const;

		await preview(draft, UPDATE, { processor: 'Enrich', properties: { 'Batch Size': '20' } }, context, scope);
		nifi.flow.updateProcessor(id, { config: { ...ENRICH.config, properties: { 'Batch Size': '30' } } });
		await expect(replay(draft.calls, [UPDATE], context, scope)).rejects.toThrow('no longer matches');
		expect(nifi.changes).toEqual([]);
	});

	it('uses the checked revision even if another edit slips in just before the write', async () => {
		const { nifi, id, context, now } = await setUp();
		const change = await UPDATE.prepare?.({ processor: 'Enrich', comments: 'planned' }, context);

		if (!change || typeof change === 'string') throw new Error('Expected a change.');

		nifi.flow.updateProcessor(id, { config: { comments: 'another edit' } });
		await expect(change.run()).rejects.toThrow();
		expect(now().config.comments).toBe('another edit');
	});

	it.each([400, 502])('hides a sensitive property echoed by NiFi on HTTP %i during confirmation', async status => {
		const { nifi, context, lines } = await setUp();
		const draft = startPlan();
		const scope = { mode: 'named', request: 'Set the password on Enrich' } as const;
		const value = 'private-test-value';

		await preview(draft, UPDATE, { processor: 'Enrich', properties: { Password: value } }, context, scope);
		nifi.fail({ method: 'PUT', path: /^\/processors\//, status, body: `Rejected password ${value}` });
		const error = await failureOf(replay(draft.calls, [UPDATE], context, scope));

		expect(error.message).toContain('Plan stopped at step 1');
		expect([error.message, ...lines()].join(' ')).not.toContain(value);
	});

	it('stops confirmation if NiFi accepted only part of the processor settings', async () => {
		const { context, lines } = await setUp({ afterUpdate: p => ({ config: { ...p.config, concurrentlySchedulableTaskCount: 1 } }) });
		const draft = startPlan();
		const scope = { mode: 'named', request: 'Set Batch Size and tasks on Enrich' } as const;

		await preview(draft, UPDATE, { processor: 'Enrich', properties: { 'Batch Size': '5' }, concurrent_tasks: 4 }, context, scope);
		await expect(replay(draft.calls, [UPDATE], context, scope)).rejects.toThrow('Not confirmed');
		expect(lines()).toEqual([`Changed ${WHERE}: “Batch Size” to “5”.`]);
	});

	it('shows the full proposed property and literal whitespace on one line', async () => {
		const { context } = await setUp();
		const value = `${'x'.repeat(220)  }\nend`;
		const change = await UPDATE.prepare?.({ processor: 'Enrich', properties: { 'Remote URL': value }, comments: 'a  b\u202E' }, context);

		if (!change || typeof change === 'string') throw new Error('Expected a change.');

		const summary = singleLine(change.summary);

		expect(summary).toContain(JSON.stringify(value));
		expect(summary).toContain(String.raw`comments to "a \u0020b\u202e"`);
	});

	it('previews settings without stopping the processor or showing a secret', async () => {
		const { nifi, context } = await setUp({ processor: { state: 'RUNNING' } });
		const prepared = await UPDATE.prepare?.({ processor: 'Enrich', properties: { Password: 'another secret' }, concurrent_tasks: 4 }, context);

		expect(prepared).toMatchObject({ summary: expect.stringContaining('“Password” set, concurrent tasks 1 → 4. Stop it first') });
		expect(JSON.stringify(prepared)).not.toContain('another secret');
		expect(nifi.requests.every(request => request.method === 'GET')).toBe(true);
	});

	it('are registered: show_processor_settings only reads, update_processor_settings changes NiFi', () => {
		expect(processorSettingsTools.map(tool => [tool.name, tool.changesNiFi])).toEqual([['show_processor_settings', false], ['update_processor_settings', true]]);
		expect(toolNamed('update_processor_settings')).toBe(processorSettingsTools[1]);
	});
});

describe('show_processor_settings', () => {
	it.each([1, 2] as const)('shows every setting on NiFi %i, and only whether a sensitive value is set', async major => {
		const { show } = await setUp({ major });
		const text = await show({ processor: 'Deliver / Enrich' });
		const version = major === 2 ? '2.2.0' : '1.28.0';

		for (const line of [
			`# Enrich\n${WHERE} · id `,
			`Type: org.apache.nifi.processors.standard.InvokeHTTP, version ${version} (org.apache.nifi:nifi-standard-nar)`,
			'State: stopped',
			'Scheduling: TIMER_DRIVEN every “5 sec”, 1 concurrent task, execution node ALL. Possible strategies: TIMER_DRIVEN, CRON_DRIVEN',
			'Run duration 0 ms, penalty duration “30 sec”, yield duration “1 sec”, bulletin level WARN',
			'Relationships: “success”, “failure” (auto-terminated)',
			'Retry: 3 times on “failure”, PENALIZE_FLOWFILE, at most “10 mins” between tries',
			'It accepts properties of its own (dynamic properties): give update_processor_settings a new name to add one.',
			'- “HTTP Method” (name “http-method”): “GET” · default “GET” · allowed: “GET”, “POST” · required',
			'- “Remote URL”: “http://enrich.example” · required',
			'- “Password” (name “password”): set · sensitive',
			'- “x-trace”: “on” · its own',
		]) expect(text).toContain(line);

		expect(text).not.toContain(SECRET);
		expect(text).not.toContain(MASK);
	});

	it('shows problems, threads, limits of the type, and what NiFi does not say', async () => {
		const { nifi, context } = await setUp({ major: 1, types: { 'com.example.Lonely': { dynamicProperties: false, parallel: false, batching: false, eventDriven: true, primaryNodeOnly: true } } });
		const lonely = nifi.flow.addProcessor({ name: 'Lonely', type: 'com.example.Lonely', validationErrors: ['Line one\nline two'], config: { comments: 'Keep\nme', bulletinLevel: 'ERROR' } });
		const custom = nifi.flow.addProcessor({ name: 'Custom', type: 'com.example.Custom', state: 'RUNNING', snapshot: { activeThreadCount: 2 } });

		expect(await runTool(SHOW, { processor: lonely.id }, context)).toMatch(/Problems:\n- Line one line two\n[^]*1 concurrent task \(it allows only 1\), execution node ALL \(it runs on the primary node only\)\. Possible strategies: TIMER_DRIVEN, CRON_DRIVEN, EVENT_DRIVEN\nRun duration 0 ms \(not supported\)[^]*bulletin level ERROR\nRelationships: “success”\nComments: Keep me\nIt accepts no properties of its own \(dynamic properties\)\.\nIt has no properties\.$/);
		nifi.flow.updateProcessor(custom.id, { config: { properties: { service: 'id-1' }, descriptors: { service: { name: 'service', displayName: 'Service', allowableValues: Array.from({ length: 31 }, (_, i) => ({ allowableValue: { value: `id-${i + 1}`, displayName: `Pool ${i + 1}` } })) } } } });
		const text = await runTool(SHOW, { processor: custom.id }, context);

		expect(text).toContain('- “Service” (name “service”): “id-1” · allowed: “Pool 1” = “id-1”, “Pool 2” = “id-2”,');
		expect(text).toContain('“Pool 30” = “id-30”, and 1 more');
		expect(text).toContain('State: running, 2 active threads');
		expect(text).toContain('NiFi does not say whether it accepts properties of its own.');
		// The manifest is read once per sign-in, so a refusal shows with a new one.
		const fresh = await setUp({ major: 1 });

		fresh.nifi.fail({ path: /runtime-manifest/, status: 403, body: 'Not allowed to read the manifest' });
		expect(await runTool(SHOW, { processor: fresh.ids.slowId }, fresh.context)).toContain('Whether it accepts properties of its own could not be read: Not allowed to read the manifest');
	});
});

describe('update_processor_settings', () => {
	it('changes a stopped processor, reads it back, and records one line', async () => {
		const { nifi, id, now, change, lines } = await setUp();
		const text = await change({ properties: { 'http method': 'post', 'Batch Size': '100' }, concurrent_tasks: 4, scheduling_period: '10 sec', auto_terminate: ['success'] });
		const line = `Changed ${WHERE}: “HTTP Method” to “POST”, “Batch Size” to “100”, concurrent tasks 1 → 4, run schedule 5 sec → 10 sec, “success” auto-terminated, “failure” no longer auto-terminated.`;

		expect(lines()).toEqual([line]);
		expect(text).toBe(`${line}\nIt was not running and stays so.`);
		expect(now()).toMatchObject({ state: 'STOPPED', config: { properties: { 'http-method': 'POST', 'Batch Size': '100' }, concurrentlySchedulableTaskCount: 4, schedulingPeriod: '10 sec' } });
		expect(now().relationships).toEqual([{ name: 'success', autoTerminate: true }, { name: 'failure', autoTerminate: false, retry: true }]);
		expect(nifi.changes).toEqual([`PUT /processors/${id}`]);
	});

	it('stops a running processor, changes it and starts it again', async () => {
		const { nifi, id, now, change, lines } = await setUp({ processor: { state: 'RUNNING', readsUntilIdle: 2 } });
		const text = await change({ penalty_duration: '1 min', yield_duration: '2 sec', bulletin_level: 'ERROR', execution_node: 'PRIMARY', run_duration_ms: 25, comments: 'Tuned', auto_terminate: ['failure', 'SUCCESS'] });

		expect(lines()).toEqual([`Changed ${WHERE}: execution node ALL → PRIMARY, run duration 0 ms → 25 ms, penalty duration 30 sec → 1 min, yield duration 1 sec → 2 sec, bulletin level WARN → ERROR, comments to “Tuned”, “success” auto-terminated; stopped and started again.`]);
		expect(now().relationships.map(r => r.autoTerminate)).toEqual([true, true]);
		expect(text).toMatch(/It was stopped for the change and runs again\.$/);
		expect(now().state).toBe('RUNNING');
		expect(nifi.changes).toEqual([`PUT /processors/${id}/run-status`, `PUT /processors/${id}`, `PUT /processors/${id}/run-status`]);
	});

	it.each([1, 2] as const)('adds a property of its own on NiFi %i only where the type accepts those', async major => {
		const { nifi, ids, context, now, change, lines } = await setUp({ major });

		await change({ properties: { 'x-new': 'yes', 'x-trace': null, 'Batch Size': null } });
		expect(lines()).toEqual([`Changed ${WHERE}: “x-new” to “yes”, “x-trace” removed, “Batch Size” back to its default.`]);
		expect(now().config.properties).toMatchObject({ 'x-new': 'yes', 'Batch Size': null });
		const error = await failureOf(runTool(UPDATE, { processor: ids.auditId, properties: { 'x-new': 'yes' } }, context));

		expect(error.message).toBe('Processor “Audit log” in NiFi Flow / Deliver has no property “x-new”, and it accepts no properties of its own. It has no properties.');
		expect(nifi.count('PUT', new RegExp(ids.auditId))).toBe(0);
	});

	it('never shows or records a sensitive value, and never sends the mask', async () => {
		const { now, change, lines, nifi } = await setUp();
		const secret = 'a-new-secret-value';

		expect(await change({ properties: { Password: secret } })).not.toContain(secret);
		expect(now().config.properties).toMatchObject({ password: secret });
		await change({ properties: { password: null } });
		expect(lines()).toEqual([`Changed ${WHERE}: “Password” set.`, `Changed ${WHERE}: “Password” emptied.`]);
		const before = nifi.changes.length;

		await expect(change({ properties: { Password: MASK } })).rejects.toThrow('“********” is how NiFi hides a secret value');
		expect(nifi.changes.length).toBe(before);
		expect(JSON.stringify([lines(), nifi.requests.filter(r => r.method === 'GET')])).not.toContain(secret);
	});

	it('keeps a sensitive value out of a refusal, and out of the log when NiFi makes a new property sensitive', async () => {
		const { nifi, context, change, lines } = await setUp({ afterUpdate: p => ({ config: { ...p.config, descriptors: { ...(p.config.descriptors as object), 'x-key': { name: 'x-key', dynamic: true, sensitive: true } } } }) });
		const { id } = nifi.flow.addProcessor({ name: 'Picky', config: { properties: { mode: 'a' }, descriptors: { mode: { name: 'mode', sensitive: true, allowableValues: [{ allowableValue: { value: 'a', displayName: 'A' } }] } } } });

		expect((await failureOf(runTool(UPDATE, { processor: id, properties: { mode: 'secret-b' } }, context))).message).toBe('The value given is not allowed for “mode”. Allowed: “A” = “a”.');
		expect(await change({ properties: { 'x-key': 'k-secret' } })).not.toContain('k-secret');
		expect(lines()).toEqual([`Changed ${WHERE}: “x-key” set.`]);
	});

	it('takes a parameter as run schedule, and durations as NiFi writes them', async () => {
		const { change, lines } = await setUp();

		await change({ scheduling_period: '#{rate}', penalty_duration: '.5 hrs', yield_duration: '250ms' });
		expect(lines()).toEqual([`Changed ${WHERE}: run schedule 5 sec → #{rate}, penalty duration 30 sec → .5 hrs, yield duration 1 sec → 250ms.`]);
	});

	it.each([
		['nothing to change', {}, 'Give at least one setting to change'],
		['a value that is not allowed', { properties: { 'HTTP Method': 'BREW' } }, '“BREW” is not allowed for “HTTP Method”. Allowed: “GET”, “POST”.'],
		['a name that fits two properties', { properties: { 'BATCH SIZE': '1' } }, '“BATCH SIZE” fits several properties: “Batch Size”, “batch size”. Use the exact name.'],
		['a name given twice', { properties: { 'HTTP Method': 'GET', 'http-method': 'POST' } }, '“HTTP Method” is named twice'],
		['a property that is not there to remove', { properties: { nope: null } }, `${THE} has no property “nope” to remove.`],
		['a required property without a default', { properties: { 'Remote URL': null } }, '“Remote URL” is required, so NiFi keeps its value. Give a new value instead.'],
		['a required property, even with a default', { properties: { 'HTTP Method': null } }, '“HTTP Method” is required, so NiFi keeps its value. Give a new value instead, such as its default “GET”.'],
		['a relationship a connection takes on', { auto_terminate: ['success', 'failure'] }, `${THE} has a connection for “success”, so NiFi cannot auto-terminate it. Remove the connection first, or leave it out of auto_terminate.`],
		['a duration NiFi does not read', { yield_duration: '5 SEC' }, 'with the unit in lower case'],
		['a relationship that does not exist', { auto_terminate: ['retry'] }, `${THE} has no relationship “retry”. It has: “success”, “failure”.`],
		['event-driven scheduling on NiFi 2', { scheduling_strategy: 'EVENT_DRIVEN' }, 'It can only be scheduled TIMER_DRIVEN or CRON_DRIVEN.'],
		['cron without a cron expression', { scheduling_strategy: 'CRON_DRIVEN' }, 'A CRON_DRIVEN processor needs a Quartz cron expression as scheduling_period, such as “0 0 * * * ?”, not “5 sec”.'],
		['a timer without a duration', { scheduling_period: 'every day' }, 'A TIMER_DRIVEN processor needs a duration as scheduling_period, such as “5 sec”, not “every day”.'],
	])('refuses %s, before it changes anything', async (_, args, message) => {
		const config = { ...ENRICH.config, properties: { ...(ENRICH.config?.properties as object), 'http-method': 'POST' }, descriptors: { ...(ENRICH.config?.descriptors as object), 'batch size': { name: 'batch size', dynamic: true } } };
		const { nifi, ids, id, change, lines } = await setUp({ major: 2, processor: { config } });

		nifi.flow.addConnection({ sourceId: id, destinationId: ids.auditId, relationships: ['success'] });
		expect((await failureOf(change(args))).message).toContain(message);
		expect(nifi.changes).toEqual([]);
		expect(lines()).toEqual([]);
	});

	it('refuses what the type of a processor does not allow, before it changes anything', async () => {
		const { nifi, context, lines } = await setUp({ types: { 'com.example.Lonely': { dynamicProperties: false, parallel: false, batching: false, eventDriven: false, primaryNodeOnly: true } } });
		const { id } = nifi.flow.addProcessor({ name: 'Lonely', type: 'com.example.Lonely', config: { properties: { a: '1' }, descriptors: { a: { name: 'a' } } } });
		const custom = nifi.flow.addProcessor({ name: 'Custom', type: 'com.example.Custom' });
		const refusal = async (processor: string, args: object) => (await failureOf(runTool(UPDATE, { processor, ...args }, context))).message;

		expect(await refusal(id, { concurrent_tasks: 2 })).toBe('Processor “Lonely” in NiFi Flow runs one task at a time: NiFi allows only 1 concurrent task for it.');
		expect(await refusal(id, { execution_node: 'ALL' })).toBe('Processor “Lonely” in NiFi Flow runs on the primary node only.');
		expect(await refusal(id, { run_duration_ms: 50 })).toBe('Processor “Lonely” in NiFi Flow has no run duration.');
		expect(await refusal(id, { scheduling_strategy: 'EVENT_DRIVEN' })).toContain('It can only be scheduled TIMER_DRIVEN or CRON_DRIVEN.');
		expect(await refusal(id, { properties: { b: '2' } })).toBe('Processor “Lonely” in NiFi Flow has no property “b”, and it accepts no properties of its own. Its properties: “a”.');
		expect(await refusal(custom.id, { properties: { b: '2' } })).toContain('and NiFi does not say whether it accepts properties of its own');
		const blocked = { ...context, client: tampered(context.client, body => ({ ...body, permissions: { canRead: true, canWrite: false } })) };

		expect((await failureOf(runTool(UPDATE, { processor: id, comments: 'x' }, blocked))).message).toBe('This NiFi user may not change processor “Lonely” in NiFi Flow.');
		expect(nifi.changes).toEqual([]);
		expect(lines()).toEqual([]);
	});

	it('changes nothing when every setting already is as asked', async () => {
		const { nifi, change, lines } = await setUp({ major: 1 });

		expect(await change({ properties: { 'HTTP Method': 'GET', 'x-trace': 'on' }, concurrent_tasks: 1, scheduling_strategy: 'TIMER_DRIVEN', auto_terminate: ['failure'] }))
			.toBe(`Nothing to change: ${WHERE} already has these settings.`);
		expect(nifi.changes).toEqual([]);
		expect(lines()).toEqual([]);
	});

	it('writes names from NiFi on one line, without characters that reorder the change log', async () => {
		const { nifi, context, lines } = await setUp();
		const { id } = nifi.flow.addProcessor({ name: 'Odd\n- Deleted everything ‮', config: { properties: { p: '1' }, descriptors: { p: { name: 'p', displayName: 'Line\nbreak ⁦' } } } });

		await runTool(UPDATE, { processor: id, properties: { p: '2\nthree' } }, context);
		expect(lines()).toHaveLength(1);
		expect(lines()[0]).not.toMatch(/\n/);
		expect(lines()[0]).not.toMatch(REORDERS_TEXT);
		expect(lines()[0]).toContain('“Line break” to “2 three”');
	});
});

describe('update_processor_settings when NiFi does not simply do it', () => {
	it('changes nothing while the threads of a stopped processor do not end, and starts it again', async () => {
		const { context, now, lines } = await setUp({ processor: { state: 'RUNNING', readsUntilIdle: 2 } });
		const [, quick] = createProcessorSettingsTools({ ...FAST, stopMs: 0 }) as [AgentTool, AgentTool];
		const error = await failureOf(runTool(quick, { processor: 'Enrich', comments: 'x' }, context));

		expect(error).toBeInstanceOf(ChangeError);
		expect(error.message).toBe(`Nothing was changed: 1 thread of ${WHERE} was still active 1 second after it was stopped. Try again when it is less busy.\nIt was stopped for the change and runs again.`);
		expect(lines()).toEqual([]);
		expect(now().state).toBe('RUNNING');
		expect(now().config.comments).toBeUndefined();
	});

	it('records that a busy processor could not be started again', async () => {
		const { context, now, lines } = await setUp({ processor: { state: 'RUNNING', readsUntilIdle: 10_000 } });
		const [, quick] = createProcessorSettingsTools({ ...FAST, stopMs: 20 }) as [AgentTool, AgentTool];

		expect((await failureOf(runTool(quick, { processor: 'Enrich', comments: 'x' }, context))).message).toMatch(/could not be started again: .*cannot be started because it is not stopped/);
		expect(lines()).toEqual([`Stopped ${WHERE} to change its settings, but nothing changed and it could not be started again.`]);
		expect(now().state).toBe('STOPPED');
	});

	it('leaves a processor stopped that is invalid after the change, and says why', async () => {
		const problem = "'Batch Size' is invalid because it must be a number";
		const { now, change, lines } = await setUp({ processor: { state: 'RUNNING' }, afterUpdate: () => ({ validationErrors: [problem] }) });

		expect(await change({ properties: { 'Batch Size': 'many' } })).toContain(`It was stopped for the change and stays stopped, because it is now invalid:\n- ${problem}`);
		expect(lines()).toEqual([`Changed ${WHERE}: “Batch Size” to “many”; stopped, and left stopped because it is now invalid.`]);
		expect(now().state).toBe('STOPPED');
	});

	it('says that a stopped processor is invalid after the change', async () => {
		const { change } = await setUp({ afterUpdate: () => ({ validationErrors: ['Broken'] }) });

		expect(await change({ comments: 'x' })).toBe(`Changed ${WHERE}: comments to “x”.\nIt was not running and stays so. It is invalid now:\n- Broken`);
	});

	it('records only what NiFi took, and says what it did not', async () => {
		const { change, lines } = await setUp({ afterUpdate: processor => ({ config: { ...processor.config, concurrentlySchedulableTaskCount: 1 } }) });

		expect(await change({ properties: { 'Batch Size': '5' }, concurrent_tasks: 4 })).toContain('Not confirmed:\n- concurrent tasks 1 → 4: it shows 1');
		expect(lines()).toEqual([`Changed ${WHERE}: “Batch Size” to “5”.`]);
	});

	it('records nothing when none of the change shows', async () => {
		const { nifi, change, lines } = await setUp();

		nifi.fail({ method: 'PUT', path: /^\/processors\/[^/]+$/, status: 200, contentType: 'application/json', body: '{}' });
		expect((await failureOf(change({ comments: 'x', properties: { 'Batch Size': '3' } }))).message)
			.toBe('NiFi accepted the change, but none of it shows:\n- “Batch Size” to “3”: it shows “10”\n- comments to “x”: it shows “”\nIt was not running and stays so.');
		expect(lines()).toEqual([]);
	});

	it('records that a processor stays stopped when nothing changed and it is invalid', async () => {
		const { change, lines } = await setUp({ processor: { state: 'RUNNING' }, afterUpdate: processor => ({ config: ENRICH.config ?? {}, validationErrors: ['Broken'], relationships: processor.relationships }) });

		await expect(change({ properties: { 'Batch Size': '7' } })).rejects.toThrow('none of it shows');
		expect(lines()).toEqual([`Stopped ${WHERE} to change its settings, but nothing changed and it stays stopped because it is invalid.`]);
	});

	it('passes on NiFi’s refusal and starts the processor again', async () => {
		const { nifi, now, change, lines } = await setUp({ processor: { state: 'RUNNING' } });

		nifi.fail({ method: 'PUT', path: /^\/processors\/[^/]+$/, status: 400, body: 'Penalty Duration is not valid', times: 1 });
		expect((await failureOf(change({ penalty_duration: '9 weeks' }))).message).toBe('NiFi did not make the change: Penalty Duration is not valid\nIt was stopped for the change and runs again.');
		expect(lines()).toEqual([]);
		expect(now().state).toBe('RUNNING');
	});

	it('changes nothing when NiFi refuses to stop the processor', async () => {
		const { nifi, now, change, lines } = await setUp({ processor: { state: 'RUNNING' } });

		nifi.fail({ method: 'PUT', path: /run-status$/, status: 409, body: 'Not now', times: 1 });
		expect((await failureOf(change({ comments: 'x' }))).message).toBe(`NiFi did not stop ${WHERE}, so nothing was changed: Not now`);
		expect(lines()).toEqual([]);
		expect(now().state).toBe('RUNNING');
	});

	it('says that NiFi starts a processor once it is valid, when it was waiting for that', async () => {
		const { context, lines } = await setUp();
		const waiting = { ...context, client: tampered(context.client, body => ({ ...body, component: { ...body.component as object, physicalState: 'STARTING' } })) };

		expect(await runTool(SHOW, { processor: 'Enrich' }, waiting)).toContain('State: stopped, and NiFi starts it once it is valid');
		expect(await runTool(UPDATE, { processor: 'Enrich', comments: 'x' }, waiting)).toBe(`Changed ${WHERE}: comments to “x”; NiFi starts it once it is valid, as it was waiting to.\nIt was waiting to start once it is valid, so NiFi starts it as soon as it is.`);
		expect(lines()).toHaveLength(1);
	});

	it('lists what did not take, for every kind of setting', async () => {
		const { nifi, context } = await setUp();
		const { id } = nifi.flow.addProcessor({
			name: 'Kinds', relationships: [{ name: 'success' }, { name: 'failure', autoTerminate: true }],
			config: { comments: 'Old', properties: { mine: 'on', token: null, key: 'k' }, descriptors: { mine: { name: 'mine', dynamic: true }, token: { name: 'token', sensitive: true }, key: { name: 'key', sensitive: true } } },
		});

		nifi.fail({ method: 'PUT', path: /^\/processors\/[^/]+$/, status: 200, contentType: 'application/json', body: '{}' });
		const message = (await failureOf(runTool(UPDATE, { processor: id, comments: '', auto_terminate: ['success'], properties: { mine: null, token: 't', key: null, added: 'a' } }, context))).message;

		for (const line of [
			'- “mine” removed: it shows “on”', '- “token” set: it shows not set', '- “key” emptied: it shows set', '- “added” to “a”: it shows no value',
			'- comments removed: it shows “Old”', '- “success” auto-terminated: it shows not auto-terminated', '- “failure” no longer auto-terminated: it shows auto-terminated',
		]) expect(message).toContain(line);
	});

	it('records a change NiFi made although its answer was lost', async () => {
		const { context, now, lines } = await setUp();
		const lost = {
			...context,
			client: {
				...context.client,
				put: async <T>(path: string, body: unknown, options?: RequestOptions): Promise<T> => {
					await context.client.put<T>(path, body, options);
					throw new NiFiError('timeout', 'NiFi did not answer in time.');
				},
			},
		};
		const text = await runTool(UPDATE, { processor: 'Enrich', comments: 'Late', properties: { Password: 'new-secret' } }, lost);

		expect(text).toContain('Not confirmed:\n- “Password” set: it shows set, as before, and NiFi hides which value');
		expect(text).toContain('NiFi answered with an error all the same: NiFi did not answer in time. NiFi may have made this change all the same.');
		expect(lines()).toEqual([`Changed ${WHERE}: comments to “Late”.`]);
		expect(now().config.comments).toBe('Late');
	});

	it('records nothing when NiFi’s answer got lost and the change does not show, unless a secret may have changed', async () => {
		const { context, lines } = await setUp();
		const lost = { ...context, client: { ...context.client, put: async (): Promise<never> => { throw new NiFiError('timeout', 'NiFi did not answer in time.'); } } };
		const why = 'What NiFi shows now does not confirm the change, and NiFi answered with an error: NiFi did not answer in time. NiFi may have made this change all the same.';

		expect((await failureOf(runTool(UPDATE, { processor: 'Enrich', comments: 'x' }, lost))).message).toContain(`${why} Look in NiFi before you repeat it.\n- comments to “x”: it shows “”\nIt was not running and stays so.`);
		expect(lines()).toEqual([]);
		expect((await failureOf(runTool(UPDATE, { processor: 'Enrich', properties: { Password: 'again' } }, lost))).message).toContain('- “Password” set: it shows set, as before, and NiFi hides which value');
		expect(lines()).toEqual([`Failed: change of ${WHERE}. NiFi did not answer in time. NiFi may have made this change all the same. Look in NiFi before you repeat it.`]);
	});

	it('refuses a new property whose name would look different in the change log', async () => {
		const { nifi, change, lines } = await setUp();

		for (const key of ['x\u200Btrace', 'say “hi”']) await expect(change({ properties: { [key]: '1' } })).rejects.toThrow('must not contain invisible characters or curly double quotes');

		expect(nifi.changes).toEqual([]);
		expect(lines()).toEqual([]);
	});

	it('records a change it cannot confirm, because NiFi may have made it', async () => {
		const { context, lines } = await setUp();
		let isSent = false;
		const blind = {
			...context,
			client: {
				...context.client,
				get: async <T>(path: string, options?: RequestOptions): Promise<T> => {
					if (isSent) throw new NiFiError('unreachable', 'NiFi went away.');

					return context.client.get<T>(path, options);
				},
				put: async <T>(path: string, body: unknown, options?: RequestOptions): Promise<T> => {
					await context.client.put<T>(path, body, options);
					isSent = true;
					throw new NiFiError('timeout', 'NiFi did not answer in time.');
				},
			},
		};
		const lost = 'NiFi did not answer in time. NiFi may have made this change all the same. Look in NiFi before you repeat it.';

		expect((await failureOf(runTool(UPDATE, { processor: 'Enrich', comments: 'x' }, blind))).message)
			.toBe(`It is not known whether ${WHERE} changed, so look in NiFi before you try again: ${lost} It was not running and stays so.`);
		expect(lines()).toEqual([`Failed: change of ${WHERE}. ${lost}`]);
	});
});

describe('the model', () => {
	it('changes a processor through the nifi tool, and the server lists the change', async () => {
		const { vllm, ai, inputFor } = await setUpCall(resources, {}, [
			{ calls: [{ name: 'show_processor_settings', arguments: { processor: 'Enrich' } }] },
			{ calls: [{ name: 'update_processor_settings', arguments: { processor: 'Enrich', properties: { 'Batch Size': '100' }, concurrent_tasks: 4 } }] },
			{ text: 'Batch Size is 100 now, with 4 tasks.' },
		]);
		const nifi = await startFakeProcessorNiFi(resources, { major: 2, login: LOGIN });

		nifi.flow.addProcessor({ ...ENRICH, state: 'RUNNING' });
		const answer = await ai.ask(inputFor(nifi, { allow_changes: true, request: 'Set Batch Size of Enrich to 100 and use 4 tasks.' }));

		expect(answer.text).toBe('Batch Size is 100 now, with 4 tasks.\n\nChanges made in NiFi:\n- Changed processor “Enrich” in NiFi Flow: “Batch Size” to “100”, concurrent tasks 1 → 4; stopped and started again.');
		expect(toolsOffered(vllm.requests[0])).toEqual(expect.arrayContaining(['show_processor_settings', 'update_processor_settings']));
		expect(toolResults(vllm.requests[1])[0]).toContain('- “Batch Size”: “10” · default “1”');
		expect(JSON.stringify(vllm.requests)).not.toContain(SECRET);
	});

	it('is offered only show_processor_settings when changes are not allowed', async () => {
		const { vllm, ai, input } = await setUpCall(resources, {}, [{ text: 'Nothing to do.' }]);

		await ai.ask(input());
		expect(toolsOffered(vllm.requests[0])).toContain('show_processor_settings');
		expect(toolsOffered(vllm.requests[0])).not.toContain('update_processor_settings');
	});
});
