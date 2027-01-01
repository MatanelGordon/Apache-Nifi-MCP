/** An analysis of the own group, and one query on its data. */
import { expect, it } from 'vitest';
import { processorOf } from './rest.js';
import type { Stage } from './stage.js';

export function analysisTests(stage: () => Stage): void {
	it('analyzes the own group and answers a query about it', async () => {
		const { own, http, call, path } = stage();
		const analysis = await call('analyze', { group: path() });

		expect(analysis.text).toMatch(new RegExp(`^# Analysis of ${own.name}\nanalysis_id [0-9a-f-]{36}`));
		expect(analysis.text).toContain('Call billing API');

		const { status } = await processorOf(http, own.seeded.invalidId);

		expect(status.runStatus).toBe('Invalid');
		const { text } = await call('query', { sql: "SELECT name FROM processors_info WHERE run_status = 'Invalid' ORDER BY name" });

		expect(text).toBe('| name |\n|---|\n| Call billing API |');
	});
}
