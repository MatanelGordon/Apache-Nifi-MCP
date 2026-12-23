import { describeError } from 'nifi-analyzer';
import type { PlannedStep } from './plan.js';
import { singleLine, type Found } from './resolve.js';

interface StepText {
	/** What the plan said it would do. */
	readonly summary: string;
	readonly warnings: readonly string[];
}
/** `result` says what NiFi did. */
export interface DoneStep extends StepText { readonly state: 'done'; readonly result: string }
/** `result` says why it did not work. */
export interface FailedStep extends StepText { readonly state: 'failed'; readonly result: string }
export interface SkippedStep extends StepText { readonly state: 'skipped'; readonly result: null }
export type StepOutcome = DoneStep | FailedStep | SkippedStep;

export type RunOutcome =
	| { readonly state: 'done'; readonly steps: readonly DoneStep[]; readonly error: null }
	/** What is done before the failed step stays done. */
	| { readonly state: 'failed'; readonly steps: readonly StepOutcome[]; readonly error: string };

/**
 * Runs planned steps in order, at once. Stops at the first one that fails.
 * `onRan` hears of every step that ran, done or failed, as soon as it has.
 */
export async function runSteps(planned: readonly PlannedStep[], onRan: (step: DoneStep | FailedStep) => void = () => undefined, requireComplete = false): Promise<RunOutcome> {
	const created = new Map<string, Found>();
	let done: readonly DoneStep[] = [];
	for (const step of planned) {
		try {
			const result = await step.run(created, requireComplete);
			if (step.label && result.created) created.set(step.label, result.created);
			const finished: DoneStep = { ...textOf(step), state: 'done', result: result.text };
			done = [...done, finished];
			onRan(finished);
		} catch (error) {
			const failed: FailedStep = { ...textOf(step), state: 'failed', result: describeError(error) };
			onRan(failed);
			const skipped = planned.slice(done.length + 1).map((later): SkippedStep => ({ ...textOf(later), state: 'skipped', result: null }));
			return { state: 'failed', steps: [...done, failed, ...skipped], error: failed.result };
		}
	}
	return { state: 'done', steps: done, error: null };
}

/** Names from NiFi can hold line breaks and invisible characters. */
const textOf = (step: PlannedStep): StepText => ({ summary: singleLine(step.summary), warnings: step.warnings.map(singleLine) });
