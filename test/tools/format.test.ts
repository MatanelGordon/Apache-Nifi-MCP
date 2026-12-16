import { describe, expect, it } from 'vitest';
import type { AnalysisReport } from 'nifi-analyzer';
import { bulletinLine, bytes, connectionDetails, eventLine, groupOutline, historyTable, processorDetails, report, sqlTable, table } from '../../src/tools/format.js';
import { aConnection, aFlow, aGroup, anEvent, aPoint, aPort, aProcessor } from '../../nifi-analyzer/test/support/models.js';

describe('sizes', () => {
	it.each([[0, '0 B'], [1023, '1023 B'], [1024, '1.0 KB'], [1_572_864, '1.5 MB'], [5 * 1024 ** 4, '5.0 TB'], [5000 * 1024 ** 4, '5000.0 TB']])('%i bytes are “%s”', (value, text) => {
		expect(bytes(value)).toBe(text);
	});
});

describe('tables', () => {
	it('keep their shape whatever a cell contains', () => {
		expect(table(['a', 'b'], [['x|y', 'two\nlines'], [null, 5]])).toBe('| a | b |\n|---|---|\n| x\\|y | two lines |\n|  | 5 |');
		expect(table(['a'], [['x'.repeat(300)]])).toContain(`| ${'x'.repeat(200)}… |`);
	});

	it('say when a query returned nothing or only a part is shown', () => {
		expect(sqlTable({ columns: ['a'], rows: [], truncated: false, durationMs: 1 })).toBe('The query returned no rows.');
		expect(sqlTable({ columns: ['a'], rows: [[1], [2]], truncated: true, durationMs: 1 })).toContain('Only the first 2 rows are shown.');
		expect(sqlTable({ columns: ['a'], rows: [[1]], truncated: false, durationMs: 1 })).not.toContain('Only');
	});

	it('show the history of a processor in milliseconds', () => {
		const lines = historyTable([aPoint(Date.UTC(2026, 11, 14, 19, 55), { averageTaskNanos: 2_400_000, taskCount: 7, bytesRead: 2048 })]).split('\n');
		expect(lines[2]).toMatch(/^\| 2026-12-14T19:55 \|.*\| 7 \| 2 \|.*\| 2\.0 KB \|/);
	});
});

describe('the outline of a group', () => {
	it('names groups, processors, ports and arrows with their queues', () => {
		const [a, port] = [aProcessor({ id: 'a', name: 'Read', status: 'Running' }), aPort({ id: 'p', name: 'in', groupId: 'inner' })];
		const text = groupOutline(aFlow({
			groups: [aGroup({ id: 'inner', name: 'Deliver', running: 2, queuedCount: 5 })], processors: [a],
			connections: [aConnection({ ...a, type: 'PROCESSOR' }, { ...port, type: 'INPUT_PORT' }, { relationships: ['success'], queuedCount: 3, queuedBytes: 2048, percentUsed: 40 })],
		}));
		expect(text).toContain('## Process groups\n- Deliver: 2 running');
		expect(text).toContain('## Processors\n- Read (');
		// “in” alone would not tell where the arrow goes.
		expect(text).toContain('- Read --success--> Deliver / in · 3 queued (2.0 KB, 40% of the limit)');
		expect(text).not.toContain('## Ports');
	});

	it('says when there is nothing, and stays short when there is very much', () => {
		expect(groupOutline(aFlow())).toContain('This group is empty.');
		const many = groupOutline(aFlow({ processors: Array.from({ length: 250 }, (_, i) => aProcessor({ id: `p${i}`, name: `P${i}` })) }));
		expect(many).toContain('- and 50 more');
		expect(many).not.toContain('P200 ');
	});

	it('names remote process groups and whether they send', () => {
		const remote = (id: string, transmitting: boolean) => ({ id, readable: true, name: `Remote ${id}`, position: { x: 0, y: 0 }, targetUri: `https://${id}:8443/nifi`, transmitting });
		const text = groupOutline(aFlow({ remoteGroups: [remote('a', true), remote('b', false)] }));
		expect(text).toContain('## Remote process groups\n- Remote a: https://a:8443/nifi, transmitting\n- Remote b: https://b:8443/nifi, not transmitting');
	});
});

describe('the details of a connection', () => {
	const [a, b] = [aProcessor({ id: 'a', name: 'Read' }), aProcessor({ id: 'b', name: 'Write' })];
	const details = (change: Parameters<typeof aConnection>[2]) =>
		connectionDetails(aConnection({ ...a, type: 'PROCESSOR' }, { ...b, type: 'PROCESSOR' }, change), aFlow({ processors: [a, b] }));

	it('say what limits the queue, when FlowFiles expire and how they are balanced', () => {
		const text = details({ queuedCount: 4, queuedBytes: 1024, percentUsed: 10, expiration: '5 min', loadBalance: { strategy: 'PARTITION_BY_ATTRIBUTE', partitionAttribute: 'customer', compression: null, status: 'LOAD_BALANCE_ACTIVE' } });
		expect(text).toContain('# Connection Read --success--> Write\n');
		expect(text).toContain('Queue: 4 FlowFiles (1.0 KB), 10% of the limit\nLimits: 10000 FlowFiles or 1 GB.');
		expect(text).toContain('FlowFiles expire: after 5 min\nLoad balancing: PARTITION_BY_ATTRIBUTE, by customer, LOAD_BALANCE_ACTIVE');
		expect(text).toContain('From: Read, id a\nTo: Write, id b');
	});

	it('say what is not known or not set', () => {
		const text = details({ backPressureCount: null, backPressureSize: null, expiration: '0 sec', loadBalance: { strategy: 'ROUND_ROBIN', partitionAttribute: null, compression: null, status: null } });
		expect(text).toContain('Limits: unknown.');
		expect(text).toContain('FlowFiles expire: never\nLoad balancing: ROUND_ROBIN');
		expect(details({ loadBalance: { strategy: 'DO_NOT_LOAD_BALANCE', partitionAttribute: null, compression: null, status: null } })).toContain('Load balancing: off');
		expect(details({ backPressureCount: null })).toContain('Limits: 1 GB.');
	});
});

describe('the details of a processor', () => {
	it('include problems, where each relationship goes and the settings that are set', () => {
		const p = aProcessor({
			id: 'a', name: 'Enrich', validationErrors: ['URL is required'], properties: { URL: 'http://x', Password: '********', Unset: null }, comments: 'Ask Dana',
			relationships: [{ name: 'done', autoTerminated: false, description: '' }, { name: 'failure', autoTerminated: true, description: '' }, { name: 'retry', autoTerminated: false, description: '' }],
		});
		const next = aProcessor({ id: 'b', name: 'Store' });
		const text = processorDetails(p, 'NiFi Flow / Deliver', aFlow({ processors: [p, next], connections: [aConnection({ ...p, type: 'PROCESSOR' }, { ...next, type: 'PROCESSOR' }, { relationships: ['done'] })] }));
		expect(text).toContain('## Problems\n- URL is required');
		expect(text).toContain('## Relationships\n- done: to Store\n- failure: auto-terminated\n- retry: not connected');
		expect(text).toContain('## Properties\n- URL = http://x\n- Password = ********');
		expect(text).not.toContain('Unset');
		expect(text).toContain('Comments: Ask Dana');
		expect(text).not.toContain('Receives from');
		expect(text).toContain('1 concurrent task,');
		expect(text).toContain('all nodes');
	});

	it('say when it runs with several tasks on the primary node only', () => {
		const p = aProcessor({ id: 'a', name: 'List', concurrentTasks: 4, execution: 'PRIMARY_NODE' });
		expect(processorDetails(p, 'NiFi Flow', aFlow({ processors: [p] }))).toContain('4 concurrent tasks, run duration 0 ms, primary node only');
	});
});

describe('events and messages', () => {
	it('fit on one line each', () => {
		const line = eventLine(anEvent({ eventId: 1, time: Date.UTC(2026, 0, 2), type: 'FORK', componentName: 'Split', flowFileUuid: 'u-1', sizeBytes: 2048, relationship: 'ok', details: null, childUuids: ['1', '2', '3', '4', '5', '6'], parentUuids: [] }));
		expect(line).toBe('2026-01-02T00:00:00.000Z · FORK · at Split · FlowFile u-1 · 2.0 KB · to ok · children 1, 2, 3, 4, 5, …');
		expect(eventLine(anEvent({ eventId: 1, time: null, type: null, componentName: null, componentId: null }))).toContain('unknown time · UNKNOWN · at unknown');
		const joined = eventLine(anEvent({ eventId: 2, time: 0, type: 'JOIN', componentName: null, componentId: 'c-1', flowFileUuid: 'u-2', sizeBytes: null, relationship: null, details: 'merged', childUuids: [], parentUuids: ['1', '2', '3', '4', '5', '6', '7'] }));
		expect(joined).toBe('1970-01-01T00:00:00.000Z · JOIN · at c-1 · FlowFile u-2 · merged · parents 1, 2, 3, 4, 5, …');
		expect(eventLine(anEvent({ eventId: 3, time: 0, childUuids: ['1'], parentUuids: ['2'] }))).toContain('children 1 · parents 2');
		const bulletin = { id: 1, time: '19:55:14 UTC', level: 'ERROR', message: `a\nb ${'x'.repeat(700)}`, sourceName: null, sourceId: null, groupId: null, nodeAddress: 'node-1' };
		const message = bulletinLine(bulletin as Parameters<typeof bulletinLine>[0]);
		expect(message).toMatch(/^19:55:14 UTC ERROR NiFi on node-1: a b x+…$/);
	});
});

describe('the report of an analysis', () => {
	const base: AnalysisReport = { info: { group_name: 'Deliver' }, findings: [], processors: [], queues: [], totals: { processors: 0, queues: 0 }, issues: [] };

	it('lists findings with advice, the busiest processors, and what could not be read', () => {
		const component = { id: 'p', name: 'Slow', type: 'InvokeHTTP', groupId: 'g', groupPath: 'NiFi Flow / Deliver' };
		const text = report('analysis-1', {
			...base,
			findings: [{ id: 'f', severity: 'critical', kind: 'overloaded', title: 'Slow is busy', detail: '95%', advice: 'Add tasks', component, groupIds: ['g'], connectionId: null }],
			processors: [{ ...component, status: 'Running', concurrentTasks: 1, tasks: 285, averageTaskMs: 1000, load: 0.95, inCount: 0, outCount: 0, bytesRead: 0, bytesWritten: 0, averageLineageMs: 0 }],
			issues: [{ step: 'metrics', component: 'Audit', message: 'No access' }],
		});
		expect(text).toContain('# Analysis of Deliver\nanalysis_id analysis-1');
		expect(text).toContain('1. [critical] Slow is busy\n   95%\n   Try: Add tasks\n   NiFi Flow / Deliver · id p');
		expect(text).toContain('| Slow | InvokeHTTP | 95% | 1000.0 | 285 | 1 |');
		expect(text).toContain('## Could not be read\n- Audit: No access');
	});

	it('is short when nothing is wrong', () => {
		expect(report('x', base)).toContain('No problems found.');
		expect(report('x', base)).not.toContain('##');
	});

	it('names the flow when the group has no name, and the step when no component could be read', () => {
		const text = report('x', { ...base, info: {}, issues: [{ step: 'provenance', component: null, message: 'Timed out' }] });
		expect(text).toContain('# Analysis of the flow\nanalysis_id x');
		expect(text).toContain('## Could not be read\n- provenance: Timed out');
	});
});
