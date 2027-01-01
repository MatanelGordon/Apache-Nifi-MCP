import type { NiFiClient } from 'nifi-analyzer';
import { planSteps } from '../../src/changes/plan.js';
import { runSteps, type RunOutcome } from '../../src/changes/run.js';
import { stepSchema, type Step } from '../../src/changes/steps.js';

/** Steps as a caller writes them, with the defaults filled in. */
export const steps = (...written: readonly object[]): Step[] => written.map(step => stepSchema.parse(step));

/** What a plan says it will do. */
export async function preview(client: NiFiClient, ...written: readonly object[]): Promise<{ readonly summaries: readonly string[]; readonly warnings: readonly string[] }> {
	const planned = await planSteps(client, steps(...written));

	return { summaries: planned.map(step => step.summary), warnings: planned.flatMap(step => step.warnings) };
}

/** Plans the steps and runs them at once, as the change tools do. */
export async function carryOut(client: NiFiClient, ...written: readonly object[]): Promise<RunOutcome> {
	return runSteps(await planSteps(client, steps(...written)));
}
