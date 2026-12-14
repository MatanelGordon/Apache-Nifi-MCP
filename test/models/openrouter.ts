/** The little that is needed of OpenRouter's chat completions API: one model, tools, and a budget. */
import { sleep } from 'nifi-analyzer';

const API = 'https://openrouter.ai/api/v1';
const MAX_ANSWER_TOKENS = 4000;
const RETRY_DELAYS_MS = [2000, 5000, 15_000];
const REQUEST_TIMEOUT_MS = 180_000;

export interface ToolCall { readonly id: string; readonly function: { readonly name: string; readonly arguments: string } }
export type Message =
	| { readonly role: 'system' | 'user'; readonly content: string }
	| { readonly role: 'assistant'; readonly content: string | null; readonly tool_calls?: readonly ToolCall[] }
	| { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string };
type Answer = Extract<Message, { role: 'assistant' }>;
export interface Tool { readonly type: 'function'; readonly function: { readonly name: string; readonly description: string; readonly parameters: object } }

interface Completion {
	readonly choices?: ReadonlyArray<{ readonly message: Answer }>;
	readonly usage?: { readonly cost?: number };
	readonly error?: { readonly message?: string; readonly code?: number };
}

export interface Chat {
	complete(messages: readonly Message[], tools: readonly Tool[]): Promise<Answer>;
	/** In US dollars, since this chat was opened. */
	spent(): number;
}

/** `budget` is for everything this key has ever spent, so that several runs stay below it together. */
export async function openChat({ model, apiKey, budget }: { readonly model: string; readonly apiKey: string; readonly budget: number }): Promise<Chat> {
	const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
	const spentByKey = async (): Promise<number> => {
		const key = await (await fetch(`${API}/key`, { headers })).json() as { readonly data?: { readonly usage?: number } };
		if (key.data?.usage === undefined) throw new Error('OpenRouter does not accept this key.');
		return key.data.usage;
	};
	const spentBefore = await spentByKey();
	let spent = 0;

	async function post(body: object, retries: readonly number[]): Promise<Answer> {
		const response = await fetch(`${API}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
		const completion = await response.json().catch(() => ({})) as Completion;
		spent += completion.usage?.cost ?? 0;
		const message = completion.choices?.[0]?.message;
		if (message) return message;
		const status = completion.error?.code ?? response.status;
		const isPassing = response.ok || status >= 500 || status === 429 || status === 408;
		const [delay, ...later] = retries;
		if (delay === undefined || !isPassing) throw new Error(`OpenRouter answered ${status}: ${completion.error?.message ?? 'no reason given'}`);
		await sleep(delay);
		return post(body, later);
	}

	return {
		async complete(messages, tools) {
			// Other runs may use the same key at the same time, so what it says counts as well.
			const total = Math.max(spentBefore + spent, await spentByKey());
			if (total >= budget) throw new Error(`The budget of $${budget} is used up: $${total.toFixed(4)} spent.`);
			return post({ model, messages, tools, max_tokens: MAX_ANSWER_TOKENS, usage: { include: true }, provider: { require_parameters: true } }, RETRY_DELAYS_MS);
		},
		spent: () => spent,
	};
}
