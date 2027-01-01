/**
 * The model of this server, reached through the OpenAI-compatible API of vLLM. Any server with
 * that API and tool calling works.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { untilAborted } from './abort.js';
import { LlmError } from './llm-error.js';
import { seconds } from './words.js';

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
}

// Sending the same messages again will fail. The agent can try a smaller question without tools.
export class ContextLengthError extends LlmError {
	override readonly name = 'ContextLengthError';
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
// A bad setting can also mention max_model_len. Only a length refusal calls for a smaller prompt.
const CONTEXT_LENGTH = /maximum context length|context[_ ]length[_ ]exceeded|(?:longer than|exceeds?) (?:the )?(?:maximum model length|max_model_len)/i;
const NEVER = new AbortController().signal;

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

		if (path === '/chat/completions' && response.status === 400 && CONTEXT_LENGTH.test(text)) {
			return { kind: 'fail', error: new ContextLengthError(`${refusal} Ask for less at a time or increase the model's context length.`) };
		}

		return { kind: 'fail', error: new LlmError(refusal) };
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

	return {
		address,
		async chat(messages, tools, signal) {
			const body = {
				model: await untilAborted(modelName(), signal),
				messages,
				temperature: options.temperature ?? 0,
				...(tools.length > 0 && { tools, tool_choice: 'auto' }),
			};
			const parsed = completion.safeParse(await send('/chat/completions', body, signal));

			if (!parsed.success) throw failure(`The model server at ${address} answered with something that is not a chat completion.`);

			const message = parsed.data.choices[0]?.message;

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
	const message = errorMessage(text).replaceAll(/\s+/g, ' ').trim();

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
