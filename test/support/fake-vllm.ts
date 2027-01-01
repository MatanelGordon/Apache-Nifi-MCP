/**
 * A scripted model behind an OpenAI-compatible API, like vLLM's. A test lists the model's turns in
 * order and reads back everything the server sent it.
 */
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';

export interface ScriptedCall {
	readonly name: string;
	/** An object is sent as JSON text. A text is sent as it is, to send what is not JSON. */
	readonly arguments?: object | string;
	readonly id?: string;
}

/** One answer of the model: tool calls, a final text, an answer of any shape and HTTP status, or a function of the request that returns one. */
export type Turn =
	| { readonly calls: readonly ScriptedCall[]; readonly text?: string }
	| { readonly text: string | null }
	| { readonly raw: unknown }
	| { readonly status: number; readonly raw: unknown }
	| ((request: ChatBody) => Turn | Promise<Turn>);

export interface ChatMessageBody {
	readonly role: string;
	readonly content: string | null;
	readonly name?: string;
	readonly tool_call_id?: string;
	readonly tool_calls?: readonly { readonly id: string; readonly function: { readonly name: string; readonly arguments: string } }[];
}

export interface ChatBody {
	readonly max_tokens?: number;
	readonly model: string;
	readonly messages: readonly ChatMessageBody[];
	readonly tools?: readonly { readonly type: string; readonly function: { readonly name: string; readonly description: string; readonly parameters: Record<string, unknown> } }[];
	readonly tool_choice?: string;
	readonly temperature?: number;
}

export interface VllmCall { readonly method: string; readonly path: string; readonly headers: IncomingHttpHeaders; readonly text: string }

export interface VllmFault {
	readonly status?: number;
	readonly body?: unknown;
	readonly headers?: Readonly<Record<string, string>>;
	/** Cuts the connection without an answer. */
	readonly reset?: boolean;
	/** Answers only after this wait. */
	readonly delayMs?: number;
	/** Only for this path, such as `/models`. Chat completions when left out. */
	readonly path?: string;
	/** Always, when left out. */
	readonly times?: number;
}

export interface FakeVllmOptions {
	/** What `GET /models` lists. */
	readonly models?: readonly string[];
	readonly turns?: readonly Turn[];
	/** Every turn after those. */
	readonly otherwise?: Turn;
}

const CHAT = '/chat/completions';

export async function startFakeVllm(resources: Resources, options: FakeVllmOptions = {}) {
	const models = options.models ?? ['test-model'];
	let turns: readonly Turn[] = options.turns ?? [];
	let calls: readonly VllmCall[] = [];
	let faults: readonly (VllmFault & { readonly left: number })[] = [];
	let served = 0;

	function takeFault(path: string): VllmFault | undefined {
		const index = faults.findIndex(fault => fault.left > 0 && (fault.path ?? CHAT) === path);

		faults = faults.map((fault, i) => i === index ? { ...fault, left: fault.left - 1 } : fault);

		return faults[index];
	}

	async function nextTurn(body: ChatBody): Promise<Turn> {
		const [turn = options.otherwise ?? { text: 'The script has ended.' }, ...rest] = turns;

		turns = rest;

		return typeof turn === 'function' ? turn(body) : turn;
	}

	async function answer(body: ChatBody): Promise<{ readonly status: number; readonly body: unknown }> {
		let turn = await nextTurn(body);

		while (typeof turn === 'function') turn = await turn(body);

		if ('raw' in turn) return { status: 'status' in turn ? turn.status : 200, body: turn.raw };

		served += 1;
		const toolCalls = 'calls' in turn
			? turn.calls.map((call, i) => ({
				id: call.id ?? `call-${served}-${i + 1}`, type: 'function',
				function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) },
			}))
			: undefined;

		return { status: 200, body: {
			id: `chat-${served}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model,
			choices: [{
				index: 0,
				message: { role: 'assistant', content: turn.text ?? null, ...(toolCalls && { tool_calls: toolCalls }) },
				finish_reason: toolCalls ? 'tool_calls' : 'stop',
			}],
		} };
	}

	const server = createServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];

		incoming.on('data', (chunk: Buffer) => { chunks.push(chunk); });
		incoming.on('end', () => void (async () => {
			const text = Buffer.concat(chunks).toString('utf8');
			const path = (incoming.url ?? '/').replace(/^\/v1/, '').split('?')[0] ?? '/';

			calls = [...calls, { method: incoming.method ?? 'GET', path, headers: incoming.headers, text }];

			const send = (status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void => {
				if (outgoing.destroyed) return;

				outgoing.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', ...headers });
				outgoing.end(typeof body === 'string' ? body : JSON.stringify(body));
			};
			const fault = takeFault(path);

			if (fault?.delayMs) await sleep(fault.delayMs);

			if (fault?.reset) return void incoming.socket.destroy();

			if (fault) return send(fault.status ?? 500, fault.body ?? { error: { message: 'Scripted failure' } }, fault.headers);

			if (incoming.method === 'GET' && path === '/models') return send(200, { object: 'list', data: models.map(id => ({ id, object: 'model' })) });

			if (incoming.method === 'POST' && path === CHAT) {
				const { status, body } = await answer(JSON.parse(text) as ChatBody);

				return send(status, body);
			}

			send(404, { error: { message: `No endpoint for ${incoming.method} ${path}` } });
		})().catch((error: unknown) => {
			if (!outgoing.destroyed) outgoing.writeHead(500).end(String(error));
		}));
	});

	await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
	resources.defer(() => new Promise<void>(resolve => {
		server.closeAllConnections();
		server.close(() => resolve());
	}));

	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		/** Every request, including the list of models. */
		get calls(): readonly VllmCall[] { return calls; },
		/** The chat completions it was asked for, in order. */
		get requests(): readonly ChatBody[] {
			return calls.filter(call => call.path === CHAT && call.method === 'POST').map(call => JSON.parse(call.text) as ChatBody);
		},
		/** Turns that have not been used yet. */
		get turnsLeft(): number { return turns.length; },
		/** Adds turns after those that are already there. */
		script: (...more: readonly Turn[]): void => { turns = [...turns, ...more]; },
		fail: (...more: readonly VllmFault[]): void => { faults = [...faults, ...more.map(fault => ({ ...fault, left: fault.times ?? Infinity }))]; },
	};
}

export type FakeVllm = Awaited<ReturnType<typeof startFakeVllm>>;

/** The names of the tools a request offered the model. */
export const toolsOffered = (request: ChatBody | undefined): readonly string[] => request?.tools?.map(tool => tool.function.name) ?? [];

/** What the tools answered, in the order of the messages. */
export const toolResults = (request: ChatBody | undefined): readonly string[] =>
	request?.messages.filter(message => message.role === 'tool').map(message => message.content ?? '') ?? [];
