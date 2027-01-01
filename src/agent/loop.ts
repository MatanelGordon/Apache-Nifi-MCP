import { z } from 'zod';
import { untilAborted } from './abort.js';
import type { ChatMessage, Llm, ToolCall, ToolSpec } from './llm.js';
import { checkCorrections, MALFORMED_STEP, prepareInScope, preview, ScopeError, type Draft } from './plans.js';
import { outOfScope, type ChangeScope, type RequestScope } from './scope.js';
import { isExpected, type AgentTool, type ToolContext } from './tool.js';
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
	/** During a dry run, collect changes here without running them. */
	readonly plan?: Draft | undefined;
	readonly context: ToolContext;
	/** Rounds of tool calls before the model has to answer. */
	readonly maxSteps: number;
	readonly signal: AbortSignal;
	readonly onProgress?: (message: string) => void;
}

/** About 4000 tokens. Small models lose track of the request behind longer results. */
export const MAX_RESULT_CHARS = 16_000;

const EMPTY_ANSWER = 'Your last answer was empty. Call a tool, or answer the request.';

/** Lets the model call tools until it answers in words. Returns that answer. */
export async function runAgent(run: AgentRun): Promise<string> {
	const specs = run.tools.map(toSpec);
	const scope: RequestScope = { request: run.request, mode: run.changeScope ?? 'named' };
	let messages: readonly ChatMessage[] = [{ role: 'system', content: run.system }, { role: 'user', content: run.request }];

	for (let step = 1; step <= run.maxSteps; step++) {
		run.signal.throwIfAborted();
		const reply = await run.llm.chat(messages, specs, run.signal);
		const answer = reply.content?.trim();

		if (reply.toolCalls.length === 0 && answer) return answer;

		if (reply.toolCalls.length === 0) {
			messages = [...messages, { role: 'assistant', content: reply.content ?? '' }, { role: 'user', content: EMPTY_ANSWER }];
			continue;
		}

		messages = [...messages, { role: 'assistant', content: reply.content, tool_calls: reply.toolCalls }];

		for (const call of reply.toolCalls) {
			run.signal.throwIfAborted();
			run.onProgress?.(`Step ${step}: ${call.function.name}`);
			const content = await callTool(run.tools, call, run.context, scope, run.plan);

			if (run.plan?.problem) return run.plan.problem;

			messages = [...messages, { role: 'tool', tool_call_id: call.id, name: call.function.name, content }];
		}
	}

	return finalAnswer(run, messages);
}

/** Out of steps: one more question, without tools, so the caller gets what was found so far. */
async function finalAnswer(run: AgentRun, messages: readonly ChatMessage[]): Promise<string> {
	run.signal.throwIfAborted();
	const last: ChatMessage = {
		role: 'user',
		content: `You have used all ${count(run.maxSteps, 'step')}, so no more tools can be called. Answer the request now with what you found, and say what is left undone.`,
	};
	const reply = await run.llm.chat([...messages, last], [], run.signal);

	return reply.content?.trim() || `The model did not come to an answer within ${count(run.maxSteps, 'step')}.`;
}

/**
 * Runs one tool call and returns what the model reads. Every problem becomes text the model
 * can act on, so the loop goes on: an unknown tool, arguments of the wrong form, an expected error,
 * a change to something the request does not name. A failed change ends a dry run.
 */
export async function callTool(tools: readonly AgentTool[], call: ToolCall, context: ToolContext, scope: RequestScope, plan?: Draft): Promise<string> {
	const tool = tools.find(candidate => candidate.name === call.function.name);
	const wrongArguments = (problem: string): string => {
		// An unknown tool might have been another change. Never offer just the steps that worked.
		if (plan && (!tool || tool.changesNiFi)) {
			plan.problem ??= tool ? MALFORMED_STEP : 'The model requested an unavailable tool, so no plan was made. Send the same dry run again.';
		}

		return problem;
	};

	if (!tool) return wrongArguments(`Error: there is no tool called “${call.function.name}”. The tools are: ${tools.map(candidate => candidate.name).join(', ')}.`);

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

			return message;
		}

		return wrongArguments(message);
	}

	try {
		if (plan && tool.changesNiFi) {
			checkCorrections(plan, tool.name, args);

			return cut(await preview(plan, tool, parsed.data, context, scope));
		}

		if (tool.changesNiFi && tool.prepare) {
			const change = await prepareInScope(tool, parsed.data, context, scope);

			context.signal.throwIfAborted();

			return cut(typeof change === 'string' ? change : await change.run());
		}

		const refusal = await outOfScope(tool, parsed.data, context, scope);

		if (refusal) return refusal;

		const work = tool.run(parsed.data, context);

		// A change runs to its end, so that the log says what it did. Anything else can be left behind.
		return cut(await (tool.changesNiFi ? work : untilAborted(work, context.signal)));
	} catch (error) {
		if (context.signal.aborted) throw context.signal.reason;

		if (error instanceof ScopeError) return error.message;

		if (isExpected(error)) return `Error: ${error.message}`;

		console.error(`The tool ${tool.name} failed:`, error);

		return `Error: the tool ${tool.name} failed unexpectedly. Try another way, or say in your answer that this part could not be done.`;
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

function cut(text: string): string {
	if (text.length <= MAX_RESULT_CHARS) return text;

	return `${text.slice(0, MAX_RESULT_CHARS)}\n\n[Cut: the result has ${text.length} characters and only the first ${MAX_RESULT_CHARS} are shown. Ask for less, such as a smaller group, a narrower search or fewer rows.]`;
}
