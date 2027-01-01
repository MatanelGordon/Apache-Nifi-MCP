import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { toolsOffered, type Turn } from '../support/fake-vllm.js';
import { lookUp, setUpCall } from '../support/nifi-call.js';

const resources = useResources();
const setUp = (env: Readonly<Record<string, string>> = {}, turns: readonly Turn[] = []) => setUpCall(resources, env, turns);

describe('what the model of this server gets', () => {
	it('never lets the model see the password', async () => {
		const { vllm, ai, input } = await setUp({}, [lookUp({ name: 'overview' }), lookUp({ name: 'overview' })]);

		await ai.ask(input());
		expect(vllm.calls.length).toBeGreaterThan(1);

		for (const call of vllm.calls) {
			expect(call.text).not.toContain(LOGIN.password);
			expect(JSON.stringify(call.headers)).not.toContain(LOGIN.password);
		}
	});

	it('offers the change tools only when changes are allowed', async () => {
		const { vllm, ai, input } = await setUp();

		await ai.ask(input());
		await ai.ask(input({ allow_changes: true }));
		const [without, withChanges] = vllm.requests.map(toolsOffered);

		expect(without).toContain('overview');
		expect(without).not.toContain('create_group');
		expect(withChanges).toEqual(expect.arrayContaining(['overview', 'set_state', 'create_group', 'create_port', 'import_flow', 'connect']));
		expect(vllm.requests[1]?.messages[0]?.content).toContain('Change only what the request asks for.');
	});

	it('never offers them on a read-only server', async () => {
		const { vllm, ai, input } = await setUp({ MCP_READ_ONLY: '1' });

		await ai.ask(input({ allow_changes: true }));
		expect(toolsOffered(vllm.requests[0])).not.toContain('create_group');
		expect(vllm.requests[0]?.messages[0]?.content).toContain('This server is read-only');
	});
});
