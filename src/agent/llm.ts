/**
 * The model of this server, reached through the OpenAI-compatible API of vLLM. Any server with
 * that API and tool calling works.
 */
// oxlint-disable-next-line eslint/max-classes-per-file -- These closely related errors form the model client's error hierarchy.
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { untilAborted } from './abort.js';
import { createDecisionRequest, DEFAULT_DECISION_REQUEST, type DecisionRequestSettings, type Posted } from './decision-request.js';
import { LlmError } from './llm-error.js';
import { mergeBody } from './merge-body.js';
import { count, seconds } from './words.js';

export { LlmError } from './llm-error.js';

export interface ToolCall {
	readonly id: string;
	readonly type: 'function';
	readonly function: { readonly name: string; readonly arguments: string };
}

export type ChatMessage =
	| { readonly role: 'system' | 'user'; readonly content: string }
	| { readonly role: 'assistant'; readonly content: string | null; readonly tool_calls?: readonly ToolCall[] }
	| { readonly role: 'tool'; readonly tool_call_id: string; readonly name: string; readonly content: string };

export interface ToolSpec {
	readonly type: 'function';
	readonly function: { readonly name: string; readonly description: string; readonly parameters: object };
}

export interface Reply { readonly content: string | null; readonly toolCalls: readonly ToolCall[] }

export interface Llm {
	/** Where the model is, for messages. Never contains the token. */
	readonly address: string;
	/** Without tools, the model can only answer in words. */
	chat(messages: readonly ChatMessage[], tools: readonly ToolSpec[], signal: AbortSignal): Promise<Reply>;
	/** Asks one question that the prompt wants answered with Y or N. Throws `UnclearAnswer` when the model answers neither. */
	decide(prompt: string, signal: AbortSignal): Promise<Decision>;
}

export interface Decision {
	readonly yes: boolean;
	/** What the model wrote, as it came. */
	readonly answer: string;
	/** What it took to get there, to check a server with. */
	readonly tries?: number;
	readonly tokens?: number | undefined;
	readonly fields?: readonly string[];
}

// Sending the same messages again will fail. The agent can try a smaller question without tools.
export class ContextLengthError extends LlmError {
	override readonly name = 'ContextLengthError';
}

/** HTTP 400 or 422: the server does not take the request as it is. */
class BadRequestError extends LlmError {
	override readonly name = 'BadRequestError';
	/** Private, so that a log of the error does not show what the server said. */
	readonly #body: string;

	constructor(message: string, body: string) {
		super(message);
		this.#body = body;
	}

	get body(): string {
		return this.#body;
	}
}

/** The model answered a question with neither Y nor N, however much room it had. */
class UnclearAnswerError extends LlmError {
	override readonly name = 'UnclearAnswerError';
	readonly answer: string;

	constructor(message: string, answer: string) {
		super(message);
		this.answer = answer;
	}
}

export { UnclearAnswerError as UnclearAnswer };

export interface LlmOptions {
	/** Such as `http://vllm:8000/v1`. */
	readonly url: string;
	readonly token?: string | undefined;
	/** The first model the server lists, when left out. */
	readonly model?: string | undefined;
	/** Sent with every request. What the server sets itself wins (ADR-0013). */
	readonly extraHeaders?: Readonly<Record<string, string>>;
	/** Merged into the body of every chat request. What the server sets itself wins, and for `decide` also `decisions.body` (ADR-0014). */
	readonly extraBody?: Readonly<Record<string, unknown>>;
	readonly temperature?: number;
	/** For one request. A long answer of a large model can take minutes. */
	readonly timeoutMs?: number;
	/** How `decide` asks. */
	readonly decisions?: DecisionRequestSettings;
	/** Waits before the next attempt after a failure that may pass. Its length is the number of retries. */
	readonly retryDelaysMs?: readonly number[];
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];
const MAX_RETRY_AFTER_MS = 30_000;
const MAX_QUOTED_ERROR = 300;
const UNAUTHORIZED = new Set([401, 403]);
/** Most servers answer 400 to a field they do not take, some of those built with FastAPI 422. */
const REFUSED = new Set([400, 422]);
// A bad setting can also mention max_model_len. Only a length refusal calls for a smaller prompt.
const CONTEXT_LENGTH = /maximum context length|context[_ ]length[_ ]exceeded|(?:longer than|exceeds?) (?:the )?(?:maximum model length|max_model_len)/i;
const NEVER = new AbortController().signal;
/** An answer may repeat what was sent, in a spelling or cut off where no search for the values would find them. */
const WITHHELD = ' Its own words are left out, because VLLM_EXTRA_HEADERS or VLLM_EXTRA_BODY is set and they could repeat a value. Its log has them.';

const completion = z.object({
	choices: z.array(z.object({
		message: z.object({
			content: z.string().nullish(),
			tool_calls: z.array(z.object({
				id: z.string().nullish(),
				function: z.object({
					name: z.string(),
					// Some servers send the arguments as an object instead of JSON text.
					arguments: z.union([z.string(), z.record(z.string(), z.unknown())]).nullish(),
				}),
			})).nullish(),
		}),
		finish_reason: z.string().nullish(),
	})).min(1),
	usage: z.object({ completion_tokens: z.number().optional() }).nullish(),
});
const modelList = z.object({ data: z.array(z.object({ id: z.string().min(1) })) });

type Attempt =
	| { readonly kind: 'ok'; readonly body: unknown }
	| { readonly kind: 'retry'; readonly error: LlmError; readonly retryAfterMs: number | undefined }
	| { readonly kind: 'fail'; readonly error: LlmError };

export function createLlm(options: LlmOptions): Llm {
	// fetch refuses an address with a login, and a login must not show up in a message.
	const address = withoutLogin(options.url.trim().replace(/\/+$/, ''));
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
	const { extraHeaders = {}, extraBody = {} } = options;
	const hasAdditions = Object.keys(extraHeaders).length > 0 || Object.keys(extraBody).length > 0;
	const headers = {
		...extraHeaders,
		'content-type': 'application/json',
		accept: 'application/json',
		...(options.token && { authorization: `Bearer ${options.token}` }),
	};
	/** The token must not show up in an error, also not when a server repeats it. */
	const safe = (text: string): string => options.token ? text.replaceAll(options.token, '***') : text;
	const failure = (message: string): LlmError => new LlmError(safe(message));

	async function attempt(path: string, body: Readonly<Record<string, unknown>> | undefined, signal: AbortSignal): Promise<Attempt> {
		const timeUp = AbortSignal.timeout(timeoutMs);
		let response: Response;

		try {
			response = await fetch(`${address}${path}`, {
				method: body ? 'POST' : 'GET', headers, signal: AbortSignal.any([signal, timeUp]),
				...(body && { body: JSON.stringify(mergeBody(extraBody, body)) }),
				// fetch would take the added headers and fields along to wherever a redirect points.
				...(hasAdditions && { redirect: 'manual' as const }),
			});
		} catch (error) {
			if (signal.aborted) throw signal.reason;

			if (timeUp.aborted) return { kind: 'fail', error: failure(`The model server at ${address} did not answer within ${seconds(timeoutMs)}.`) };

			return { kind: 'retry', error: failure(`Could not reach the model server at ${address}: ${reasonOf(error)}.`), retryAfterMs: undefined };
		}

		const text = await response.text().catch(() => '');

		if (response.ok) {
			try {
				return { kind: 'ok', body: JSON.parse(text) as unknown };
			} catch {
				return { kind: 'fail', error: failure(`The model server at ${address} answered with something that is not JSON.`) };
			}
		}

		if (hasAdditions && response.status >= 300 && response.status < 400) {
			return { kind: 'fail', error: failure(`The model server at ${address} answered with a redirect (HTTP ${response.status}). It is not followed while VLLM_EXTRA_HEADERS or VLLM_EXTRA_BODY is set. Set VLLM_URL to the final address.`) };
		}

		const said = hasAdditions ? '' : quoted(safe(errorMessage(text)));
		const withheld = hasAdditions ? WITHHELD : '';

		if (response.status === 429 || response.status >= 500) {
			return { kind: 'retry', error: failure(`The model server at ${address} answered HTTP ${response.status}${said}.${withheld}`), retryAfterMs: retryAfter(response.headers.get('retry-after')) };
		}

		if (UNAUTHORIZED.has(response.status)) {
			return { kind: 'fail', error: failure(`The model server at ${address} refused access (HTTP ${response.status}). Check VLLM_TOKEN.`) };
		}

		if (response.status === 404) {
			return { kind: 'fail', error: failure(`The model server at ${address} has no ${path} (HTTP 404)${said}. VLLM_URL usually ends in /v1, such as http://vllm:8000/v1.${withheld}`) };
		}

		const refusal = safe(`The model server at ${address} refused the request (HTTP ${response.status})${said}.${withheld}`);

		if (path === '/chat/completions' && response.status === 400 && CONTEXT_LENGTH.test(text)) {
			return { kind: 'fail', error: new ContextLengthError(`${refusal} Ask for less at a time or increase the model's context length.`) };
		}

		return { kind: 'fail', error: REFUSED.has(response.status) ? new BadRequestError(refusal, text) : new LlmError(refusal) };
	}

	/** Tries again after network errors, 429 and 5xx. Other answers will not change by asking again. */
	async function send(path: string, body: Readonly<Record<string, unknown>> | undefined, signal: AbortSignal): Promise<unknown> {
		for (let tries = 0; ; tries++) {
			const outcome = await attempt(path, body, signal);

			if (outcome.kind === 'ok') return outcome.body;

			const delay = retryDelays[tries];

			if (outcome.kind === 'fail' || delay === undefined) throw outcome.error;

			await sleep(Math.min(Math.max(outcome.retryAfterMs ?? delay, delay), MAX_RETRY_AFTER_MS), undefined, { signal });
		}
	}

	let model: Promise<string> | null = options.model ? Promise.resolve(options.model) : null;

	/** Looked up once. Not with the signal of one call, because other calls may wait for it too: a call that ends only stops waiting. */
	function modelName(): Promise<string> {
		model ??= send('/models', undefined, NEVER).then(body => {
			const parsed = modelList.safeParse(body);

			if (!parsed.success) throw failure(`The model server at ${address} did not list its models. Set VLLM_MODEL.`);

			const [first] = parsed.data.data;

			if (!first) throw failure(`The model server at ${address} serves no model.`);

			return first.id;
		}).catch((error: unknown) => {
			model = null;
			throw error;
		});

		return model;
	}

	async function complete(body: Readonly<Record<string, unknown>>, signal: AbortSignal) {
		const parsed = completion.safeParse(await send('/chat/completions', body, signal));

		if (!parsed.success) throw failure(`The model server at ${address} answered with something that is not a chat completion.`);

		return { choice: parsed.data.choices[0], tokens: parsed.data.usage?.completion_tokens };
	}

	/** One question with `fields` beside it, never streamed and without tools. What a model thinks in a field of its own is not read. */
	async function askOnce(fields: Readonly<Record<string, unknown>>, prompt: string, signal: AbortSignal): Promise<Posted> {
		try {
			const { choice, tokens } = await complete({ model: await untilAborted(modelName(), signal), messages: [{ role: 'user', content: prompt }], ...fields }, signal);

			return { kind: 'answer', content: choice?.message.content ?? '', isCut: choice?.finish_reason === 'length', tokens };
		} catch (error) {
			if (!(error instanceof BadRequestError)) throw error;

			return { kind: 'refused', text: errorMessage(error.body), param: errorParam(error.body), error };
		}
	}

	const asked = options.decisions ?? DEFAULT_DECISION_REQUEST;
	// As fields of the operator, the decision layer neither replaces them with its own nor gives them up.
	const decisions = { ...asked, body: mergeBody(extraBody, asked.body) };
	const askYesNo = createDecisionRequest(decisions, askOnce);

	return {
		address,
		async decide(prompt, signal) {
			const { yes, isThinking, ...rest } = await askYesNo(prompt, signal);

			if (yes !== undefined) return { yes, ...rest };

			throw new UnclearAnswerError(`The model server at ${address} gave no usable Y or N, asked ${count(rest.tries, 'time')}. ${isThinking
				? 'The model thinks and the server cannot switch it off: set MCP_DECISION_REQUEST_BODY or serve a non-thinking model.'
				: 'The model wrote something else. Use another model.'}`, rest.answer);
		},
		async chat(messages, tools, signal) {
			const body = {
				model: await untilAborted(modelName(), signal),
				messages,
				temperature: options.temperature ?? 0,
				...(tools.length > 0 && { tools, tool_choice: 'auto' }),
			};
			const message = (await complete(body, signal)).choice?.message;

			return {
				content: message?.content ?? null,
				toolCalls: (message?.tool_calls ?? []).map(call => ({
					id: call.id || `call_${randomUUID()}`,
					type: 'function' as const,
					function: {
						name: call.function.name,
						arguments: typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments ?? {}),
					},
				})),
			};
		},
	};
}

function withoutLogin(base: string): string {
	try {
		const url = new URL(base);

		return `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, '');
	} catch {
		return base;
	}
}

/** Takes a reason with its secrets already masked: after the cut, a part of one would no longer be found. */
function quoted(reason: string): string {
	const message = reason.replaceAll(/\s+/g, ' ').trim();

	if (!message) return '';

	return `: ${message.length > MAX_QUOTED_ERROR ? `${message.slice(0, MAX_QUOTED_ERROR)}…` : message}`;
}

/** vLLM and OpenAI put the reason into `error.message` or `message`. */
function errorMessage(text: string): string {
	try {
		const body: unknown = JSON.parse(text);

		if (body === null || typeof body !== 'object') return text;

		const error = 'error' in body ? body.error : undefined;

		if (error === null) return text;

		const nested = typeof error === 'object' && 'message' in error ? error.message : error;
		const found = [nested, 'message' in body ? body.message : undefined].find(value => typeof value === 'string');

		return typeof found === 'string' ? found : text;
	} catch {
		return text;
	}
}

/** OpenAI, and servers that answer like it, say which field is wrong in `error.param`. */
function errorParam(text: string): string | undefined {
	try {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This best-effort JSON lookup only returns the parameter after a string check.
		const body = JSON.parse(text) as { readonly error?: { readonly param?: unknown } | string } | null;

		return typeof body?.error === 'object' && typeof body.error?.param === 'string' ? body.error.param : undefined;
	} catch {
		return undefined;
	}
}

/** Seconds, or a date. */
function retryAfter(value: string | null): number | undefined {
	if (!value) return undefined;

	const delaySeconds = Number(value);

	if (Number.isFinite(delaySeconds)) return Math.max(delaySeconds * 1000, 0);

	const at = Date.parse(value);

	return Number.isNaN(at) ? undefined : Math.max(at - Date.now(), 0);
}

function reasonOf(error: unknown): string {
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;

	return cause instanceof Error ? cause.message : String(cause);
}
