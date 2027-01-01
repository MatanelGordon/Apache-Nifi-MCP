/** Starting, stopping, enabling and disabling, read back from NiFi afterwards. */
import { expect, it } from 'vitest';
import { flowOf, processorOf, runningIn, stateOf } from './rest.js';
import type { Stage } from './stage.js';

export function stateTests(stage: () => Stage): void {
	it('stops and starts a processor that is in the middle of a task', async () => {
		const { own, http, call, path } = stage();
		const processor = path('Deliver', 'Slow enrich');
		const stopped = await call('set_state', { component: processor, action: 'stop' });

		expect(stopped.text).toMatch(/^Done: Processor “Slow enrich” in .*Deliver is now stopped/);
		expect(stopped.changes).toEqual([expect.stringMatching(/is now stopped/)]);
		expect(await stateOf(http, own.seeded.slowId)).toBe('STOPPED');
		expect((await processorOf(http, own.seeded.slowId)).status.aggregateSnapshot.activeThreadCount).toBe(0);

		const started = await call('set_state', { component: own.seeded.slowId, action: 'start' });

		expect(started.text).toMatch(/is now running/);
		expect(await stateOf(http, own.seeded.slowId)).toBe('RUNNING');
	});

	it('names an invalid processor as not started, with the reason', async () => {
		const { own, http, refusal, path } = stage();
		const { text, changes } = await refusal('set_state', { component: path('Billing', 'Call billing API'), action: 'start' });
		const { component } = await processorOf(http, own.seeded.invalidId);

		expect(component.validationErrors.length).toBeGreaterThan(0);
		expect(text).toMatch(/^Processor “Call billing API” in .*Billing cannot start until this is fixed:\n- /);
		expect(text).toContain(component.validationErrors[0]);
		expect(changes).toEqual([]);
		expect(component.state).toBe('STOPPED');
	});

	it('enables and disables a controller service', async () => {
		const { http, extras, call } = stage();
		const serviceState = async (): Promise<string> => (await http.get(`/controller-services/${extras.serviceId}`)).data.component.state as string;
		const enabled = await call('set_state', { component: 'Order reader', action: 'enable' });

		expect(enabled.text).toMatch(/Controller service “Order reader” .*is now enabled/);
		expect(await serviceState()).toBe('ENABLED');
		const disabled = await call('set_state', { component: extras.serviceId, action: 'disable' });

		expect(disabled.text).toMatch(/is now disabled/);
		expect(disabled.changes).toHaveLength(1);
		expect(await serviceState()).toBe('DISABLED');
	});

	it('stops and starts the whole own group, and leaves out what is invalid', async () => {
		const { own, http, call, path } = stage();
		const stopped = await call('set_state', { component: path(), action: 'stop' });

		expect(stopped.text).toMatch(/^Done: Stopped \d+ components in process group “e2e /);
		expect(await runningIn(http, own.id)).toBe(0);
		expect(await stateOf(http, own.seeded.slowId)).toBe('STOPPED');

		const started = await call('set_state', { component: path(), action: 'start' });

		expect(started.text).toMatch(/^Done: Started \d+ components in process group “e2e /);
		expect(started.text).toContain('Note: 1 invalid component is skipped.');
		expect(started.changes).toEqual([expect.stringMatching(/^Started \d+ components in process group/)]);
		const stoppedCount = Number(/Stopped (\d+) components/.exec(stopped.text)?.[1]);
		const startedCount = Number(/Started (\d+) components/.exec(started.text)?.[1]);

		expect(startedCount).toBe(stoppedCount);
		expect(await runningIn(http, own.id)).toBe(startedCount);

		for (const id of [own.seeded.slowId, own.seeded.generateId, own.seeded.failingId]) expect(await stateOf(http, id)).toBe('RUNNING');

		expect(await stateOf(http, own.seeded.invalidId)).toBe('STOPPED');
		const billing = (await flowOf(http, own.id)).processGroups.find(group => group.id === own.seeded.billingId);

		expect(billing?.runningCount).toBe(2);
	});
}
