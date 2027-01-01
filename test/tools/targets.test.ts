import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolCall } from '../../src/agent/llm.js';
import { callTool } from '../../src/agent/loop.js';
import { startPlan } from '../../src/agent/plans.js';
import { ALL_TOOLS } from '../../src/agent/registry.js';
import type { RequestScope } from '../../src/agent/scope.js';
import type { AgentTool, ToolContext } from '../../src/agent/tool.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeNiFiPlus } from '../support/fake-nifi-plus.js';
import { addSampleContexts, createFakeParameters } from '../support/fake-parameters.js';
import { ENRICH, startFakeProcessorNiFi } from '../support/fake-processor-config.js';
import { addVersionedFlow, createFakeVersions } from '../support/fake-versions.js';
import { toolContextFor, toolNamed } from '../support/tool-context.js';

const resources = useResources();
const ROOT_NAMES = ['root', 'whole flow', 'entire flow', 'everything'];

async function setUp() {
	const nifi = await resources.nifi();
	const ids = addSampleFlow(nifi);
	const context = await toolContextFor(resources, nifi);
	const targetsOf = (tool: string, args: Readonly<Record<string, unknown>>) => targets(toolNamed(tool), args, context);

	return { nifi, ids, context, targetsOf, rootId: nifi.flow.rootId };
}

/** Asks a tool what it would change, with the arguments as the loop gives them: checked, defaults filled in. */
function targets(tool: AgentTool, args: Readonly<Record<string, unknown>>, context: ToolContext) {
	if (!tool.targets) throw new Error(`${tool.name} cannot say what it changes.`);

	return tool.targets(z.object(tool.input).parse(args), context);
}

describe('what a change tool would change', () => {
	it('is the component, named by its name, its id and the groups it is in, without the root group', async () => {
		const { nifi, ids, targetsOf } = await setUp();

		expect(await targetsOf('set_state', { component: 'Slow enrich', action: 'stop' })).toEqual([
			{ label: 'processor “Slow enrich” in “Deliver”', names: ['Slow enrich', ids.slowId, 'Deliver'] },
		]);
		const inner = nifi.flow.addGroup({ name: 'Inner', groupId: ids.deliverId });
		const deep = nifi.flow.addProcessor({ name: 'Deep', groupId: inner.id });

		expect(await targetsOf('set_state', { component: 'Deep', action: 'start' })).toEqual([
			{ label: 'processor “Deep” in “Deliver / Inner”', names: ['Deep', deep.id, 'Deliver', 'Inner'] },
		]);
		const top = nifi.flow.addProcessor({ name: 'Top' });

		expect(await targetsOf('set_state', { component: 'Top', action: 'start' })).toEqual([{ label: 'processor “Top”', names: ['Top', top.id] }]);
	});

	it('is the whole flow for the root group, also named “root”, “whole flow”, “entire flow” and “everything”', async () => {
		const { rootId, targetsOf } = await setUp();
		const whole = { label: 'the whole flow (process group “NiFi Flow”)', names: ['NiFi Flow', rootId, ...ROOT_NAMES] };

		expect(await targetsOf('set_state', { component: 'root', action: 'stop' })).toEqual([whole]);
	});

	it('is the whole flow for something new at the top level, also named by its own name', async () => {
		const { rootId, targetsOf } = await setUp();
		const whole = (...names: readonly string[]) => [{ label: 'the whole flow (process group “NiFi Flow”)', names: ['NiFi Flow', rootId, ...ROOT_NAMES, ...names] }];

		expect(await targetsOf('create_group', { name: 'Archive' })).toEqual(whole('Archive'));
		expect(await targetsOf('create_port', { direction: 'input', name: 'returns', group: 'root' })).toEqual(whole('returns'));
		// What is imported is the flow, so the request must name the flow: the name the new group gets is not enough.
		expect(await targetsOf('import_flow', { flow: 'audit-trail', name: 'Archive' })).toEqual(whole('audit-trail'));
	});

	it('is the group a new group or port goes into', async () => {
		const { ids, targetsOf } = await setUp();
		const deliver = [{ label: 'process group “Deliver”', names: ['Deliver', ids.deliverId] }];

		expect(await targetsOf('create_group', { name: 'Archive', parent: 'Deliver' })).toEqual(deliver);
		expect(await targetsOf('create_port', { direction: 'input', name: 'returns', group: 'Deliver' })).toEqual(deliver);
		expect(await targetsOf('import_flow', { flow: 'audit-trail', parent: 'Deliver' })).toEqual(deliver);
	});

	it('is both ends of a new connection', async () => {
		const { nifi, ids, targetsOf } = await setUp();
		const funnel = nifi.flow.addFunnel({ groupId: ids.deliverId });

		expect(await targetsOf('connect', { from: 'Audit log', to: funnel.id })).toEqual([
			{ label: 'processor “Audit log” in “Deliver”', names: ['Audit log', ids.auditId, 'Deliver'] },
			{ label: `funnel (id ${funnel.id}) in “Deliver”`, names: ['funnel', funnel.id, 'Deliver'] },
		]);
	});

	it('is each parameter that is set, named by itself or its context', async () => {
		const parameters = createFakeParameters();
		const nifi = await startFakeNiFiPlus(resources, { routes: [parameters.routes] });
		const { prod } = addSampleContexts(nifi, parameters, addSampleFlow(nifi));
		const context = await toolContextFor(resources, nifi);

		expect(await targets(toolNamed('set_parameters'), { context: 'prod', parameters: [{ name: 'db.url', value: 'x' }, { name: 'new.one', value: 'y' }] }, context)).toEqual([
			{ label: 'parameter “db.url” in context “Prod”', names: ['db.url', 'Prod', prod.id] },
			{ label: 'parameter “new.one” in context “Prod”', names: ['new.one', 'Prod', prod.id] },
		]);
	});

	it('is the processor whose settings change', async () => {
		const nifi = await startFakeProcessorNiFi(resources);
		const { id } = nifi.flow.addProcessor({ ...ENRICH, groupId: addSampleFlow(nifi).deliverId });
		const context = await toolContextFor(resources, nifi);

		expect(await targets(toolNamed('update_processor_settings'), { processor: 'Enrich', concurrent_tasks: 2 }, context)).toEqual([
			{ label: 'processor “Enrich” in “Deliver”', names: ['Enrich', id, 'Deliver'] },
		]);
	});

	it('is the group whose version changes', async () => {
		const versions = createFakeVersions();
		const nifi = await startFakeNiFiPlus(resources, { routes: [versions.routes] });
		const { salesId } = addVersionedFlow(nifi, versions);
		const context = await toolContextFor(resources, nifi);

		expect(await targets(toolNamed('change_group_version'), { group: 'Sales' }, context)).toEqual([{ label: 'process group “Sales”', names: ['Sales', salesId] }]);
	});

	it('is the group a new processor or service goes into, and at the top level never the new name', async () => {
		const { ids, rootId, targetsOf } = await setUp();

		for (const tool of ['create_processor', 'create_controller_service']) {
			expect(await targetsOf(tool, { type: 'Anything', group: 'Deliver', name: 'Mine' })).toEqual([{ label: 'process group “Deliver”', names: ['Deliver', ids.deliverId] }]);
			expect(await targetsOf(tool, { type: 'Anything', name: 'Mine' })).toEqual([
				{ label: 'the whole flow (process group “NiFi Flow”)', names: ['NiFi Flow', rootId, ...ROOT_NAMES, 'canvas', 'top level'] },
			]);
		}
	});

	it('is every component that moves, or their group when there are more than ten', async () => {
		const { ids, targetsOf } = await setUp();
		const place = { x: 1, y: 1 };

		expect(await targetsOf('move_components', { group: 'Deliver', components: [{ component: 'Slow enrich', ...place }, { component: 'Nowhere', ...place }] })).toEqual([
			{ label: 'processor “Slow enrich” in “Deliver”', names: ['Slow enrich', ids.slowId, 'Deliver'] },
			{ label: '“Nowhere” in “Deliver”', names: ['Nowhere', 'Deliver'] },
		]);
		const many = (count: number) => Array.from({ length: count }, (_, i) => ({ component: `P${i}`, ...place }));

		expect(await targetsOf('move_components', { group: 'Deliver', components: many(10) })).toHaveLength(10);
		expect(await targetsOf('move_components', { group: 'Deliver', components: many(11) })).toEqual([{ label: 'process group “Deliver”', names: ['Deliver', ids.deliverId] }]);
	});

	it('is known for every change tool', () => {
		expect(ALL_TOOLS.filter(tool => tool.changesNiFi && !tool.targets)).toEqual([]);
	});
});

const call = (name: string, args: object): ToolCall => ({ id: 'c', type: 'function', function: { name, arguments: JSON.stringify(args) } });
const named = (request: string): RequestScope => ({ request, mode: 'named' });

describe('a change the request names', () => {
	it.each([
		['by the name of the component', 'Stop Slow enrich, please.', { component: 'Slow enrich', action: 'stop' }],
		['by a group it is in', 'Everything in “Deliver” should stop.', { component: 'Slow enrich', action: 'stop' }],
		['as “everything”', 'Stop everything.', { component: 'root', action: 'stop' }],
	])('goes through when it is named %s', async (_, request, args) => {
		const { context } = await setUp();

		expect(await callTool(ALL_TOOLS, call('set_state', args), context, named(request))).toMatch(/^Done: /);
		expect(context.changes.lines()).toHaveLength(1);
	});

	it.each([false, true])('checks the actual target when a name changes hands during lookup (dry run %s)', async dry => {
		const { nifi, ids, context } = await setUp();
		const tool = toolNamed('set_state');
		const move = (toBilling: boolean) => {
			nifi.flow.updateProcessor(ids.slowId, { name: toBilling ? 'Moved' : 'Slow enrich' });
			nifi.flow.updateProcessor(ids.tickId, { name: toBilling ? 'Slow enrich' : 'Billing tick' });
		};
		const moving: AgentTool = {
			...tool,
			async targets(args, toolContext) {
				move(false);

				return tool.targets!(args, toolContext);
			},
			async run(args, toolContext) {
				move(true);

				return tool.run(args, toolContext);
			},
			async prepare(args, toolContext) {
				move(true);

				return tool.prepare!(args, toolContext);
			},
		};
		const draft = dry ? startPlan() : undefined;
		const stop = call('set_state', { component: 'Slow enrich', action: 'stop' });
		const result = await callTool([moving], stop, context, named('Stop the processors in Deliver'), draft);

		expect(result).toContain('request does not name');
		expect(draft?.calls ?? []).toEqual([]);
		expect(nifi.changes).toEqual([]);
	});

	it('goes through for a parameter named by itself', async () => {
		const parameters = createFakeParameters();
		const nifi = await startFakeNiFiPlus(resources, { routes: [parameters.routes] });

		addSampleContexts(nifi, parameters, addSampleFlow(nifi));
		const context = await toolContextFor(resources, nifi);
		const args = { context: 'Prod', parameters: [{ name: 'db.url', value: 'jdbc:postgresql://db/next' }] };

		expect(await callTool(ALL_TOOLS, call('set_parameters', args), context, named('Point db.url at the next database'))).toMatch(/^Done: Set parameter “db\.url”/);
	});

	it('does not go through when a short name is only part of a longer word', async () => {
		const { nifi, context } = await setUp();

		nifi.flow.addProcessor({ name: 'Log', state: 'RUNNING' });
		expect(await callTool(ALL_TOOLS, call('set_state', { component: 'Log', action: 'stop' }), context, named('Fix the login problem')))
			.toBe('Not changed: the request does not name processor “Log”, nor a group that contains it. Only what the request names can be changed. If this change is needed, say so in your answer.');
		expect(nifi.changes).toEqual([]);
		expect(context.changes.lines()).toEqual([]);
	});

	it('does not go through when only one end of a connection is named', async () => {
		const { nifi, context } = await setUp();

		expect(await callTool(ALL_TOOLS, call('connect', { from: 'Ingest', to: 'Billing', to_port: 'in', create_missing_ports: true }), context, named('Connect Ingest to something')))
			.toMatch(/^Not changed: the request does not name process group “Billing”, nor/);
		expect(nifi.changes).toEqual([]);
	});

	it('goes through for a new group at the top level, named by its own name', async () => {
		const { context } = await setUp();

		expect(await callTool(ALL_TOOLS, call('create_group', { name: 'Archive' }), context, named('Create a group Archive')))
			.toMatch(/^Done: Created process group “Archive” in NiFi Flow, id /);
	});

	it('does not create a group where the request does not say', async () => {
		const { nifi, context } = await setUp();

		expect(await callTool(ALL_TOOLS, call('create_group', { name: 'Archive', parent: 'Deliver' }), context, named('Create a group Archive')))
			.toMatch(/^Not changed: the request does not name process group “Deliver”, nor/);
		expect(await callTool(ALL_TOOLS, call('create_group', { name: 'Payments' }), context, named('Create a group Archive')))
			.toMatch(/^Not changed: the request does not name the whole flow \(process group “NiFi Flow”\), nor/);
		expect(nifi.changes).toEqual([]);
	});
});
