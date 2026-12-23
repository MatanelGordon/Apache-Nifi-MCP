import type { ChatMessage } from './llm.js';

const CHARS_PER_TOKEN = 4;
const RECALL = 'Call it again if needed for a read. Do not repeat a change.';

// A NiFi result can itself contain the text of a notice. Only trust notices we made.
const omitted = new WeakSet<ChatMessage>();

/** Count the calls and their arguments too. The model reads the result itself, without JSON escaping. */
function characters(messages: readonly ChatMessage[]): number {
	return messages.reduce((total, message) => total + (message.content?.length ?? 0) + JSON.stringify({ ...message, content: '' }).length, 0);
}

/** An estimate for the messages only. The tool descriptions and the answer also need room in vLLM. */
export function estimateTokens(messages: readonly ChatMessage[]): number {
	return Math.ceil(characters(messages) / CHARS_PER_TOKEN);
}

/**
 * Change only result text, so each call still has its answer in the right place.
 * Returns the same history when it fits, or undefined when it is time to answer without tools.
 */
export function compactHistory(messages: readonly ChatMessage[], tokens: number): readonly ChatMessage[] | undefined {
	let excess = characters(messages) - tokens * CHARS_PER_TOKEN;
	if (excess <= 0) return messages;

	const history = [...messages];
	// A step can call several tools. Keep all their results together, even after an empty answer.
	const latest = messages.findLastIndex(message => message.role === 'assistant' && message.tool_calls?.length);
	const recent = [];
	for (const [index, message] of messages.entries()) {
		if (message.role !== 'tool') continue;
		if (index > latest) {
			recent.push({ index, message });
			continue;
		}
		const { name, content } = message;
		const stub = `[Omitted ${content.length} characters from ${name.replace(/\s+/g, ' ')}. ${RECALL}]`;
		if (content.length <= stub.length || omitted.has(message)) continue;
		const notice = { ...message, content: stub };
		omitted.add(notice);
		history[index] = notice;
		excess -= content.length - stub.length;
		if (excess <= 0) return history;
	}

	// Shorten the largest result first so the others can often stay whole.
	for (const { index, message } of recent.sort((a, b) => b.message.content.length - a.message.content.length)) {
		const length = message.content.length;
		const notice = (shown: number) => `\n\n[Cut: the result has ${length} characters and only the first ${shown} are shown. Ask for less.]`;
		const shown = Math.max(1, length - excess - notice(length).length);
		const content = message.content.slice(0, shown) + notice(shown);
		if (content.length >= length) continue;
		history[index] = { ...message, content };
		excess -= length - content.length;
		if (excess <= 0) return history;
	}
	return undefined;
}
