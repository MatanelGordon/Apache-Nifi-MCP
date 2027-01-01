/**
 * One call of the `nifi` tool over HTTP, as an AI client makes it: the server signs in to the
 * real NiFi, a scripted model reads and changes, and the server lists what changed.
 */
import { expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startApp } from '../support/app.js';
import { startFakeVllm, toolResults } from '../support/fake-vllm.js';
import { connectTo } from '../support/mcp.js';
import { flowOf, named, startByHand, stateOf } from './rest.js';
import type { Stage } from './stage.js';

/** An unsecured NiFi ignores a login, so the cluster gets one too, to show that it never reaches the model either. */
const STAND_IN = { user: 'e2e', password: 'e2e-stand-in-password' } as const;

export function wholeCallTests(stage: () => Stage): void {
	const resources = useResources('each');

	it('reads and changes NiFi through the nifi tool, and lists the change under the answer', async () => {
		const { target, own, http, path } = stage();
		const auditId = named((await flowOf(http, own.seeded.deliverId)).processors, 'Audit log').id;
		const processor = path('Deliver', 'Audit log');
		const vllm = await startFakeVllm(resources, {
			turns: [
				{ calls: [{ name: 'show_component', arguments: { component: processor } }] },
				{ calls: [{ name: 'set_state', arguments: { component: processor, action: 'stop' } }] },
				{ text: 'Audit log was running; it is stopped now.' },
			],
		});
		const app = await startApp(resources, { VLLM_URL: vllm.url });
		const ai = await connectTo(resources, app.url);
		const login = target.password ? { user: target.username ?? '', password: target.password } : STAND_IN;

		const answer = await ai.ask({ nifi: `${target.url}/nifi`, ...login, request: 'Stop the processor Audit log in Deliver.', allow_changes: true });

		expect(answer.isError).toBe(false);
		expect(answer.text).toMatch(/^Audit log was running; it is stopped now\.\n\nChanges made in NiFi:\n- Processor “Audit log” in .*Deliver is now stopped\.?$/);
		expect(await stateOf(http, auditId)).toBe('STOPPED');

		const [, second, last] = vllm.requests;

		expect(toolResults(second)[0]).toContain(`id ${auditId}`);
		expect(toolResults(last)[1]).toMatch(/^Done: Processor “Audit log” .* is now stopped/);
		expect(vllm.turnsLeft).toBe(0);

		for (const call of vllm.calls) expect(JSON.stringify(call)).not.toContain(login.password);

		await startByHand(http, auditId);
	});
}
