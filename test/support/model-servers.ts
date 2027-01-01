/**
 * Model servers as their documentation and their errors describe them, for the one thing the decision
 * layer needs from them: a short answer of a model that thinks. Each is a turn for `startFakeVllm`.
 */
import type { ChatBody, Turn } from './fake-vllm.js';

type Body = ChatBody & Readonly<Record<string, unknown>>;
type Server = (request: ChatBody) => Turn;

interface Model {
	/** What it writes after its thoughts. */
	readonly answer: string;
	/** How many tokens it thinks for. */
	readonly thinks?: number;
}

const serve = (run: (body: Body) => Turn): Server => request => run(request as Body);
const room = (body: Body): number => Number(body.max_completion_tokens ?? body.max_tokens ?? Infinity);
const kwargs = (body: Body): Readonly<Record<string, unknown>> => (body.chat_template_kwargs ?? {}) as Readonly<Record<string, unknown>>;
const isOff = (body: Body): boolean => body.reasoning_effort === 'none' || kwargs(body).enable_thinking === false;

/** One word for each token, and the answer as one more. */
function generate({ answer, thinks = 300 }: Model, thinking: boolean, limit: number) {
	const thought = thinking ? thinks : 0;
	const isCut = limit <= thought;

	// It begins with a Y on purpose: a thought that was cut must never pass for an answer.
	return { thoughts: ['Yes,', ...Array.from({ length: Math.max(thought - 1, 0) }, () => 'hmm')].slice(0, Math.min(limit, thought)).join(' '), content: isCut ? '' : answer, isCut, used: isCut ? limit : thought + 1 };
}

const reply = (message: object, { isCut, used }: { readonly isCut: boolean; readonly used: number }): Turn => ({
	raw: { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: isCut ? 'length' : 'stop' }], usage: { completion_tokens: used } },
});

/** The thoughts are in a field of their own: `reasoning` in new vLLM and in Ollama, `reasoning_content` in the others. */
const separate = (field: string, model: Model, switches: (body: Body) => boolean): Server => serve(body => {
	const made = generate(model, !switches(body), room(body));

	return reply({ content: made.content, ...(made.thoughts && { [field]: made.thoughts }) }, made);
});

/** vLLM takes unknown fields, and with a reasoning parser it separates the thoughts. */
export const vllmWithParser = (model: Model): Server => separate('reasoning', model, isOff);

/** Without a parser the thoughts stay in the text. `opened`: the chat template already wrote `<think>`. This model cannot stop thinking. */
export const vllmWithoutParser = (model: Model, { opened }: { readonly opened: boolean }): Server => serve(body => {
	const made = generate(model, true, room(body));

	return reply({ content: `${opened ? '' : '<think>\n'}${made.thoughts}${made.isCut ? '' : `\n</think>\n\n${made.content}`}` }, made);
});

/** LM Studio ignores `chat_template_kwargs`. Measured with Qwen 3.5 9B and Gemma 4 E4B. */
export const lmStudio = (model: Model): Server => separate('reasoning_content', model, body => body.reasoning_effort === 'none');

/** Ollama ignores what it does not know. A model that cannot stop thinking uses its lowest level. */
export const ollama = (model: Model, { canStop }: { readonly canStop: boolean }): Server => separate('reasoning', model, body => canStop && body.reasoning_effort === 'none');

/** Nothing switches the thoughts off. */
export const stubborn = (model: Model): Server => separate('reasoning_content', model, () => false);

const openAiError = (message: string, param: string | null, code: string | null): Turn => ({ status: 400, raw: { error: { message, type: 'invalid_request_error', param, code } } });

/** A reasoning model of OpenAI, which takes neither `max_tokens`, nor another temperature, nor the effort `none`. */
export const openAi = (model: Model): Server => serve(body => {
	if ('chat_template_kwargs' in body) return openAiError("Unknown parameter: 'chat_template_kwargs'.", 'chat_template_kwargs', 'unknown_parameter');

	if ('max_tokens' in body) return openAiError("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", 'max_tokens', 'unsupported_parameter');

	if (body.temperature !== undefined && body.temperature !== 1) return openAiError("Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.", 'temperature', 'unsupported_value');

	if (body.reasoning_effort === 'none') return openAiError("Unsupported value: 'reasoning_effort' does not support 'none' with this model. Supported values are: 'low', 'medium', and 'high'.", 'reasoning_effort', 'unsupported_value');

	const made = generate(model, true, room(body));

	return made.isCut
		? openAiError('Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens.', null, null)
		: reply({ content: made.content }, made);
});

const STANDARD = new Set(['model', 'messages', 'max_tokens', 'temperature', 'stream', 'tools']);
/** Refuses every field it does not know. `names`: whether it says which. */
export const strict = (model: Model, { status, names }: { readonly status: number; readonly names: boolean }): Server => serve(body => {
	const unknown = Object.keys(body).find(field => !STANDARD.has(field));

	if (!unknown) return reply({ content: model.answer }, { isCut: false, used: 1 });

	return names
		? { status, raw: { detail: [{ type: 'extra_forbidden', loc: ['body', unknown], msg: 'Extra inputs are not permitted' }] } }
		: { status, raw: { error: { message: 'Extra inputs are not permitted' } } };
});
