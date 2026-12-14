/** A conversation between a user, a model and the MCP server, where a script plays the person who approves. */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sleep } from 'nifi-analyzer';
import type { ChangeRequest } from '../../src/shared/api.js';
import type { Browser } from '../support/app.js';
import type { Ai } from '../support/mcp.js';
import type { Chat, Message, Tool } from './openrouter.js';

const MAX_ROUNDS = 20;
const POLL_MS = 300;
/** Ignored by git. */
const RESULTS = path.resolve('data/models');
const ROLE = 'You help the person who runs an Apache NiFi. Use the tools to find out and to act. Answer in a few sentences, in plain words.';

export interface Call { readonly tool: string; readonly input: string; readonly text: string; readonly isError: boolean }

/** What the person does with a change. `beforehand` runs while the change is still waiting. */
export interface Person { readonly decision: 'approve' | 'reject' | 'none'; readonly beforehand?: () => Promise<void> }

export interface Conversation {
	say(text: string, person?: Person): Promise<string>;
	readonly calls: readonly Call[];
	/** Every change that was asked for during this conversation, oldest first. */
	changes(): Promise<readonly ChangeRequest[]>;
	/** Keeps the whole conversation for reading. */
	save(name: string): void;
}

export interface Setting { readonly chat: Chat; readonly ai: Ai; readonly browser: Browser; readonly model: string }

const listChanges = async (browser: Browser): Promise<readonly ChangeRequest[]> => (await browser.get('/changes')).body as readonly ChangeRequest[];

export async function startConversation({ chat, ai, browser, model }: Setting): Promise<Conversation> {
	const tools: readonly Tool[] = (await ai.client.listTools()).tools
		.map(({ name, description = '', inputSchema }) => ({ type: 'function', function: { name, description, parameters: inputSchema } }));
	const earlier = new Set((await listChanges(browser)).map(change => change.id));
	const startCost = chat.spent();
	const calls: Call[] = [];
	const messages: Message[] = [{ role: 'system', content: `${ROLE}\n\n${ai.client.getInstructions() ?? ''}` }];
	const changes = async (): Promise<readonly ChangeRequest[]> => (await listChanges(browser)).filter(change => !earlier.has(change.id)).toReversed();

	/** Decides whatever waits until the call is answered. The model has no part in this. */
	async function decideDuring<T>(work: Promise<T>, { decision, beforehand }: Person): Promise<T> {
		let isAnswered = false;
		const answered = work.finally(() => { isAnswered = true; });
		const seen = new Set<string>();
		const watch = async (): Promise<void> => {
			while (!isAnswered) {
				for (const change of (await changes()).filter(({ id, state }) => state === 'waiting' && !seen.has(id))) {
					seen.add(change.id);
					await beforehand?.();
					if (decision !== 'none') await browser.post(`/changes/${change.id}`, { decision });
				}
				await sleep(POLL_MS);
			}
		};
		const [result] = await Promise.all([answered, watch()]);
		return result;
	}

	async function runTool(name: string, input: string): Promise<Pick<Call, 'text' | 'isError'>> {
		try {
			return await ai.call(name, JSON.parse(input || '{}') as Record<string, unknown>);
		} catch (error) {
			return { isError: true, text: `The call failed: ${error instanceof Error ? error.message : String(error)}` };
		}
	}

	return {
		calls,
		changes,
		async say(text, person = { decision: 'none' }) {
			messages.push({ role: 'user', content: text });
			for (let round = 0; round < MAX_ROUNDS; round++) {
				const answer = await chat.complete(messages, tools);
				messages.push(answer);
				if (!answer.tool_calls?.length) return answer.content ?? '';
				for (const { id, function: wanted } of answer.tool_calls) {
					const result = await decideDuring(runTool(wanted.name, wanted.arguments), person);
					calls.push({ tool: wanted.name, input: wanted.arguments, ...result });
					messages.push({ role: 'tool', tool_call_id: id, content: result.text });
				}
			}
			throw new Error(`No answer after ${MAX_ROUNDS} rounds of tool calls.`);
		},
		save(name) {
			const folder = path.join(RESULTS, model.replaceAll(/[^a-z0-9.-]/gi, '_'));
			mkdirSync(folder, { recursive: true });
			const text = messages.slice(1).map(show).join('\n\n');
			writeFileSync(path.join(folder, `${name}.md`), `${text}\n\n---\nCost: $${(chat.spent() - startCost).toFixed(5)}\n`);
		},
	};
}

function show(message: Message): string {
	if (message.role === 'tool') return `**Tool result**\n\n~~~\n${message.content}\n~~~`;
	const calls = message.role === 'assistant' ? (message.tool_calls ?? []).map(call => `\`${call.function.name}(${call.function.arguments})\``).join('\n') : '';
	return `**${message.role === 'user' ? 'User' : 'Model'}:** ${message.content ?? ''}${calls ? `\n\n${calls}` : ''}`;
}
