/**
 * How one yes or no question is asked, so that it works on any OpenAI-compatible server (ADR-0008).
 * Servers differ in which fields they take and in where the thoughts of a model end up. What a
 * server refuses is learned from its answer, and what it takes is remembered.
 */
import { isDeepStrictEqual } from 'node:util';
import { mergeBody } from './merge-body.js';

export interface DecisionRequestSettings {
	/** The room for the last try, when the model did not answer with less (MCP_DECISION_MAX_TOKENS). */
	readonly maxTokens: number;
	/** Fields of the operator for a server this file does not foresee (MCP_DECISION_REQUEST_BODY). */
	readonly body: Readonly<Record<string, unknown>>;
}

export const DEFAULT_DECISION_REQUEST: DecisionRequestSettings = { maxTokens: 1024, body: {} };

/** What the operator may not set: it would change the question, or the form of the answer. */
export const RESERVED_FIELDS: readonly string[] = [
	'model', 'messages', 'stream', 'stream_options', 'tools', 'tool_choice', 'functions', 'function_call',
	'logprobs', 'top_logprobs', 'n', 'max_tokens', 'max_completion_tokens',
];

/** A model that does not think needs one or two tokens. More is only for one that does. */
const FIRST_TRIES: readonly number[] = [16, 64];

/** What came back from the server: a message, or a refusal of the request as it is (HTTP 400 or 422). */
export type Posted =
	| { readonly kind: 'answer'; readonly content: string; readonly isCut: boolean; readonly tokens: number | undefined }
	| { readonly kind: 'refused'; readonly text: string; readonly param: string | undefined; readonly error: Error };

export interface Answered {
	/** Undefined when it was neither Y nor N at the last try. */
	readonly yes: boolean | undefined;
	readonly answer: string;
	/** At the last try there was nothing but thoughts, or the text was cut before its end. */
	readonly isThinking: boolean;
	readonly tries: number;
	/** Of all tries, when the server counts them. */
	readonly tokens: number | undefined;
	/** The fields the server took besides the model and the question. */
	readonly fields: readonly string[];
}

// --- Reading the answer ----------------------------------------------------------------------

const THOUGHTS = /<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi;
/** Some chat templates open the block themselves, so that only its end is in the text. */
const THOUGHTS_BEFORE = /^[\s\S]*<\/(?:think|thinking|reasoning)>/i;
const THOUGHTS_OPEN = /^\s*<(?:think|thinking|reasoning)>/i;
const FENCE = /```[\w-]*\r?\n/g;

/** The text without thoughts. Without a reasoning parser, vLLM, SGLang and llama.cpp leave them in it. */
const withoutThoughts = (content: string): string => content.replaceAll(THOUGHTS, '').replace(THOUGHTS_BEFORE, '').trim();

/** Y or N from the first word alone, so that “Yellow” is no Y, and a text that only mentions one is no answer. */
export function parseYesNo(content: string): boolean | undefined {
	const text = withoutThoughts(content).replaceAll(FENCE, '').replace(/^[^\p{L}\p{N}]+/u, '');
	const [first = ''] = text.split(/\s/u);

	switch (first.replace(/[^\p{L}\p{N}]+$/u, '').toLowerCase()) {
		case 'y': case 'yes': return true;
		case 'n': case 'no': return false;
		default: return undefined;
	}
}

/**
 * A text that was cut can be the start of a thought, such as “Yes, the user wants…”. Then only a
 * single word is an answer, and anything longer needs another try with more room.
 */
const settled = ({ content, isCut }: { readonly content: string; readonly isCut: boolean }): boolean | undefined =>
	isCut && /\s/u.test(withoutThoughts(content)) ? undefined : parseYesNo(content);

// --- Finding out what the server takes -------------------------------------------------------

type Field = 'temperature' | 'reasoning_effort' | 'chat_template_kwargs' | 'max_tokens';

const FIELDS: Readonly<Record<Exclude<Field, 'max_tokens'>, unknown>> = {
	temperature: 0,
	// Switches thinking off in LM Studio, Ollama, llama.cpp, SGLang, new vLLM and OpenAI, for models that allow it.
	reasoning_effort: 'none',
	// The same for the chat templates of every vLLM, llama.cpp and SGLang.
	chat_template_kwargs: { enable_thinking: false },
};

/** How a refusal names a field. Ollama writes “invalid reasoning value”. */
const NAMED: Readonly<Record<Field, RegExp>> = {
	temperature: /\btemperature\b/i,
	reasoning_effort: /\breasoning/i,
	chat_template_kwargs: /\b(?:chat_template_kwargs|enable_thinking)\b/i,
	max_tokens: /\bmax_tokens\b/i,
};
/** When a refusal names none of them: the least common field goes first. */
const LEAST_COMMON_FIRST: readonly Field[] = ['reasoning_effort', 'chat_template_kwargs', 'temperature', 'max_tokens'];
/** OpenAI answers with HTTP 400 when a model thinks until its tokens run out. The request itself was fine. */
const RAN_OUT = /could not finish the message because max_tokens/i;

/** The fields whose value of ours was given up so far. `max_tokens` is not left out but sent as `max_completion_tokens`, as OpenAI wants it. */
type GivenUp = ReadonlySet<Field>;

/** What the operator set, lowest first: VLLM_EXTRA_BODY, then MCP_DECISION_REQUEST_BODY. */
type Fixed = readonly [extraBody: Readonly<Record<string, unknown>>, decisionBody: Readonly<Record<string, unknown>>];

/** Gives up the field that the refusal is about, or null when none is left. So there are four changes at most. */
function giveUp(givenUp: GivenUp, fixed: Fixed, { text, param }: { readonly text: string; readonly param: string | undefined }): GivenUp | null {
	const now = fieldsFor(givenUp, 0, fixed);
	// Only what changes the request: not a field whose value of ours those of the operator cover.
	const left = LEAST_COMMON_FIRST.filter(field => !givenUp.has(field) && !isDeepStrictEqual(fieldsFor(new Set([...givenUp, field]), 0, fixed), now));
	const byParam = param === undefined ? undefined : left.find(field => NAMED[field].test(param));
	// “Unsupported parameter: 'max_tokens'… Use 'max_completion_tokens'”: what is wrong comes first.
	const named = left.map(field => ({ field, at: text.search(NAMED[field]) })).filter(({ at }) => at >= 0).sort((a, b) => a.at - b.at)[0]?.field;
	const field = byParam ?? named ?? left[0];

	return field ? new Set([...givenUp, field]) : null;
}

function fieldsFor(givenUp: ReadonlySet<string>, maxTokens: number, [extraBody, decisionBody]: Fixed): Readonly<Record<string, unknown>> {
	const own = Object.entries(FIELDS).filter(([field]) => !givenUp.has(field));
	const ours = { [givenUp.has('max_tokens') ? 'max_completion_tokens' : 'max_tokens']: maxTokens, ...Object.fromEntries(own) };

	// The operator's fields go on top, and are never given up: also not those inside an object of ours.
	// One layer after the other: joined first, a `null` in the lower one would be lost under an object in
	// the upper one, and our value would stay (ADR-0014).
	return mergeBody(mergeBody(ours, extraBody), decisionBody);
}

/** Asks with `post`. One of these belongs to one model on one server, and remembers what that takes. */
export function createDecisionRequest(settings: DecisionRequestSettings, post: (fields: Readonly<Record<string, unknown>>, prompt: string, signal: AbortSignal) => Promise<Posted>, extraBody: Readonly<Record<string, unknown>> = {}) {
	const fixed: Fixed = [extraBody, settings.body];
	const rooms = [...FIRST_TRIES.filter(room => room < settings.maxTokens), settings.maxTokens];
	let known: GivenUp = new Set();
	let logged = '';

	async function askOnce(prompt: string, room: number, signal: AbortSignal) {
		for (let givenUp = known; ;) {
			const fields = fieldsFor(givenUp, room, fixed);
			const posted = await post(fields, prompt, signal);
			const ranOut = posted.kind === 'refused' && RAN_OUT.test(posted.text);

			if (posted.kind === 'answer' || ranOut) {
				// Only now: a request that is refused to the end has another problem, which says nothing about the fields.
				known = givenUp;
				const names = Object.keys(fields);

				if (logged !== names.join(',')) console.error(`The decision layer asks the model with ${names.join(', ')}.`);

				logged = names.join(',');

				return { names, ...(posted.kind === 'answer' ? posted : { content: '', isCut: true, tokens: undefined }) };
			}

			const next = giveUp(givenUp, fixed, posted);

			if (!next) throw posted.error;

			givenUp = next;
		}
	}

	return async (prompt: string, signal: AbortSignal): Promise<Answered> => {
		let tokens: number | undefined;

		for (const [index, room] of rooms.entries()) {
			const { content, isCut, names, tokens: used } = await askOnce(prompt, room, signal);

			if (used !== undefined) tokens = (tokens ?? 0) + used;

			const yes = settled({ content, isCut });

			if (yes === undefined && index < rooms.length - 1) continue;

			const isThinking = yes === undefined && (isCut || !withoutThoughts(content) || THOUGHTS_OPEN.test(content));

			return { yes, answer: content, isThinking, tries: index + 1, tokens, fields: names };
		}

		throw new Error('There is always one try.');
	};
}
