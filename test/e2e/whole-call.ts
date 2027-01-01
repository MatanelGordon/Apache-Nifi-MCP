/**
 * Calls of the `nifi` tool over HTTP, as an AI client makes it: the server signs in to the
 * real NiFi, a scripted model reads and changes, and the server lists what changed.
 */
import { expect, it } from 'vitest';
import { useResources, type Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startApp } from '../support/app.js';
import { startFakeVllm, toolResults, type ScriptedCall } from '../support/fake-vllm.js';
import { connectTo } from '../support/mcp.js';
import { parametersOf } from './parameters.js';
import { flowOf, named, startByHand, stateOf } from './rest.js';
import { PARAMETER, type Stage } from './stage.js';

/** An unsecured NiFi ignores a login, so the cluster gets one too, to show that it never reaches the model either. */
const STAND_IN = { user: 'e2e', password: 'e2e-stand-in-password' } as const;

export async function dryRun(resources: Resources, { target }: Stage, request: string, calls: readonly ScriptedCall[]) {
	const vllm = await startFakeVllm(resources, { turns: [{ calls }, { text: 'Ready.' }] });
	const app = await startApp(resources, { VLLM_URL: vllm.url, MCP_REQUIRE_PLAN: 'true' });
	const ai = await connectTo(resources, app.url);
	const login = target.password ? { user: target.username ?? '', password: target.password } : STAND_IN;
	const input = { nifi: `${target.url}/nifi`, ...login, request, allow_changes: true };
	const answer = await ai.ask({ ...input, dry_run: true });

	expect(answer.text).toContain('Nothing was changed in NiFi.');

	return {
		answer,
		async confirm() {
			const id = /^plan_id: ([0-9a-f-]{36})$/m.exec(answer.text)?.[1];

			if (!id) throw new Error(`No plan to confirm: ${answer.text}`);

			const turns = vllm.requests.length;
			const result = await ai.ask({ ...input, confirm_plan_id: id });

			expect(vllm.requests).toHaveLength(turns);

			return result;
		},
	};
}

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

	it('confirms a stop and independent additions to the same canvas', async () => {
		const current = stage();
		const { own, http, path } = current;
		const auditId = named((await flowOf(http, own.seeded.deliverId)).processors, 'Audit log').id;
		const groups = ['Planned East', 'Planned West'];
		const port = 'planned input';
		const { answer, confirm } = await dryRun(resources, current, `Stop Audit log and add Planned East, Planned West and planned input in ${own.name}`, [
			{ name: 'set_state', arguments: { component: path('Deliver', 'Audit log'), action: 'stop' } },
			...groups.map(name => ({ name: 'create_group', arguments: { name, parent: path() } })),
			{ name: 'create_port', arguments: { name: port, group: path(), direction: 'input' } },
		]);

		expect(answer.isError).toBe(false);
		expect(answer.text).toContain('4. Create input port');
		const before = await flowOf(http, own.id);

		expect(before.processGroups.some(group => groups.includes(group.component.name))).toBe(false);
		expect((before.inputPorts ?? []).some(item => item.component.name === port)).toBe(false);
		expect(await stateOf(http, auditId)).toBe('RUNNING');

		try {
			const result = await confirm();

			expect(result).toMatchObject({ isError: false });
			const after = await flowOf(http, own.id);

			for (const name of groups) named(after.processGroups, name);

			named(after.inputPorts, port);
			expect(await stateOf(http, auditId)).toBe('STOPPED');
		} finally {
			if (await stateOf(http, auditId) === 'STOPPED') await startByHand(http, auditId);
		}
	});

	it('refuses to create a port and stop its group in one plan', async () => {
		const current = stage();
		const { own, http, path } = current;
		const group = path('Ingest');
		const { answer } = await dryRun(resources, current, 'Add input port incoming to Ingest and stop Ingest', [
			{ name: 'create_port', arguments: { group, direction: 'input', name: 'incoming' } },
			{ name: 'set_state', arguments: { component: group, action: 'stop' } },
		]);

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain('Two steps would change the same thing.');
		expect(answer.text).not.toContain('plan_id');
		const { inputPorts } = await flowOf(http, own.seeded.ingestId);

		expect((inputPorts ?? []).some(item => item.component.name === 'incoming')).toBe(false);
		expect(await stateOf(http, own.seeded.generateId)).toBe('RUNNING');
	});

	it('refuses a parameter update followed by a stop of the processor NiFi would restart', async () => {
		const current = stage();
		const { http, extras, path } = current;
		const greeting = async () => (await parametersOf(current)).get(PARAMETER.name)?.value;
		const before = await greeting();

		expect(before).not.toBe('hi there');
		const { answer } = await dryRun(resources, current, 'Set greeting to hi there and stop Greeter', [
			{ name: 'set_parameters', arguments: { context: extras.contextName, parameters: [{ name: PARAMETER.name, value: 'hi there' }] } },
			{ name: 'set_state', arguments: { component: path('Greeter'), action: 'stop' } },
		]);

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain('Two steps would change the same thing.');
		expect(answer.text).not.toContain('plan_id');
		expect(await greeting()).toBe(before);
		expect(await stateOf(http, extras.greeterId)).toBe('RUNNING');
	});
}
