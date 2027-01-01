import type { JobManager, NiFiClient } from 'nifi-analyzer';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createChangeLog } from '../../src/agent/change-log.js';
import { callTool } from '../../src/agent/loop.js';
import { replay, startPlan } from '../../src/agent/plans.js';
import { ALL_TOOLS } from '../../src/agent/registry.js';
import { defineChangeTool, defineTool, type AgentTool, type ToolContext } from '../../src/agent/tool.js';
import { ChangeError } from '../../src/changes/resolve.js';

const scope = { mode: 'named', request: 'Stop A and B' } as const;

function setUp() {
	const controller = new AbortController();
	const context: ToolContext = {
		client: {} as NiFiClient, owner: 'test', jobs: {} as JobManager, schemaDoc: async () => '',
		changes: createChangeLog(), signal: controller.signal, progress: vi.fn<ToolContext['progress']>(),
	};
	const plan = startPlan();
	const live = { id: 'one', group: 'A', fail: '', summary: 'Stop' };
	const tool = defineChangeTool({
		name: 'stop', description: 'Stops one processor.', input: { processor: z.string().trim().default('A') },
		targets: async () => [{ label: live.group, names: [live.group] }],
		waitingFor: ({ processor }) => `stop ${processor}`,
		async prepare({ processor }, { changes }) {
			return {
				summary: `${live.summary} ${processor}`, basis: live.id, references: { processor }, touches: [processor],
				async run() {
					if (live.fail === processor) throw new ChangeError('NiFi refused the change.');

					changes.record(`Stopped ${processor}`);

					return 'Done.';
				},
			};
		},
	});
	const call = (args: object, which: AgentTool = tool) => callTool([which], {
		type: 'function', id: '1', function: { name: which.name, arguments: JSON.stringify(args) },
	}, context, scope, plan);
	const confirm = (tools = [tool]) => replay(plan.calls, tools, context, scope);

	return { context, controller, plan, call, confirm, live };
}

describe('planning and replaying changes', () => {
	it('can prepare every change tool in the registry', () => {
		expect(ALL_TOOLS.filter(tool => tool.changesNiFi && !tool.prepare)).toEqual([]);
	});

	it('records only changes with their checked arguments, in order, and runs them only on confirmation', async () => {
		const { call, confirm, context, plan } = setUp();
		const read = defineTool({ name: 'read', description: 'Reads.', input: {}, changesNiFi: false, run: async () => 'Read.' });

		expect(await call({}, read)).toBe('Read.');
		expect(await call({ unexpected: 'ignored' })).toContain('Would do: Stop A');
		await call({ processor: ' B ' });
		expect(context.changes.lines()).toEqual([]);
		expect(plan.calls).toEqual([
			{ name: 'stop', args: { processor: 'A' }, summary: 'Stop A', basis: 'one' },
			{ name: 'stop', args: { processor: 'B' }, summary: 'Stop B', basis: 'one' },
		]);
		await confirm();
		expect(context.changes.lines()).toEqual(['Stopped A', 'Stopped B']);
		expect(context.progress).toHaveBeenLastCalledWith('Step 2: stop');
	});

	it('checks scope both times, even when the arguments stay the same', async () => {
		const refused = setUp();

		refused.live.group = 'C';
		expect(await refused.call({})).toContain('request does not name C');
		expect(refused.plan.calls).toEqual([]);

		const { call, confirm, live, context } = setUp();

		await call({});
		live.group = 'C';
		await expect(confirm()).rejects.toThrow('request does not name C');
		expect(context.changes.lines()).toEqual([]);
	});

	it.each([{ id: 'replacement' }, { summary: 'Disable' }])('refuses a change in what was planned (%j)', async difference => {
		const { call, confirm, live, context } = setUp();

		await call({});
		Object.assign(live, difference);
		await expect(confirm()).rejects.toThrow('no longer matches');
		expect(context.changes.lines()).toEqual([]);
	});

	it('never falls back to running a tool that cannot plan', async () => {
		const { call, plan } = setUp();
		const run = vi.fn(async () => 'Done');
		const tool = defineTool({ name: 'other', description: 'Other.', input: {}, changesNiFi: true, run });

		expect(await call({}, tool)).toContain('cannot be planned');
		expect(run).not.toHaveBeenCalled();
		expect(plan.calls).toEqual([]);
	});

	it('withholds the plan if a later change has invalid arguments', async () => {
		const { call, plan } = setUp();

		await call({});
		expect(await call({ processor: false })).toContain('wrong arguments');
		expect(plan.problem).toContain('Send the same dry run again');
	});

	it('plans an identical change just once, even across a read', async () => {
		const { call, confirm, plan, context } = setUp();
		const read = defineTool({ name: 'read', description: 'Reads.', input: {}, changesNiFi: false, run: async () => 'Read.' });

		await call({});
		await call({}, read);
		expect(await call({ processor: 'A' })).toContain('Already planned: Stop A');
		expect(plan.problem).toBeUndefined();
		expect(plan.calls).toHaveLength(1);
		await confirm();
		expect(context.changes.lines()).toEqual(['Stopped A']);
	});

	it('does not offer two changes to the same target together', async () => {
		const { call, plan } = setUp();

		await call({});
		const other = defineChangeTool({
			name: 'disable', description: 'Disables A.', input: {}, waitingFor: () => 'disable A',
			targets: async () => [{ label: 'A', names: ['A'] }],
			prepare: async () => ({ summary: 'Disable A', basis: 'one', references: {}, touches: ['A'], run: async () => 'Done.' }),
		});

		expect(await call({}, other)).toContain('cannot be planned together');
		expect(plan.problem).toContain('separate dry runs');
	});

	it('stops at the first failed write and keeps earlier changes in the log', async () => {
		const { call, confirm, live, context } = setUp();

		for (const processor of ['A', 'B', 'C']) await call({ processor });

		live.fail = 'B';
		await expect(confirm()).rejects.toThrow('step 2 (stop): NiFi refused');
		expect(context.changes.lines()).toEqual(['Stopped A']);
	});

	it('refuses a missing tool, invalid arguments or cancellation before a write', async () => {
		const { call, confirm, plan, context, controller } = setUp();

		await call({});
		await expect(confirm([])).rejects.toThrow('no longer available');
		Object.assign(plan.calls[0]!.args, { processor: 7 });
		await expect(confirm()).rejects.toThrow('no longer valid');
		controller.abort(new Error('Cancelled'));
		await expect(confirm()).rejects.toThrow('Cancelled');
		expect(context.changes.lines()).toEqual([]);
	});
});
