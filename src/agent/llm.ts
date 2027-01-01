/**
 * The model of this server, reached through the OpenAI-compatible API of vLLM. Any server with
 * that API and tool calling works.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { untilAborted } from './abort.js';
import { seconds } from './words.js';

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
}

/** The model server cannot be used. The message says why in plain words and names its address, never the token. */
export class LlmError extends Error {
	override readonly name = 'LlmError';
}

/** HTTP 400: the server does not take the request as it is. */
class BadRequest extends LlmError {}

/** The model answered a question with neither Y nor N, twice. */
export class UnclearAnswer extends LlmError {
	constructor(message: string, readonly answer: string) {
		super(message);
	}
}

export interface LlmOptions {
	/** Such as `http://vllm:8000/v1`. */
	readonly url: string;
	readonly token?: string | undefined;
	/** The first model the server lists, when left out. */
	readonly model?: string | undefined;
	readonly temperature?: number;
	/** For one request. A long answer of a large model can take minutes. */
	readonly timeoutMs?: number;
	/** Waits before the next attempt after a failure that may pass. Its length is the number of retries. */
	readonly retryDelaysMs?: readonly number[];
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];
const MAX_RETRY_AFTER_MS = 30_000;
const MAX_QUOTED_ERROR = 300;
const UNAUTHORIZED = new Set([401, 403]);
const NEVER = new AbortController().signal;
/**
 * Room for the one letter of a decision, and for the second try. With a single token, a model that
 * thinks first has nothing left for its answer, and the text comes back empty.
 */
const DECISION_TOKENS = [16, 64];
/**
 * Fields that switch thinking off, which otherwise uses up those tokens. LM Studio only knows
 * `reasoning_effort`, and the chat templates of vLLM the other one. A server may refuse a field it does
 * not know, so each entry asks for less than the one before.
 */
const THINKING_OFF: readonly object[] = [
	{ chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none' },
	{ chat_template_kwargs: { enable_thinking: false } },
	{},
];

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
	})).min(1),
});
const modelList = z.object({ data: z.array(z.object({ id: z.string().min(1) })) });

/** Y or N from the first word alone, so that “Yellow” is no Y, and a text that only mentions one is no answer. */
export function parseYesNo(text: string): boolean | undefined {
	const [first = ''] = text.trim().split(/\s+/u);
	switch (first.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase()) {
		case 'y': case 'yes': return true;
		case 'n': case 'no': return false;
		default: return undefined;
	}
}

type Attempt =
	| { readonly kind: 'ok'; readonly body: unknown }
	| { readonly kind: 'retry'; readonly error: LlmError; readonly retryAfterMs: number | undefined }
	| { readonly kind: 'fail'; readonly error: LlmError };

export function createLlm(options: LlmOptions): Llm {
	// fetch refuses an address with a login, and a login must not show up in a message.
	const address = withoutLogin(options.url.trim().replace(/\/+$/, ''));
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
	const headers = {
		'content-type': 'application/json',
		accept: 'application/json',
		...(options.token && { authorization: `Bearer ${options.token}` }),
	};
	/** The token must not show up in an error, also not when a server repeats it. */
	const safe = (text: string): string => options.token ? text.replaceAll(options.token, '***') : text;
	const failure = (message: string): LlmError => new LlmError(safe(message));

	async function attempt(path: string, body: object | undefined, signal: AbortSignal): Promise<Attempt> {
		const timeUp = AbortSignal.timeout(timeoutMs);
		let response: Response;
		try {
			response = await fetch(`${address}${path}`, {
				method: body ? 'POST' : 'GET', headers, signal: AbortSignal.any([signal, timeUp]),
				...(body && { body: JSON.stringify(body) }),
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
		const said = quoted(text);
		if (response.status === 429 || response.status >= 500) {
			return { kind: 'retry', error: failure(`The model server at ${address} answered HTTP ${response.status}${said}.`), retryAfterMs: retryAfter(response.headers.get('retry-after')) };
		}
		if (UNAUTHORIZED.has(response.status)) {
			return { kind: 'fail', error: failure(`The model server at ${address} refused access (HTTP ${response.status}). Check VLLM_TOKEN.`) };
		}
		if (response.status === 404) {
			return { kind: 'fail', error: failure(`The model server at ${address} has no ${path} (HTTP 404)${said}. VLLM_URL usually ends in /v1, such as http://vllm:8000/v1.`) };
		}
		const refusal = safe(`The model server at ${address} refused the request (HTTP ${response.status})${said}.`);
		return { kind: 'fail', error: response.status === 400 ? new BadRequest(refusal) : new LlmError(refusal) };
	}

	/** Tries again after network errors, 429 and 5xx. Other answers will not change by asking again. */
	async function send(path: string, body: object | undefined, signal: AbortSignal): Promise<unknown> {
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

	async function complete(body: object, signal: AbortSignal) {
		const parsed = completion.safeParse(await send('/chat/completions', body, signal));
		if (!parsed.success) throw failure(`The model server at ${address} answered with something that is not a chat completion.`);
		return parsed.data.choices[0]?.message;
	}

	/** The entry of THINKING_OFF that this server is known to take, so that only the first decision has to find out. */
	let accepted = 0;
	async function completeWithoutThinking(body: object, signal: AbortSignal) {
		for (let entry = accepted; ; entry++) {
			try {
				const message = await complete({ ...body, ...THINKING_OFF[entry] }, signal);
				accepted = entry;
				return message;
			} catch (error) {
				// Refused without any of the fields too, the request has another problem, and nothing was learned about them.
				if (!(error instanceof BadRequest) || entry >= THINKING_OFF.length - 1) throw error;
			}
		}
	}

	return {
		address,
		async decide(prompt, signal) {
			const name = await untilAborted(modelName(), signal);
			let answer = '';
			for (const maxTokens of DECISION_TOKENS) {
				// Only the answer itself counts. What a model thinks first comes in a field of its own, and may mention both letters.
				answer = (await completeWithoutThinking({
					model: name, messages: [{ role: 'user', content: prompt }], temperature: 0, max_tokens: maxTokens,
				}, signal))?.content ?? '';
				const yes = parseYesNo(answer);
				if (yes !== undefined) return { yes, answer };
			}
			throw new UnclearAnswer(`The model server at ${address} gave no usable Y or N, asked twice. If the model thinks before it answers, switch that off.`, answer);
		},
		async chat(messages, tools, signal) {
			const body = {
				model: await untilAborted(modelName(), signal),
				messages,
				temperature: options.temperature ?? 0,
				...(tools.length > 0 && { tools, tool_choice: 'auto' }),
			};
			const message = await complete(body, signal);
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

function quoted(text: string): string {
	const message = errorMessage(text).replace(/\s+/g, ' ').trim();
	if (!message) return '';
	return `: ${message.length > MAX_QUOTED_ERROR ? `${message.slice(0, MAX_QUOTED_ERROR)}…` : message}`;
}

/** vLLM and OpenAI put the reason into `error.message` or `message`. */
function errorMessage(text: string): string {
	try {
		const body = JSON.parse(text) as { readonly error?: { readonly message?: unknown } | string; readonly message?: unknown };
		const nested = typeof body.error === 'object' ? body.error.message : body.error;
		const found = [nested, body.message].find(value => typeof value === 'string');
		return typeof found === 'string' ? found : text;
	} catch {
		return text;
	}
}

/** Seconds, or a date. */
function retryAfter(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.max(seconds * 1000, 0);
	const at = Date.parse(value);
	return Number.isNaN(at) ? undefined : Math.max(at - Date.now(), 0);
}

function reasonOf(error: unknown): string {
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	return cause instanceof Error ? cause.message : String(cause);
}
