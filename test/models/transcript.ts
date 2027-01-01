/** One call of the `nifi` tool as the model inside the server worked it out, kept for reading. */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ChatMessageBody } from '../support/fake-vllm.js';
import type { Answer } from '../support/mcp.js';
import type { Exchange } from './relay.js';

/** Ignored by git. */
const RESULTS = path.resolve('data/models');

export interface ToolUse { readonly name: string; readonly args: string; readonly result: string; readonly isError: boolean }

export interface Call {
	readonly request: string;
	readonly allowChanges: boolean;
	/** What the AI client got back: the answer of the model, then the change list of the server. */
	readonly answer: Answer;
	/** The chat completions of this call, oldest first. */
	readonly exchanges: readonly Exchange[];
}

/** The internal tools the model called, with what they answered. */
export function toolUses(call: Call): readonly ToolUse[] {
	const messages = history(call);
	const results = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message.content ?? '']));

	return messages.flatMap(message => (message.tool_calls ?? []).map(({ id, function: wanted }) => {
		const result = results.get(id) ?? '';

		return { name: wanted.name, args: wanted.arguments, result, isError: result.startsWith('Error:') };
	}));
}

/** The names of the tools that were offered to the model in this call. */
export function toolsOffered(call: Call): readonly string[] {
	return call.exchanges[0]?.request.tools?.map(tool => tool.function.name) ?? [];
}

/** Writes the call to `data/models/<model>/<NiFi>/<name>.md`. */
export function save(call: Call, { model, nifi, name, cost }: { readonly model: string; readonly nifi: string; readonly name: string; readonly cost: string }): void {
	const folder = path.join(RESULTS, model.replaceAll(/[^a-z0-9.-]/gi, '_'), nifi);

	mkdirSync(folder, { recursive: true });
	const failures = call.exchanges.flatMap(exchange => exchange.failure === undefined ? [] : [`**Endpoint:** ${exchange.failure}`]);
	const text = [
		`**AI client:** ${call.request}${call.allowChanges ? ' (allow_changes)' : ''}`,
		// The first two are the instructions of the server and the request.
		...history(call).slice(2).map(show),
		...failures,
		`**Answer of the tool:**\n\n${call.answer.isError ? '(error) ' : ''}${call.answer.text}`,
	].join('\n\n');

	writeFileSync(path.join(folder, `${name.replaceAll(/[^a-z0-9.-]/gi, '_')}.md`), `${text}\n\n---\nCost: ${cost}\n`);
}

/** The last request holds every message before it. Its reply is the last message. */
function history(call: Call): readonly ChatMessageBody[] {
	const last = call.exchanges.at(-1);

	if (!last) return [];

	return last.reply ? [...last.request.messages, last.reply] : last.request.messages;
}

function show(message: ChatMessageBody): string {
	if (message.role === 'tool') return `**Tool result** (${message.name ?? ''})\n\n~~~\n${message.content ?? ''}\n~~~`;

	if (message.role === 'user') return `**Server:** ${message.content ?? ''}`;

	const calls = (message.tool_calls ?? []).map(call => `\`${call.function.name}(${call.function.arguments})\``).join('\n');

	return `**Model:** ${message.content ?? ''}${calls ? `\n\n${calls}` : ''}`;
}
