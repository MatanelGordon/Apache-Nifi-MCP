/**
 * Stands where vLLM stands for the server: passes every request on to the real endpoint, keeps
 * what the server and the model said to each other, adds up what it cost, and refuses to go on
 * once the budget is spent.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import type { ChatBody, ChatMessageBody } from '../support/fake-vllm.js';

export interface RelayOptions {
	/** An OpenAI-compatible API, such as http://localhost:8000/v1 or https://openrouter.ai/api/v1. */
	readonly url: string;
	readonly token: string | undefined;
	/** In US dollars. Only an endpoint that reports a cost, as OpenRouter does, can be held to it. */
	readonly budget: number;
}

/** One chat completion: what the server asked, and what the model answered. */
export interface Exchange {
	readonly request: ChatBody;
	readonly status: number;
	readonly reply: ChatMessageBody | undefined;
	/** What the endpoint said when it did not answer with a message. */
	readonly failure: string | undefined;
	readonly usage: Usage;
}

export interface Usage {
	/** In US dollars. Undefined when the endpoint did not say. */
	readonly cost: number | undefined;
	readonly promptTokens: number;
	readonly completionTokens: number;
}

interface Completion {
	readonly choices?: readonly { readonly message?: ChatMessageBody }[];
	readonly usage?: { readonly prompt_tokens?: number; readonly completion_tokens?: number; readonly cost?: number };
}

interface Forwarded { readonly status: number; readonly type: string; readonly body: string }

const CHAT = '/chat/completions';
/** A long answer of a large model takes minutes. */
const REQUEST_TIMEOUT_MS = 300_000;
const KEY_TIMEOUT_MS = 30_000;
/** Payment Required. The server does not try again after a 4xx, and passes the message on. */
const BUDGET_SPENT = 402;
const BAD_GATEWAY = 502;
const MAX_FAILURE = 1000;
const OPENROUTER = /(^|\.)openrouter\.ai$/;

export const isOpenRouter = (url: string): boolean => OPENROUTER.test(new URL(url).hostname);

export async function startRelay(resources: Resources, { url, token, budget }: RelayOptions) {
	const base = url.trim().replace(/\/+$/, '');
	const openRouter = isOpenRouter(base);
	const auth: Readonly<Record<string, string>> = token ? { authorization: `Bearer ${token}` } : {};
	let exchanges: readonly Exchange[] = [];
	let sent: readonly string[] = [];

	/** What OpenRouter says this key has spent in total, so that several runs stay below the budget together. */
	async function spentByKey(): Promise<number | undefined> {
		if (!openRouter) return undefined;

		const response = await fetch(`${base}/key`, { headers: auth, signal: AbortSignal.timeout(KEY_TIMEOUT_MS) });
		const body = await response.json().catch(() => ({})) as { readonly data?: { readonly usage?: unknown } };

		return typeof body.data?.usage === 'number' ? body.data.usage : undefined;
	}

	const spentBefore = (await spentByKey()) ?? 0;
	const spentNow = async (): Promise<number> => Math.max(spentBefore + (totalUsage(exchanges).cost ?? 0), (await spentByKey()) ?? 0);

	async function chat(text: string): Promise<Forwarded> {
		const spent = await spentNow();

		if (spent >= budget) {
			const message = `The budget of the model test, $${budget}, is used up: $${spent.toFixed(4)} spent. Raise MODELS_BUDGET to go on`;

			return { status: BUDGET_SPENT, type: 'application/json', body: JSON.stringify({ error: { message } }) };
		}

		const request = JSON.parse(text) as ChatBody;
		// Cost in every answer. Other servers do not know this field. OpenRouter already sends a request with
		// tools only to providers that can call tools; requiring every field as well left some models none.
		const body = openRouter ? { ...request, usage: { include: true } } : request;
		const answer = await forward('POST', CHAT, JSON.stringify(body));
		const completion = parse(answer.body);
		const reply = completion?.choices?.[0]?.message;
		const failure = reply ? undefined : `HTTP ${answer.status}: ${answer.body.slice(0, MAX_FAILURE)}`;

		exchanges = [...exchanges, { request, status: answer.status, reply, failure, usage: usageOf(completion) }];

		return answer;
	}

	async function forward(method: string, path: string, body: string | undefined): Promise<Forwarded> {
		try {
			const response = await fetch(`${base}${path}`, {
				method,
				headers: { ...auth, accept: 'application/json', ...(body !== undefined && { 'content-type': 'application/json' }) },
				...(body !== undefined && { body }),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});

			return { status: response.status, type: response.headers.get('content-type') ?? 'application/json', body: await response.text() };
		} catch (error) {
			const message = `The relay of the model test could not reach ${base}: ${error instanceof Error ? error.message : String(error)}`;

			return { status: BAD_GATEWAY, type: 'application/json', body: JSON.stringify({ error: { message } }) };
		}
	}

	const server = createServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];

		incoming.on('data', (chunk: Buffer) => { chunks.push(chunk); });
		incoming.on('end', () => void (async () => {
			const text = Buffer.concat(chunks).toString('utf8');
			const path = (incoming.url ?? '/').split('?')[0] ?? '/';
			const method = incoming.method ?? 'GET';

			sent = [...sent, text];
			const answer = method === 'POST' && path === CHAT ? await chat(text) : await forward(method, path, method === 'GET' ? undefined : text);

			outgoing.writeHead(answer.status, { 'content-type': answer.type }).end(answer.body);
		})().catch((error: unknown) => {
			if (!outgoing.headersSent) outgoing.writeHead(BAD_GATEWAY, { 'content-type': 'text/plain' }).end(String(error));
		}));
	});

	await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
	resources.defer(() => new Promise<void>(resolve => {
		server.closeAllConnections();
		server.close(() => resolve());
	}));

	return {
		/** For VLLM_URL of the server. Without /v1: the path of each request is passed on as it is. */
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		/** Every chat completion so far, oldest first. */
		get exchanges(): readonly Exchange[] { return exchanges; },
		/** Every request body the server sent, to check that no password is among them. */
		get sent(): string { return sent.join('\n'); },
		get usage(): Usage { return totalUsage(exchanges); },
	};
}

export type Relay = Awaited<ReturnType<typeof startRelay>>;

/** Added up. The cost stays undefined until the endpoint reports one. */
export function totalUsage(exchanges: readonly Exchange[]): Usage {
	return exchanges.reduce<Usage>((sum, { usage }) => ({
		cost: usage.cost === undefined ? sum.cost : (sum.cost ?? 0) + usage.cost,
		promptTokens: sum.promptTokens + usage.promptTokens,
		completionTokens: sum.completionTokens + usage.completionTokens,
	}), { cost: undefined, promptTokens: 0, completionTokens: 0 });
}

function usageOf(completion: Completion | undefined): Usage {
	const reported = completion?.usage;

	return { cost: reported?.cost, promptTokens: reported?.prompt_tokens ?? 0, completionTokens: reported?.completion_tokens ?? 0 };
}

function parse(text: string): Completion | undefined {
	try {
		return JSON.parse(text) as Completion;
	} catch {
		return undefined;
	}
}
