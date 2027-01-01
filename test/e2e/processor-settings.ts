/**
 * The settings of real processors. Whether a type accepts properties of its own comes from the
 * runtime manifest on NiFi 1 and from the processor definition on NiFi 2.
 */
import { expect, it } from 'vitest';
import { flowOf, named, processorOf } from './rest.js';
import type { Stage } from './stage.js';

export function processorSettingsTests(stage: () => Stage): void {
	it('shows every setting of a processor that accepts properties of its own', async () => {
		const { own, http, call, path } = stage();
		const { text } = await call('show_processor_settings', { processor: path('Deliver', 'Slow enrich') });
		const { component } = await processorOf(http, own.seeded.slowId);

		expect(text).toContain('# Slow enrich\nprocessor “Slow enrich” in ');
		expect(text).toContain(`Type: ${component.type}, version ${component.bundle.version}`);
		expect(text).toMatch(/^State: running/m);
		expect(text).toMatch(/^Scheduling: TIMER_DRIVEN every “0 sec”, 1 concurrent task, execution node ALL/m);
		expect(text).toContain('It accepts properties of its own (dynamic properties)');
		expect(text).toMatch(/^- “Command Path”: “sleep” · .*required/m);
		expect(text).toMatch(/^- “Command Arguments”: “1”/m);
		expect(text).toMatch(/Relationships: .*“original” \(auto-terminated\)/);
	});

	it('says when a processor accepts no properties of its own', async () => {
		const { call, path } = stage();
		const { text } = await call('show_processor_settings', { processor: path('Deliver', 'Audit log') });

		expect(text).toContain('It accepts no properties of its own (dynamic properties).');
	});

	it('changes a property and the concurrent tasks of a running processor, and starts it again', async () => {
		const { own, http, call, path } = stage();
		const { text, changes } = await call('update_processor_settings', {
			processor: path('Deliver', 'Slow enrich'), properties: { 'Command Arguments': '0.5' }, concurrent_tasks: 2,
		});
		const line = /^Changed processor “Slow enrich” in .*Deliver: “Command Arguments” to “0\.5”, concurrent tasks 1 → 2; stopped and started again\.$/;

		expect(changes).toEqual([expect.stringMatching(line)]);
		expect(text).toBe(`${changes[0]}\nIt was stopped for the change and runs again.`);
		const { component } = await processorOf(http, own.seeded.slowId);

		expect(component).toMatchObject({ state: 'RUNNING', config: { concurrentlySchedulableTaskCount: 2, properties: { 'Command Arguments': '0.5' } } });
	});

	it('refuses a property the processor does not have, and changes nothing', async () => {
		const { own, http, refusal, path } = stage();
		const auditId = named((await flowOf(http, own.seeded.deliverId)).processors, 'Audit log').id;
		const audit = await processorOf(http, auditId);
		const { text, changes } = await refusal('update_processor_settings', { processor: path('Deliver', 'Audit log'), properties: { 'No such property': 'x' } });

		expect(text).toMatch(/^Processor “Audit log” in .*Deliver has no property “No such property”, and it accepts no properties of its own\. Its properties: /);
		expect(changes).toEqual([]);
		const after = await processorOf(http, auditId);

		expect(after.revision.version).toBe(audit.revision.version);
		expect(after.component.state).toBe('RUNNING');
	});
}
