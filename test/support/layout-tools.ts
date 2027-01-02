import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { startFakeBuildingNiFi } from './fake-building.js';
import { startFakeVllm, type Turn } from './fake-vllm.js';
import { connectDirectly } from './mcp.js';

/** An AI client that calls the two layout tools, with a fake NiFi and a scripted model behind them. */
export async function setUpLayoutTools(resources: Resources, { turns = [], env = {} }: { readonly turns?: readonly Turn[]; readonly env?: Readonly<Record<string, string>> } = {}) {
	const nifi = await startFakeBuildingNiFi(resources);
	const ids = addSampleFlow(nifi);
	const vllm = await startFakeVllm(resources, { turns });
	const ai = await connectDirectly(resources, { VLLM_URL: vllm.url, VLLM_MODEL: 'test-model', ...env });
	const call = async (name: string, input: Readonly<Record<string, unknown>>) => {
		// As in the browser, as the description of the field says.
		const result = await ai.client.callTool({ name, arguments: { nifi: `${nifi.url}/nifi`, ...input } });

		return { text: (result.content as readonly { readonly text: string }[])[0]?.text ?? '', isError: result.isError === true };
	};
	const preview = async (classify_notes = false, group = 'Deliver') => {
		const answer = await call('nifi_layout_preview', { group, classify_notes });
		const id = /^preview_id: (\S+)$/m.exec(answer.text)?.[1] ?? '';

		return { ...answer, id, html: ai.services.previewHtmlCache.get(id) ?? '' };
	};

	return { nifi, ids, vllm, ai, services: ai.services, preview, apply: (preview_id: string, option: string) => call('nifi_layout_apply', { preview_id, option }) };
}
