/**
 * Nodes, their history and the work of one processor on each node. A standalone NiFi says that it
 * is one. Runs last, so that NiFi has had time to take readings of the processors of the run.
 */
import { expect, it } from 'vitest';
import { eventually } from '../../nifi-analyzer/test/e2e/own-group.js';
import type { Stage } from './stage.js';

/** NiFi takes a reading of every component about once a minute. */
const FIRST_READING_MS = 150_000;

interface ClusterNode { readonly address: string; readonly apiPort: number; readonly status: string }

/** The nodes as NiFi lists them, or null for a NiFi that is no cluster. */
async function nodesOf({ http }: Stage): Promise<readonly ClusterNode[] | null> {
	const { clusterSummary } = (await http.get('/flow/cluster/summary')).data;

	if (!clusterSummary.clustered) return null;

	return (await http.get('/controller/cluster')).data.cluster.nodes as readonly ClusterNode[];
}

const nodeNames = (nodes: readonly ClusterNode[]): readonly string[] => nodes.map(node => `“${node.address}:${node.apiPort}”`);

export function clusterTests(stage: () => Stage): void {
	it('shows the nodes, thread pools and system of NiFi', async () => {
		const current = stage();
		const { text } = await current.call('show_cluster');
		const nodes = await nodesOf(current);
		const { component: config } = (await current.http.get('/controller/config')).data;

		expect(text).toContain(`Timer driven: at most ${config.maxTimerDrivenThreadCount} threads`);

		if (nodes === null) {
			expect(text).toMatch(/^This NiFi is standalone, not a cluster\.\n\n## Thread pools/);
			expect(text).toMatch(/## System\n- This NiFi: heap .* used of .* · load average .* · disks of the repositories: /);

			return;
		}

		expect(nodes).toHaveLength(2);
		expect(text).toMatch(/^A cluster of 2 nodes, 2 connected\./);

		for (const name of nodeNames(nodes)) {
			expect(text).toMatch(new RegExp(`- ${name}: connected · .*last heartbeat`));
			expect(text).toMatch(new RegExp(`## System\n(- .*\n)*- ${name}: heap `));
		}
	});

	it('shows the status history of each node', async () => {
		const current = stage();
		const { text } = await current.call('node_status_history');
		const nodes = await nodesOf(current);
		const { statusHistory } = (await current.http.get('/controller/status/history')).data;

		expect(statusHistory.aggregateSnapshots.length).toBeGreaterThan(0);
		expect(text).toContain('Heap Utilization (heapUtilization)');

		if (nodes === null) {
			expect(statusHistory.nodeSnapshots ?? []).toEqual([]);
			expect(text).toMatch(/^Status history of this NiFi: \d+ readings from /);

			return;
		}

		expect(statusHistory.nodeSnapshots).toHaveLength(2);
		expect(text).toMatch(/^Status history of 2 nodes: \d+ readings per node from /);

		for (const name of nodeNames(nodes)) expect(text).toContain(`| ${name} | Heap Utilization (heapUtilization) |`);

		const [first] = nodeNames(nodes);
		const one = await current.call('node_status_history', { node: `${nodes[0]?.address}:${nodes[0]?.apiPort}`, fields: ['usedHeap'] });

		expect(one.text).toMatch(/^Status history of 1 node: /);
		expect(one.text).toContain(`| ${first} | Used Heap (usedHeap) |`);
	});

	it('shows the history of a processor, and how its work is spread over the nodes', async () => {
		const current = stage();
		const { own, http, call, path } = current;

		await eventually('NiFi has readings of the processor', async () =>
			(await http.get(`/flow/processors/${own.seeded.generateId}/status/history`)).data.statusHistory.aggregateSnapshots.length > 0, FIRST_READING_MS);
		const processor = path('Ingest', 'Generate orders');

		expect((await call('history', { processor })).text).toMatch(/^\| time \| in \| out \| tasks \|/);

		const { text } = await call('component_history_by_node', { component: processor });
		const nodes = await nodesOf(current);

		if (nodes === null) {
			expect(text).toMatch(/^This NiFi is not a cluster, so there is only one node\. History of processor “Generate orders” in .*Ingest: /);
			expect(text).toContain('| FlowFiles in | bytes in | FlowFiles out | bytes out | tasks | task time |');

			return;
		}

		expect(text).toMatch(/^History of processor “Generate orders” in .*Ingest by node: /);

		for (const name of [...nodeNames(nodes), 'all nodes']) expect(text).toMatch(new RegExp(`\\| ${name} \\| \\d`));

		expect(text).toMatch(/Share of the task time: “.+” \d+ %, “.+” \d+ %\./);
	});
}
