import type { ChatMessage, ToolCall } from './llm.js';

// Lists of NiFi ids take about twice as many tokens as English prose of the same length.
const BYTES_PER_TOKEN = 2;
const MIN_RECENT_CHARS = 2000;
const ASK_FOR_LESS = 'Ask for less, such as a smaller group, a narrower search or fewer rows.';
const RECALL = 'Call it again if needed for a read.';

// A NiFi result can itself contain the text of a notice. Only trust notices we made.
const details = new WeakMap<ChatMessage, { total: number; shown: number; outcome: string | undefined }>();

type Result = Extract<ChatMessage, { role: 'tool' }>;

/** Small models lose track of the request behind longer results. */
export const MAX_RESULT_CHARS = 16_000;

function cutNotice(total: number, shown: number, advice: string): string {
	return `\n\n[Cut: the result has ${total} characters and only the first ${shown} are shown. ${advice}]`;
}

function shortened(message: Result, total: number, shown: number, notice: string): Result {
	const result = { ...message, content: message.content.slice(0, shown) + notice };

	details.set(result, { total, shown, outcome: details.get(message)?.outcome });

	return result;
}

function cut(message: Result, total: number, limit: number, advice: string): Result {
	// If the last code point needs two UTF-16 units, leave both halves out.
	const shown = (message.content.codePointAt(limit - 1) ?? 0) > 0xFF_FF ? limit - 1 : limit;

	return shortened(message, total, shown, cutNotice(total, shown, advice));
}

/** Apply the per-result limit before adding a tool answer to the history. */
export function toolResult(call: ToolCall, content: string, outcome?: string): Result {
	const message: Result = { role: 'tool', tool_call_id: call.id, name: call.function.name, content };

	if (outcome) details.set(message, { total: content.length, shown: content.length, outcome });

	if (content.length <= MAX_RESULT_CHARS) return message;

	return cut(message, content.length, MAX_RESULT_CHARS, outcome ?? ASK_FOR_LESS);
}

/** Count the calls and their arguments too. The model reads the result itself, without JSON escaping. */
function bytes(messages: readonly ChatMessage[]): number {
	return messages.reduce((total, message) => total + Buffer.byteLength(message.content ?? '') + Buffer.byteLength(JSON.stringify({ ...message, content: '' })), 0);
}

// A name can take several bytes per character. Only show whole characters that fit.
function prefixLength(text: string, room: number): number {
	let length = 0;

	for (const character of text) {
		room -= Buffer.byteLength(character);

		if (room < 0) break;

		length += character.length;
	}

	return length;
}

/** An estimate for the messages only. The tool descriptions and the answer also need room in vLLM. */
export function estimateTokens(messages: readonly ChatMessage[]): number {
	return Math.ceil(bytes(messages) / BYTES_PER_TOKEN);
}

/**
 * Change only result text, so each call still has its answer in the right place.
 * Returns the same history when it fits, or undefined when it is time to answer without tools.
 */
export function compactHistory(messages: readonly ChatMessage[], tokens: number, mode: 'tools' | 'final' = 'tools'): readonly ChatMessage[] | undefined {
	let excess = bytes(messages) - tokens * BYTES_PER_TOKEN;

	if (excess <= 0) return messages;

	// Leave room for another read so the model can reuse the same prefix on the next step.
	const reserve = mode === 'tools' ? Math.floor(tokens * BYTES_PER_TOKEN / 4) : 0;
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
		const previous = details.get(message);
		const total = previous?.total ?? content.length;
		const stub = `[Omitted ${total} characters from ${name.replaceAll(/\s+/g, ' ')}. ${previous?.outcome ?? RECALL}]`;
		// Keep short errors and ids. A notice in their place would save very little.
		const size = Buffer.byteLength(content);
		const notice = Buffer.byteLength(stub);

		if (size < 4 * notice) continue;

		// Once the question fits, keep large results even if there is little spare room.
		if (excess <= 0 && size - notice > reserve) break;

		history[index] = shortened(message, total, 0, stub);
		excess -= size - notice;

		if (excess <= -reserve) return history;
	}

	if (excess <= 0) return history;

	// Shorten the largest result first so the others can often stay whole.
	for (const { index, message } of recent.sort((a, b) => Buffer.byteLength(b.message.content) - Buffer.byteLength(a.message.content))) {
		const length = message.content.length;
		// A previous cut may already have added a notice. Never count that as part of the result.
		const previous = details.get(message);
		const total = previous?.total ?? length;
		const available = previous?.shown ?? length;
		// Stop asking for more calls if the model could only read a fragment of the last answer.
		const minimum = mode === 'tools' ? MIN_RECENT_CHARS : 1;

		if (available <= minimum) continue;

		const advice = previous?.outcome ?? ASK_FOR_LESS;
		const size = Buffer.byteLength(message.content);
		const room = size - excess - Buffer.byteLength(cutNotice(total, available, advice));
		// Round the minimum up if it falls in the middle of a character.
		const floor = (message.content.codePointAt(minimum - 1) ?? 0) > 0xFF_FF ? minimum + 1 : minimum;
		const shown = Math.min(available, Math.max(floor, prefixLength(message.content, room)));
		const result = cut(message, total, shown, advice);

		if (Buffer.byteLength(result.content) >= size) continue;

		history[index] = result;
		excess -= size - Buffer.byteLength(result.content);

		if (excess <= 0) return history;
	}

	return undefined;
}
