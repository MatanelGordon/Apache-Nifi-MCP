import { z } from 'zod';
import { untilAborted } from './abort.js';
import { decideCall, DecisionError, refusedTooOften, withTargetsOnce, type DecisionSettings, type Rejection } from './decision.js';
import { compactHistory, estimateTokens, toolResult } from './context.js';
import { ContextLengthError, LlmError, type ChatMessage, type Llm, type ToolCall, type ToolSpec } from './llm.js';
import { checkCorrections, MALFORMED_STEP, prepareInScope, preview, ScopeError, type Draft } from './plans.js';
import { outOfScope, type ChangeScope, type RequestScope } from './scope.js';
import { errorDetail, isExpected, type AgentTool, type ToolContext } from './tool.js';
import { count } from './words.js';

export interface AgentRun {
	readonly llm: Llm;
	readonly tools: readonly AgentTool[];
	/** See `prompt.ts`. */
	readonly system: string;
	/** What the caller wants, in plain words. Only what it names can be changed. */
	readonly request: string;
	/** `named` when left out: see `scope.ts`. */
	readonly changeScope?: ChangeScope;
	/** Only when the decision layer is on: see `decision.ts`. */
	readonly decision?: DecisionSettings | undefined;
	/** During a dry run, collect changes here without running them. */
	readonly plan?: Draft | undefined;
	readonly context: ToolContext;
	/** Rounds of tool calls before the model has to answer. */
	readonly maxSteps: number;
	/** Estimated tokens for the messages, including the original request. */
	readonly contextTokens: number;
	readonly signal: AbortSignal;
	readonly onProgress?: (message: string) => void;
}

export { MAX_RESULT_CHARS } from './context.js';

const EMPTY_ANSWER = 'Your last answer was empty. Call a tool, or answer the request.';
const TOO_SMALL = 'The instructions and request need more room. Shorten the request or raise AGENT_CONTEXT_TOKENS.';
const COMPACTED = 'Shortened the history to fit the context of the model.';

/** Lets the model call tools until it answers in words. Returns that answer. */
export async function runAgent(run: AgentRun): Promise<string> {
	run.signal.throwIfAborted();
	const specs = run.tools.map(toSpec);
	const scope: RequestScope = { request: run.request, mode: run.changeScope ?? 'named' };
	const judge = run.decision && run.llm;
	// For the whole request, so that a model cannot go on forever by mixing right and wrong calls.
	let refusedRounds = 0;
	let messages: readonly ChatMessage[] = [{ role: 'system', content: run.system }, { role: 'user', content: run.request }];

	// Even after dropping every step, the final instruction needs room. Find out before a tool can change NiFi.
	if (estimateTokens([...messages, ...finalPrompt(run, 'steps', false, run.maxSteps)]) > run.contextTokens) {
		throw new LlmError(TOO_SMALL);
	}

	for (let step = 1; step <= run.maxSteps; step++) {
		run.signal.throwIfAborted();
		const history = compactHistory(messages, run.contextTokens);

		if (!history) return finalAnswer(run, messages, 'context');

		if (history !== messages) run.onProgress?.(COMPACTED);

		messages = history;
		let reply;

		try {
			reply = await run.llm.chat(messages, specs, run.signal);
		} catch (error) {
			if (!(error instanceof ContextLengthError)) throw error;

			return finalAnswer(run, messages, 'context', estimateTokens(messages));
		}

		const answer = (run.context.mask?.(reply.content ?? '') ?? reply.content ?? '').trim();

		if (reply.toolCalls.length === 0 && answer) return answer;

		if (reply.toolCalls.length === 0) {
			messages = [...messages, { role: 'assistant', content: reply.content ?? '' }, { role: 'user', content: EMPTY_ANSWER }];
			continue;
		}

		messages = [...messages, { role: 'assistant', content: reply.content, tool_calls: reply.toolCalls }];
		let rejection: Rejection | undefined;

		for (const call of reply.toolCalls) {
			run.signal.throwIfAborted();
			run.onProgress?.(`Step ${step}: ${call.function.name}`);
			const result = await runTool(run.tools, call, run.context, scope, run.plan, judge);

			if (run.plan?.problem) return run.plan.problem;

			if ('role' in result) {
				messages = [...messages, result];
			} else {
				rejection = result;
				messages = [...messages, toolResult(call, result.content)];
			}
		}

		if (rejection && run.decision && ++refusedRounds >= run.decision.maxRounds) throw refusedTooOften(run.request, refusedRounds, rejection);
	}

	return finalAnswer(run, messages, 'steps');
}

// A tool can fail after writing to NiFi. Keep the warning even when the result itself has to go.
function changeNotice(recorded: boolean, failed: boolean): string {
	if (!recorded) return 'No change recorded. Check NiFi before trying again.';

	return failed ? 'Change may be partial. Do not repeat it.' : 'Change recorded. Do not repeat it.';
}

function finalPrompt(run: AgentRun, limit: 'steps' | 'context', hasResults: boolean, omitted: number): readonly ChatMessage[] {
	const reason = limit === 'steps' ? `You have used all ${count(run.maxSteps, 'step')}` : 'The context is full';
	const missing = omitted ? ` Left out ${count(omitted, 'earlier step')} to save room. The server lists changes. Do not claim that nothing changed.` : '';

	// With no tool round, separate the two user messages and make the lack of evidence clear.
	if (!hasResults) {
		return [
			{ role: 'assistant', content: 'No tool results are available.' },
			{ role: 'user', content: `${reason}. Answer without tools. Say what is unknown or undone.${missing}` },
		];
	}

	return [{
		role: 'user',
		content: `${reason}, so no more tools can be called. Answer the request now with what you found, and say what is left undone.${missing}`,
	}];
}

/** One more question, without tools, so the caller gets what was found so far. */
async function finalAnswer(run: AgentRun, messages: readonly ChatMessage[], limit: 'steps' | 'context', refusedTokens?: number): Promise<string> {
	run.signal.throwIfAborted();
	// Empty replies and their reminders to call tools are useless once tools are disabled.
	const rounds = messages.filter(message => message.role === 'tool' || (message.role === 'assistant' && message.tool_calls?.length));
	const starts = rounds.flatMap((message, index) => message.role === 'assistant' ? [index] : []);
	const opening = messages.slice(0, 2);
	const fallback = [...opening, ...finalPrompt(run, limit, false, starts.length)];
	// A real token count can exceed the estimate. Try once with half the refused history and no tools.
	const budget = refusedTokens === undefined ? run.contextTokens : Math.max(estimateTokens(fallback), Math.floor(refusedTokens / 2));
	let history: readonly ChatMessage[] = fallback;
	let shortened = true;

	// Leave out whole steps before cutting into the last findings. Never split a call from its results.
	for (const [omitted, start] of starts.entries()) {
		const question = [...opening, ...rounds.slice(start), ...finalPrompt(run, limit, true, omitted)];

		if (estimateTokens(question) <= budget) {
			history = question;
			shortened = omitted > 0;
			break;
		}

		if (omitted === starts.length - 1) history = compactHistory(question, budget, 'final') ?? fallback;
	}

	if (shortened || rounds.length < messages.length - 2) run.onProgress?.(COMPACTED);

	let reply;

	try {
		reply = await run.llm.chat(history, [], run.signal);
	} catch (error) {
		if (!(error instanceof ContextLengthError) || refusedTokens !== undefined || history === fallback) throw error;

		return finalAnswer(run, messages, limit, estimateTokens(history));
	}

	return (run.context.mask?.(reply.content ?? '') ?? reply.content ?? '').trim() || (limit === 'steps'
		? `The model did not come to an answer within ${count(run.maxSteps, 'step')}.`
		: 'The model ran out of context before it could answer. Ask for less at a time.');
}

/**
 * Runs one tool call and returns what the model reads. Every problem becomes text the model
 * can act on, so the loop goes on: an unknown tool, arguments of the wrong form, an expected error,
 * a change to something the request does not name. With a `judge`, the decision layer is on: a call
 * it rejects comes back as such, to be counted. Only cancellation, or a decision that cannot be made, ends the loop.
 * A failed change ends a dry run.
 */
export async function callTool(tools: readonly AgentTool[], call: ToolCall, context: ToolContext, scope: RequestScope, plan?: Draft, judge?: Llm): Promise<string | Rejection> {
	const result = await runTool(tools, call, context, scope, plan, judge);

	return 'role' in result ? result.content ?? '' : result;
}

async function runTool(tools: readonly AgentTool[], call: ToolCall, context: ToolContext, scope: RequestScope, plan?: Draft, judge?: Llm): Promise<ChatMessage | Rejection> {
	const tool = tools.find(candidate => candidate.name === call.function.name);

	if (!tool) {
		if (plan) {
			plan.problem ??= 'The model requested an unavailable tool, so no plan was made. Send the same dry run again.';
		}

		return toolResult(call, `Error: there is no tool called \u201C${call.function.name}\u201D. The tools are: ${tools.map(candidate => candidate.name).join(', ')}.`, 'Unknown tool. Choose a listed tool.');
	}

	const before = context.changes.lines().length;
	const mask = (text: string) => context.mask?.(text) ?? text;
	const answer = (content: string, failed = false) => {
		if (tool.changesNiFi) return toolResult(call, mask(content), changeNotice(context.changes.lines().length > before, failed));

		return toolResult(call, mask(content), failed ? 'Read failed. Check the call before trying again.' : undefined);
	};
	const wrongArguments = (problem: string) => {
		if (plan && tool.changesNiFi) {
			plan.problem ??= MALFORMED_STEP;
		}

		return answer(problem, true);
	};
	const args = parseArguments(call.function.arguments);

	if (args === undefined) return wrongArguments(`Error: the arguments of ${tool.name} are not a JSON object. ${fieldsOf(tool)}`);

	const parsed = z.object(tool.input).safeParse(args);

	if (!parsed.success) {
		const problems = parsed.error.issues.map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`);
		const unknown = Object.keys(args).filter(key => !(key in tool.input));
		const extra = unknown.length > 0 ? ` Unknown fields: ${unknown.join(', ')}.` : '';
		const message = `Error: wrong arguments for ${tool.name}. ${problems.join('; ')}.${extra} ${fieldsOf(tool)}`;
		const [issue, ...others] = parsed.error.issues;
		const field = issue?.path[0];

		// Only allow correcting a choice like the action or port direction. Never guess a missing target.
		if (plan && tool.changesNiFi && others.length === 0 && unknown.length === 0 && typeof field === 'string' && tool.input[field] instanceof z.ZodEnum) {
			plan.corrections = [...plan.corrections, { name: tool.name, field, args }];

			return toolResult(call, message);
		}

		return wrongArguments(message);
	}

	try {
		if (plan && tool.changesNiFi) {
			checkCorrections(plan, tool.name, args);

			return toolResult(call, await preview(plan, tool, parsed.data, context, scope));
		}

		const checked = judge && tool.decide ? withTargetsOnce(tool) : tool;
		const refusal = await outOfScope(checked, parsed.data, context, scope);

		if (refusal) return toolResult(call, refusal, 'Change refused. Explain the scope limit. Do not retry.');

		const rejection = judge && tool.decide ? await decideCall(judge, checked, parsed.data, context, scope.request) : null;

		if (rejection) return rejection;

		if (tool.changesNiFi && tool.prepare) {
			const change = await prepareInScope(tool, parsed.data, context, scope);

			context.signal.throwIfAborted();

			return answer(typeof change === 'string' ? change : await change.run());
		}

		const work = tool.run(parsed.data, context);

		// A change runs to its end, so that the log says what it did. Anything else can be left behind.
		return answer(await (tool.changesNiFi ? work : untilAborted(work, context.signal)));
	} catch (error) {
		if (context.signal.aborted) throw context.signal.reason;

		if (error instanceof DecisionError) throw error;

		if (error instanceof ScopeError) return answer(error.message);

		if (isExpected(error)) return answer(`Error: ${error.message}`, true);

		console.error(`The tool ${tool.name} failed:`, errorDetail(error, context.mask));

		return answer(`Error: the tool ${tool.name} failed unexpectedly. Try another way, or say in your answer that this part could not be done.`, true);
	}
}

export function toSpec(tool: AgentTool): ToolSpec {
	const { $schema: _, ...parameters } = z.toJSONSchema(z.object(tool.input), { io: 'input' });

	return { type: 'function', function: { name: tool.name, description: tool.description, parameters } };
}

/** Small models send no arguments as an empty text, and some wrap the object in a second layer of JSON. */
function parseArguments(text: string): Record<string, unknown> | undefined {
	if (!text.trim()) return {};

	try {
		const value = JSON.parse(text) as unknown;
		const unwrapped = typeof value === 'string' ? JSON.parse(value) as unknown : value;

		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The preceding checks establish a non-array object; property values stay unknown.
		return typeof unwrapped === 'object' && unwrapped !== null && !Array.isArray(unwrapped) ? unwrapped as Record<string, unknown> : undefined;
	} catch {
		return undefined;
	}
}

function fieldsOf(tool: AgentTool): string {
	const names = Object.keys(tool.input);

	if (names.length === 0) return `${tool.name} takes no arguments: send {}.`;

	const required = new Set(z.toJSONSchema(z.object(tool.input), { io: 'input' }).required);

	return `Fields of ${tool.name}: ${names.map(name => required.has(name) ? `${name} (required)` : name).join(', ')}.`;
}
