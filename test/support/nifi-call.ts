/** One call of the `nifi` tool, end to end: a fake NiFi with a login, a scripted model, and the server in between. */
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import type { FakeNiFi } from '../../nifi-analyzer/test/support/fake-nifi.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeVllm, type ChatBody, type ScriptedCall, type Turn } from './fake-vllm.js';
import { connectDirectly } from './mcp.js';

/** Calls the tool once, then answers with what it returned. */
export const lookUp = (call: ScriptedCall): Turn => (request: ChatBody) => {
	const last = request.messages.at(-1);

	return last?.role === 'tool' ? { text: `Found: ${last.content ?? ''}` } : { calls: [call] };
};

/** `env` holds settings of the server. VLLM_URL points at the scripted model. */
export async function setUpCall(resources: Resources, env: Readonly<Record<string, string>> = {}, turns: readonly Turn[] = []) {
	const nifi = await resources.nifi({ login: LOGIN });
	const ids = addSampleFlow(nifi);
	const vllm = await startFakeVllm(resources, { turns });
	const ai = await connectDirectly(resources, { VLLM_URL: vllm.url, ...env });
	/** The arguments of a call, for any NiFi. */
	const inputFor = (target: FakeNiFi, more: Readonly<Record<string, unknown>> = {}) => ({
		nifi: `${target.url}/nifi`, user: LOGIN.username, password: LOGIN.password, request: 'What is in the flow?', ...more,
	});

	return { nifi, ids, vllm, ai, inputFor, input: (more: Readonly<Record<string, unknown>> = {}) => inputFor(nifi, more) };
}
