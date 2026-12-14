import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { connectDirectly } from '../support/mcp.js';
import { addSampleFlow, SAMPLE_NOW } from '../../nifi-analyzer/test/support/sample-flow.js';

const resources = useResources();

async function setUp(options: Parameters<typeof resources.nifi>[0] = {}) {
	const nifi = await resources.nifi(options);
	const ids = addSampleFlow(nifi);
	const ai = await connectDirectly(resources, nifi);
	/** What the model reads, for a call that has to work. */
	const read = async (tool: string, input?: Readonly<Record<string, unknown>>): Promise<string> => {
		const { text, isError } = await ai.call(tool, input);
		expect({ tool, isError, text: isError ? text : '' }).toEqual({ tool, isError: false, text: '' });
		return text;
	};
	return { nifi, ids, ai, read };
}

describe('the tools that only read', () => {
	it('give an overview of a single NiFi and of a cluster', async () => {
		const { nifi, read } = await setUp();
		expect(await read('nifi_overview')).toContain(`NiFi 1.28.0 at ${nifi.url}, standalone`);
		const cluster = await setUp({ nodes: ['node-1', 'node-2', 'node-3'], connectedNodes: 2 });
		const text = await cluster.read('nifi_overview');
		expect(text).toContain('cluster with 2 of 3 nodes connected');
		expect(text).toContain('8 running, 0 stopped, 1 invalid, 0 disabled.');
		expect(text).toContain('- Deliver: 3 running');
	});

	it('find components, and say when there is nothing or too much', async () => {
		const { nifi, ids, read } = await setUp();
		expect(await read('nifi_find', { text: 'enrich' })).toMatch(new RegExp(`- Slow enrich · processor in NiFi Flow / Deliver · .* · id ${ids.slowId}`));
		expect(await read('nifi_find', { text: 'no such thing' })).toBe('Nothing matches “no such thing”.');
		for (let i = 0; i < 60; i++) nifi.flow.addProcessor({ name: `Copy ${i}` });
		const many = await read('nifi_find', { text: 'Copy' });
		expect(many).toContain('60 results');
		expect(many.split('\n')).toHaveLength(52);
		expect(many).toContain('- and more, narrow the search');
	});

	it('tell where each match is, because many components share a name', async () => {
		const { nifi, ids, read } = await setUp();
		const retries = nifi.flow.addGroup({ name: 'Retries', groupId: ids.deliverId });
		const other = nifi.flow.addGroup({ name: 'Retries', groupId: ids.billingId });
		for (const groupId of [retries.id, other.id]) nifi.flow.addProcessor({ name: 'Send again', groupId });
		const text = await read('nifi_find', { text: 'Send again' });
		expect(text).toContain('- Send again · processor in NiFi Flow / Deliver / Retries · ');
		expect(text).toContain('- Send again · processor in NiFi Flow / Billing / Retries · ');
	});

	it('do not read hundreds of groups only to show where the matches are', async () => {
		const { nifi, read } = await setUp();
		for (let i = 0; i < 30; i++) nifi.flow.addProcessor({ name: 'Copy', groupId: nifi.flow.addGroup({ name: `Team ${i}` }).id });
		const before = nifi.requests.length;
		const text = await read('nifi_find', { text: 'Copy' });
		expect(nifi.requests.length - before).toBeLessThanOrEqual(11);
		expect(text).toContain('- Copy · processor in NiFi Flow / Team 0 · ');
		expect(text).toContain('- Copy · processor in Team 29 · ');
	});

	it('find components in a group that cannot be read', async () => {
		const { nifi, ids, read } = await setUp();
		nifi.fail({ path: new RegExp(`flow/process-groups/${ids.deliverId}`), status: 403, body: 'No.' });
		expect(await read('nifi_find', { text: 'Slow enrich' })).toContain('- Slow enrich · processor in Deliver · ');
	});

	it('show a group by name, path or nothing at all', async () => {
		const { read } = await setUp();
		expect(await read('nifi_show_group')).toContain('- Ingest / orders --> Deliver / in · 100 queued (100.0 KB, 100% of the limit)');
		const deliver = await read('nifi_show_group', { group: 'NiFi Flow / Deliver' });
		expect(deliver).toContain('# NiFi Flow / Deliver');
		expect(deliver).toContain('- Slow enrich --Response--> Audit log');
		expect(await read('nifi_show_group', { group: 'Billing' })).toContain('- Call billing API (InvokeHTTP): Invalid, 2 problems');
	});

	it('show every kind of component', async () => {
		const { read } = await setUp();
		const processor = await read('nifi_show_component', { component: 'Slow enrich' });
		expect(processor).toContain('- HTTP URL = http://enrich.example/orders');
		expect(processor).toContain('- HTTP Method = GET');
		expect(processor).toContain('- Response: to Audit log\n- Failure: auto-terminated');
		expect(processor).toContain('## Receives from\n- in --> Slow enrich');
		const port = await read('nifi_show_component', { component: 'Deliver / in' });
		expect(port).toMatch(/^# in \(input port\)\nin NiFi Flow \/ Deliver/);
		expect(port).toContain('in --> Slow enrich');
		expect(await read('nifi_show_component', { component: 'Orders database' })).toMatch(/State: ENABLED[\s\S]*Used by: Tag order \(running\)/);
		expect(await read('nifi_show_component', { component: 'Ingest' })).toContain('# NiFi Flow / Ingest');
	});

	it('show a connection by the id that other tools give', async () => {
		const { nifi, ids, read } = await setUp();
		const id = ids.betweenId;
		expect(await read('nifi_find', { text: 'orders' })).toContain(`id ${id}`);
		const text = await read('nifi_show_component', { component: id });
		expect(text).toContain('# Connection Ingest / orders --> Deliver / in');
		expect(text).toContain(`in NiFi Flow · id ${id}`);
		expect(text).toContain('Queue: 100 FlowFiles (100.0 KB), 100% of the limit');
		expect(text).toContain('Limits: 10000 FlowFiles or 1 GB.');
		expect(text).toContain('FlowFiles expire: never');
		expect(text).toContain('Load balancing: off');
		expect(text).toContain(`From: orders, id ${ids.ordersOutId}`);

		const balanced = [...nifi.flow.connections.values()].find(({ destinationId }) => destinationId === ids.auditId);
		const spread = await read('nifi_show_component', { component: balanced?.id ?? '' });
		expect(spread).toContain('# Connection Slow enrich --Response--> Audit log');
		expect(spread).toContain('Load balancing: ROUND_ROBIN');
	});

	it('say why a port in a group does not work', async () => {
		const { nifi, ids, read } = await setUp();
		nifi.flow.addPort({ groupId: ids.deliverId, name: 'late', kind: 'INPUT_PORT', validationErrors: ['Port has no incoming connections'] });
		expect(await read('nifi_show_group', { group: 'Deliver' })).toContain('- late (input): Invalid, Port has no incoming connections · id ');
	});

	it('never show a secret, even if NiFi were to send it', async () => {
		const { nifi, ids, read } = await setUp();
		const { config } = nifi.flow.processors.get(ids.slowId) ?? {};
		nifi.flow.updateProcessor(ids.slowId, { config: { ...config, properties: { ...config?.properties as object, 'Request Password': 'hunter2' } } });
		const text = await read('nifi_show_component', { component: 'Slow enrich' });
		expect(text).toContain('Request Password = SENSITIVE VALUE');
		expect(text).not.toContain('hunter2');
	});

	it('show a setting as empty that somebody emptied on purpose', async () => {
		const { nifi, ids, read } = await setUp();
		const { config } = nifi.flow.processors.get(ids.slowId) ?? {};
		nifi.flow.updateProcessor(ids.slowId, { config: { ...config, properties: { ...config?.properties as object, 'HTTP Method': '' } } });
		expect(await read('nifi_show_component', { component: 'Slow enrich' })).not.toContain('HTTP Method = GET');
	});

	it('understand a path that starts at “root”', async () => {
		const { read } = await setUp();
		expect(await read('nifi_show_component', { component: 'root / Deliver' })).toContain('# NiFi Flow / Deliver');
	});

	it('understand a path to a name that contains a slash', async () => {
		const { nifi, ids, read } = await setUp();
		nifi.flow.addProcessor({ name: 'Read in/out', groupId: ids.deliverId });
		expect(await read('nifi_show_component', { component: 'Deliver / Read in/out' })).toContain('# Read in/out');
	});

	it('list messages for everything, a group or one component', async () => {
		const { read } = await setUp();
		expect((await read('nifi_messages')).split('\n')).toHaveLength(2);
		expect(await read('nifi_messages', { component: 'root' })).toContain('Elsewhere');
		for (const component of ['Billing', 'Write invoice']) {
			const text = await read('nifi_messages', { component });
			expect(text).toContain('Write invoice');
			expect(text).not.toContain('Elsewhere');
		}
		expect(await read('nifi_messages', { component: 'Slow enrich' })).toBe('No messages in the last five minutes.');
	});

	it('list the messages of a group with everything inside it', async () => {
		const { nifi, ids, read } = await setUp();
		const inner = nifi.flow.addGroup({ name: 'Retries', groupId: ids.deliverId });
		const processor = nifi.flow.addProcessor({ name: 'Send again', groupId: inner.id });
		nifi.setBulletins([{ sourceId: processor.id, sourceName: 'Send again', groupId: inner.id, message: 'Connection refused' }]);
		expect(await read('nifi_messages', { component: 'Deliver' })).toContain('Connection refused');
	});

	it('show the history of a processor, thinned out but with the latest values', async () => {
		const { nifi, ids, read } = await setUp();
		const minutes = Array.from({ length: 288 }, (_, i) => ({ timestamp: SAMPLE_NOW - (287 - i) * 300_000, statusMetrics: { taskCount: i } }));
		nifi.setHistory(ids.tagId, { aggregateSnapshots: minutes });
		const lines = (await read('nifi_history', { processor: 'Tag order' })).split('\n').slice(2);
		expect(lines.length).toBeLessThanOrEqual(30);
		expect(lines.at(-1)).toContain('| 287 |');
		expect(await read('nifi_history', { processor: 'Call billing API' })).toBe('NiFi has no history for “Call billing API” yet.');
	});

	it('list services and what uses them', async () => {
		const { nifi, read } = await setUp();
		nifi.flow.addService({ name: 'Broken', validationErrors: ['URL is required'] });
		const text = await read('nifi_list_services', { group: 'Deliver' });
		expect(text).toMatch(/- Orders database \(.*\): ENABLED, used by Tag order/);
		expect(text).toMatch(/- Broken \(.*\): DISABLED, problem: URL is required, used by nothing/);
		const empty = await connectDirectly(resources, await resources.nifi());
		expect((await empty.call('nifi_list_services')).text).toBe('There are no controller services here.');
	});

	it('browse the buckets of the registry', async () => {
		const { nifi, read } = await setUp();
		expect(await read('nifi_browse_buckets')).toBe('Registry Shared registry\n- bucket shared-flows\n  - audit-trail: Logs every event');
		expect(await read('nifi_browse_buckets', { versions: true, bucket: 'Shared-Flows' })).toContain('\n    version 2, 2026-12-13, anonymous: Also counts\n    version 1, 2026-12-12, anonymous: First version');
		expect(await read('nifi_browse_buckets', { bucket: 'nope' })).toContain('no bucket called “nope”');
		nifi.registry.set([]);
		expect(await read('nifi_browse_buckets')).toBe('No NiFi Registry is connected to this NiFi.');
	});
});

describe('tracing FlowFiles', () => {
	const FLOW_FILE = '11111111-1111-4111-8111-111111111111';

	async function withEvents() {
		const all = await setUp();
		const { provenance } = all.nifi;
		const at = (i: number) => Date.now() - 60_000 + i * 1000;
		provenance.add({ componentId: all.ids.generateId, eventId: 1, type: 'CREATE', time: at(1), flowFileUuid: FLOW_FILE, attributes: { order: '7' } });
		provenance.add({ componentId: all.ids.tagId, eventId: 2, type: 'ATTRIBUTES_MODIFIED', time: at(2), flowFileUuid: FLOW_FILE });
		provenance.add({ componentId: all.ids.tagId, eventId: 3, type: 'DROP', time: at(3), flowFileUuid: '22222222-2222-4222-8222-222222222222' });
		return all;
	}

	it('follows one FlowFile, newest event first', async () => {
		const { read } = await withEvents();
		const lines = (await read('nifi_trace', { flowfile_uuid: FLOW_FILE })).split('\n');
		expect(lines.slice(0, 2).map(line => line.split(' · ').slice(1, 3))).toEqual([['ATTRIBUTES_MODIFIED', 'at Tag order'], ['CREATE', 'at Generate orders']]);
	});

	it('says whether a FlowFile is still on its way', async () => {
		const { nifi, ids, read } = await withEvents();
		const waits = 'This FlowFile has not ended. It most likely waits in a queue after “Tag order”.';
		expect((await read('nifi_trace', { flowfile_uuid: FLOW_FILE })).split('\n').at(-1)).toBe(waits);
		expect(await read('nifi_trace', { component: 'Tag order' })).not.toContain('not ended');
		expect(await read('nifi_trace', { flowfile_uuid: FLOW_FILE, event_type: 'CREATE' })).not.toContain('not ended');
		nifi.provenance.add({ componentId: ids.auditId, eventId: 4, type: 'DROP', time: Date.now() - 1000, flowFileUuid: FLOW_FILE });
		expect(await read('nifi_trace', { flowfile_uuid: FLOW_FILE })).not.toContain('not ended');
	});

	it('does not conclude anything when a node did not answer', async () => {
		const { nifi, read } = await withEvents();
		nifi.provenance.configure({ errors: ['node-2 is away'] });
		const text = await read('nifi_trace', { flowfile_uuid: FLOW_FILE });
		expect(text).toMatch(/^Incomplete, some cluster nodes did not answer: node-2 is away/);
		expect(text).not.toContain('not ended');
	});

	it('helps when the guessed event type does not occur', async () => {
		const { read } = await withEvents();
		expect(await read('nifi_trace', { component: 'Deliver / in' })).toBe('Ports inside NiFi record no events. Trace a processor before or after “in” instead.');
		expect(await read('nifi_trace', { event_type: 'RECEIVE' })).toBe('No RECEIVE events. Which types occur depends on the processors, so call this again without event_type.');
	});

	it('shows what a component handled, of one type, with attributes if asked for', async () => {
		const { read } = await withEvents();
		expect((await read('nifi_trace', { component: 'Tag order' })).split('\n')).toHaveLength(2);
		expect(await read('nifi_trace', { component: 'Tag order', event_type: 'DROP' })).toMatch(/^\S+ · DROP · at Tag order · FlowFile 2222/);
		expect(await read('nifi_trace', { component: 'Generate orders', attributes: true })).toContain('\n  order=7');
		expect(await read('nifi_trace', { component: 'Audit log' })).toContain('No matching events.');
	});
});

describe('a tool that cannot do what was asked', () => {
	it('answers with an error the model can act on', async () => {
		const { nifi, ai } = await setUp();
		expect(await ai.call('nifi_show_component', { component: 'Slow enrch' })).toMatchObject({ isError: true, text: expect.stringContaining('There is no') });
		nifi.fail({ path: /search-results/, status: 403, body: 'No.' });
		expect(await ai.call('nifi_find', { text: 'x' })).toMatchObject({ isError: true });
	});

	it('refuses input of the wrong form', async () => {
		const { ai } = await setUp();
		for (const [tool, input] of [['nifi_trace', { limit: 501 }], ['nifi_trace', { flowfile_uuid: 'x' }], ['nifi_find', { text: ' ' }], ['nifi_messages', { limit: 0 }]] as const) {
			const outcome = await ai.call(tool, input).catch(() => ({ isError: true }));
			expect(outcome.isError).toBe(true);
		}
	});
});

describe('the list of tools', () => {
	it('marks which ones only read', async () => {
		const { ai } = await setUp();
		const { tools } = await ai.client.listTools();
		const reading = tools.filter(tool => tool.annotations?.readOnlyHint).map(tool => tool.name);
		const changing = tools.filter(tool => !tool.annotations?.readOnlyHint).map(tool => tool.name);
		expect(changing.sort()).toEqual(['nifi_apply_plan', 'nifi_connect', 'nifi_create_group', 'nifi_create_port', 'nifi_import_flow', 'nifi_set_state']);
		expect(reading).toHaveLength(14);
		expect(tools.every(tool => tool.title && tool.description)).toBe(true);
	});
});
