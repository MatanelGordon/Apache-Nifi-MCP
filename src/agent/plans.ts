import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ChangeError, singleLine } from '../changes/resolve.js';
import { untilAborted } from './abort.js';
import { outOfScope, type RequestScope } from './scope.js';
import { isExpected, type AgentTool, type PreparedChange, type ToolContext } from './tool.js';

/** Only data crosses from one call to the next. In particular, never keep a signed-in client or a function that uses it. */
export interface PlannedCall {
	readonly name: string;
	readonly args: Record<string, unknown>;
	readonly summary: string;
	readonly basis: string;
}

export const MALFORMED_STEP = 'The model sent a malformed step, so no plan was made. Send the same dry run again.';

export interface Draft {
	/** An invalid choice such as "halt" can be corrected for the same target. */
	corrections: readonly { readonly name: string; readonly field: string; readonly args: Record<string, unknown> }[];
	readonly calls: PlannedCall[];
	readonly touched: Set<string>;
	readonly read: Set<string>;
	/** Last no-op, so the server can explain an empty plan itself. */
	reason?: string;
	problem?: string;
}

export function startPlan(): Draft {
	return { calls: [], corrections: [], touched: new Set(), read: new Set() };
}

// Another valid call of the same tool might be for a different part of the request.
export function checkCorrections(draft: Draft, name: string, args: Record<string, unknown>): void {
	draft.corrections = draft.corrections.filter(step => step.name !== name
		|| !isDeepStrictEqual({ ...step.args, [step.field]: args[step.field] }, args));
}

// oxlint-disable-next-line unicorn/custom-error-definition -- ScopeError intentionally inherits the public ChangeError name.
export class ScopeError extends ChangeError {}

export async function prepareInScope(tool: AgentTool, args: Record<string, unknown>, context: ToolContext, scope: RequestScope): Promise<PreparedChange | string> {
	if (!tool.changesNiFi || !tool.prepare) throw new ChangeError(`${tool.name} cannot be planned. Run it directly if allowed.`);

	const change = await untilAborted(tool.prepare(args, context), context.signal);

	context.signal.throwIfAborted();
	const resolved = typeof change === 'string' ? args : { ...args, ...change.references };
	const refusal = await outOfScope(tool, resolved, context, scope);

	if (refusal) throw new ScopeError(refusal);

	return change;
}

/** A failed check leaves the request incomplete, even when it came before the first successful check. */
export async function preview(draft: Draft, tool: AgentTool, args: Record<string, unknown>, context: ToolContext, scope: RequestScope): Promise<string> {
	if (draft.problem) return draft.problem;

	const repeat = draft.calls.find(call => call.name === tool.name && isDeepStrictEqual(call.args, args));

	if (repeat) return `Already planned: ${repeat.summary}\nNothing has changed yet.`;

	try {
		const change = await prepareInScope(tool, args, { ...context, forPlan: true }, scope);

		if (typeof change === 'string') {
			draft.reason = change;

			return change;
		}

		if (change.touches.some(id => draft.touched.has(id) || draft.read.has(id)) || change.reads?.some(id => draft.touched.has(id))) {
			throw new ChangeError('Two steps would change the same thing.');
		}

		for (const id of change.reads ?? []) draft.read.add(id);

		for (const id of change.touches) draft.touched.add(id);

		const summary = singleLine(change.summary);

		draft.calls.push({ name: tool.name, args, summary, basis: change.basis });

		return `Would do: ${summary}\nNothing has changed yet.`;
	} catch (error) {
		const why = isExpected(error) ? error.message : 'The change could not be checked.';

		draft.problem = draft.calls.length === 0
			? `No changes were planned. ${why} Check the request and make a new dry run.`
			: `These steps cannot be planned together. ${why} Each step must work before any of the others run. Ask for separate dry runs, or run the changes directly if allowed.`;

		if (isExpected(error)) return draft.problem;

		throw error;
	}
}

/** Rebuild each change just before running it. Even the same name can now mean another component. */
export async function replay(calls: readonly PlannedCall[], tools: readonly AgentTool[], context: ToolContext, scope: RequestScope): Promise<void> {
	for (const [index, call] of calls.entries()) {
		context.signal.throwIfAborted();
		context.progress(`Step ${index + 1}: ${call.name}`);

		try {
			const tool = tools.find(candidate => candidate.name === call.name);

			if (!tool) throw new ChangeError(`${call.name} is no longer available.`);

			const parsed = z.object(tool.input).safeParse(call.args);

			if (!parsed.success) throw new ChangeError(`The arguments of ${call.name} are no longer valid.`);

			const change = await prepareInScope(tool, parsed.data, { ...context, forPlan: true }, scope);

			if (typeof change === 'string' || change.basis !== call.basis || singleLine(change.summary) !== call.summary) {
				throw new ChangeError('The live flow no longer matches the plan.');
			}

			// Once a write starts, wait for the change log even on cancellation.
			context.signal.throwIfAborted();
			await change.run(true);
		} catch (error) {
			if (!isExpected(error)) throw error;

			throw new ChangeError(`Plan stopped at step ${index + 1} (${call.name}): ${error.message} Check the change log and make a new dry run.`);
		}
	}
}
