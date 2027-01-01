import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEARTBEAT_MS, withHeartbeat } from '../../src/agent/heartbeat.js';
import { preview, startPlan } from '../../src/agent/plans.js';
import type { AgentTool } from '../../src/agent/tool.js';
import { createProcessorSettingsTools } from '../../src/tools/processor-settings.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeNiFiPlus } from '../support/fake-nifi-plus.js';
import { addSampleContexts, createFakeParameters } from '../support/fake-parameters.js';
import { ENRICH, startFakeProcessorNiFi } from '../support/fake-processor-config.js';
import { addVersionedFlow, createFakeVersions } from '../support/fake-versions.js';
import { runTool, toolContextFor, toolNamed, type TestToolContext } from '../support/tool-context.js';

const resources = useResources();

afterEach(() => {
	vi.useRealTimers();
});

describe('the heartbeat of a long wait', () => {
	it('tells the caller every 5 seconds that the work goes on, until it ends', async () => {
		vi.useFakeTimers();
		let messages: readonly string[] = [];
		let finish: (value: string) => void = () => {};
		const work = new Promise<string>(resolve => { finish = resolve; });
		const result = withHeartbeat(message => { messages = [...messages, message]; }, 'Waiting for NiFi', work);

		vi.advanceTimersByTime(HEARTBEAT_MS - 1);
		expect(messages).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(messages).toEqual(['Waiting for NiFi']);
		vi.advanceTimersByTime(2 * HEARTBEAT_MS);
		expect(messages).toHaveLength(3);
		finish('done');
		expect(await result).toBe('done');
		vi.advanceTimersByTime(4 * HEARTBEAT_MS);
		expect(messages).toHaveLength(3);
	});

	it('stops when the work fails, and passes the failure on', async () => {
		vi.useFakeTimers();
		let messages: readonly string[] = [];
		const result = withHeartbeat(message => { messages = [...messages, message]; }, 'Waiting', Promise.reject(new Error('NiFi said no')));

		await expect(result).rejects.toThrow('NiFi said no');
		vi.advanceTimersByTime(4 * HEARTBEAT_MS);
		expect(messages).toEqual([]);
	});
});

interface Waiting { readonly tool: AgentTool; readonly args: Readonly<Record<string, unknown>>; readonly context: TestToolContext }

const FAST = { stopMs: 200, startMs: 200, checkMs: 200, pollMs: 5 };

async function stateChange(): Promise<Waiting> {
	const nifi = await resources.nifi();

	addSampleFlow(nifi);

	return { tool: toolNamed('set_state'), args: { component: 'Slow enrich', action: 'stop' }, context: await toolContextFor(resources, nifi) };
}

async function parameterChange(): Promise<Waiting> {
	const parameters = createFakeParameters();
	const nifi = await startFakeNiFiPlus(resources, { routes: [parameters.routes] });

	addSampleContexts(nifi, parameters, addSampleFlow(nifi));

	return { tool: toolNamed('set_parameters'), args: { context: 'Prod', parameters: [{ name: 'db.url', value: 'x' }] }, context: await toolContextFor(resources, nifi) };
}

async function versionChange(): Promise<Waiting> {
	const versions = createFakeVersions();
	const nifi = await startFakeNiFiPlus(resources, { routes: [versions.routes] });

	addVersionedFlow(nifi, versions);

	return { tool: toolNamed('change_group_version'), args: { group: 'Sales' }, context: await toolContextFor(resources, nifi) };
}

async function settingsChange(): Promise<Waiting> {
	const nifi = await startFakeProcessorNiFi(resources);

	nifi.flow.addProcessor({ ...ENRICH, groupId: addSampleFlow(nifi).deliverId, state: 'RUNNING' });
	const [, update] = createProcessorSettingsTools(FAST);

	return { tool: update as AgentTool, args: { processor: 'Enrich', concurrent_tasks: 2 }, context: await toolContextFor(resources, nifi) };
}

describe('the change tools that wait for NiFi', () => {
	it('says it is checking the change during a dry run', async () => {
		const { tool, args, context } = await stateChange();

		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
		const work = preview(startPlan(), tool, args, context, { mode: 'named', request: 'Stop Slow enrich' });

		vi.advanceTimersByTime(HEARTBEAT_MS);
		await work;
		expect(context.progressMessages).toEqual(['Checking with NiFi: stop “Slow enrich”']);
		expect(context.changes.lines()).toEqual([]);
	});

	it.each([
		['set_state', stateChange, 'Waiting for NiFi to stop “Slow enrich”'],
		['set_parameters', parameterChange, 'Waiting for NiFi to set parameters in context “Prod”'],
		['change_group_version', versionChange, 'Waiting for NiFi to change the version of group “Sales”'],
		['update_processor_settings', settingsChange, 'Waiting for NiFi to change the settings of “Enrich”'],
	])('%s tells the caller every 5 seconds that it still works', async (_, setUp, message) => {
		const { tool, args, context } = await setUp();

		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
		const work = runTool(tool, args, context);

		vi.advanceTimersByTime(HEARTBEAT_MS);
		expect(context.progressMessages).toEqual([message]);
		await work;
		expect(context.changes.lines()).toHaveLength(1);
		vi.advanceTimersByTime(HEARTBEAT_MS);
		expect(context.progressMessages).toEqual([message]);
	});
});
