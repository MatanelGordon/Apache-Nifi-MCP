import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { setUpCall } from '../support/nifi-call.js';

const resources = useResources();
const setUp = (env: Readonly<Record<string, string>> = {}) => setUpCall(resources, env);

describe('what AI clients see', () => {
	it('is the only tool, with five fields, and says that it may change NiFi', async () => {
		const { ai } = await setUp();
		const { tools } = await ai.client.listTools();

		expect(tools.map(tool => tool.name)).toEqual(['nifi']);
		const [tool] = tools;

		expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(['nifi', 'user', 'password', 'request', 'allow_changes']);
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

	it('says so in its description on a read-only server', async () => {
		const { ai } = await setUp({ MCP_READ_ONLY: 'true' });
		const { tools: [tool] } = await ai.client.listTools();

		expect(tool?.description).toContain('This server is read-only: it never changes NiFi.');
		expect(tool?.description).not.toContain('allow_changes');
	});
});
