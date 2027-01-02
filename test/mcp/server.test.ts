import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { setUpCall } from '../support/nifi-call.js';

const resources = useResources();
const setUp = (env: Readonly<Record<string, string>> = {}) => setUpCall(resources, env);

describe('what AI clients see', () => {
	it('is the only tool, with seven fields, and says that it may change NiFi', async () => {
		const { ai } = await setUp();
		const { tools } = await ai.client.listTools();

		expect(tools.map(tool => tool.name)).toEqual(['nifi', 'nifi_layout_preview', 'nifi_layout_apply']);
		const [tool] = tools;

		expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(['nifi', 'user', 'password', 'request', 'allow_changes', 'dry_run', 'confirm_plan_id']);
		expect(tool?.inputSchema.required).toEqual(['nifi', 'request']);
		expect(tool?.annotations).toEqual({ title: 'NiFi', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
		expect(tool?.description).toContain('Set allow_changes to true only when the user asked for a change');
		expect(tool?.description?.length).toBeLessThan(800);
	});

	it('refuses a stale profile instead of using an explicit fallback for a change', async () => {
		const { ai, nifi, input, vllm } = await setUp();
		const answer = await ai.ask(input({ profile: 'prod', request: 'Create a group Archive', allow_changes: true }));

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain('profile');
		expect(nifi.requests).toEqual([]);
		expect(vllm.calls).toEqual([]);
	});

	it.each(['true', 'false'])('lists the changes and their opt-in with MCP_REQUIRE_PLAN=%s', async required => {
		const { ai } = await setUp({ MCP_REQUIRE_PLAN: required });
		const { tools: [tool] } = await ai.client.listTools();

		expect(tool?.description).toContain('start, stop, enable or disable components');
		expect(tool?.description).toContain('create groups, ports, processors or controller services');
		expect(tool?.description).toContain('move components on the canvas');
		expect(tool?.description).toContain("import a flow or change a group's version");
		expect(tool?.description).toContain('set parameters or processor settings');
		expect(tool?.description).toContain('Without allow_changes, nothing changes in NiFi.');
		expect(tool?.description?.length).toBeLessThan(800);
	});

	it.each([
		['a server that may change NiFi', {}],
		['a server that requires a plan', { MCP_REQUIRE_PLAN: 'true' }],
		// The apply tool only refuses there, so nothing leads to it.
		['a read-only server', { MCP_READ_ONLY: 'true' }],
	])('leads a layout request to the preview tool on %s', async (_, env) => {
		const { ai } = await setUp(env);
		const { tools } = await ai.client.listTools();
		const described = tools[0]?.description ?? '';

		expect(described).toContain('To tidy a canvas, use nifi_layout_preview.');
		expect(described.match(/nifi_\w+/g)).toEqual(['nifi_layout_preview']);
		expect(tools.map(tool => tool.name)).toContain('nifi_layout_preview');
		expect(described.length).toBeLessThan(800);
	});

	it('tells the caller when a dry run is required', async () => {
		const { ai } = await setUp({ MCP_REQUIRE_PLAN: 'true' });
		const { tools: [tool] } = await ai.client.listTools();

		expect(tool?.description).toContain('A dry run is required');
	});

	it('says so in its description on a read-only server', async () => {
		const { ai } = await setUp({ MCP_READ_ONLY: 'true' });
		const { tools: [tool] } = await ai.client.listTools();

		expect(tool?.description).toContain('This server is read-only: it never changes NiFi.');
		expect(tool?.description).not.toContain('allow_changes');
	});
});
