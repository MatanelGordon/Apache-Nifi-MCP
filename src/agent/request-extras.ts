/**
 * Headers and body fields that the operator adds to requests to the model server, for a proxy or a
 * server of their own (ADR-0013). Both are checked at start. Their values can be secrets, so no
 * problem quotes what was given.
 */
import { RESERVED_FIELDS } from './decision-request.js';

export type Parsed<T> = { readonly value: T } | { readonly problem: string };

/** Headers that belong to the server or to the connection. */
const MANAGED_HEADERS = new Set(['authorization', 'content-length', 'host', 'content-type', 'content-encoding', 'accept', 'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect']);
/**
 * What makes up the request and the form of the answer. A forced `response_format` would keep the
 * decision layer from getting its Y or N.
 */
const SERVER_FIELDS: readonly string[] = [...RESERVED_FIELDS, 'temperature', 'response_format'];
/** Keys that reach the prototype of an object in code that merges it key by key. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** A token of RFC 9110. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
/** Printable ASCII, with spaces and tabs only inside. So no line break can start another header. */
const HEADER_VALUE = /^[!-~](?:[\t -~]{0,4094}[!-~])?$/;
const MAX_HEADERS = 32;
const MAX_HEADERS_TEXT = 16_384;
const MAX_BODY_TEXT = 65_536;
const MAX_DEPTH = 16;
/** The strings and the punctuation of JSON text. Numbers, true, false and null are passed over. */
const JSON_TOKENS = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}:]/g;

/**
 * Whether one object has a key twice, of which `JSON.parse` keeps only the last without a word. For
 * text that `JSON.parse` has accepted: there a colon always follows the key of the innermost object.
 */
function hasRepeatedKey(json: string): boolean {
	const open: Set<unknown>[] = [];
	let text = '';

	for (const [token] of json.matchAll(JSON_TOKENS)) {
		if (token === '{') {
			open.push(new Set());
		} else if (token === '}') {
			open.pop();
		} else if (token === ':') {
			const keys = open.at(-1);
			// Decoded, so that a key written with \u escapes is the same key.
			const key: unknown = JSON.parse(text);

			if (keys?.has(key)) return true;

			keys?.add(key);
		} else {
			text = token;
		}
	}

	return false;
}

function parseObject(text: string): Readonly<Record<string, unknown>> | undefined {
	try {
		const value: unknown = JSON.parse(text);

		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.parse gives a plain object for what is neither null, an array nor a primitive.
		return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
	} catch {
		return undefined;
	}
}

export function parseExtraHeaders(text: string): Parsed<Readonly<Record<string, string>>> {
	if (text.length > MAX_HEADERS_TEXT) return { problem: `must be at most ${MAX_HEADERS_TEXT} characters` };

	const object = parseObject(text);

	if (!object) return { problem: 'must be a JSON object of header names and text values, such as {"x-tenant":"team-a"}' };

	if (hasRepeatedKey(text)) return { problem: 'must not give a name twice. Only the last value would be sent.' };

	const entries = Object.entries(object);

	if (entries.length > MAX_HEADERS) return { problem: `must have at most ${MAX_HEADERS} headers` };

	const headers: [string, string][] = [];
	const seen = new Set<string>();

	for (const [index, [name, value]] of entries.entries()) {
		// By position: a name that is wrong may be a secret that ended up in the wrong place.
		const header = `header ${index + 1}`;
		const lower = name.toLowerCase();

		if (!HEADER_NAME.test(name) || UNSAFE_KEYS.has(lower)) return { problem: `${header}: the name must be 1 to 128 characters of those HTTP allows in a header name, and not __proto__, constructor or prototype` };

		if (MANAGED_HEADERS.has(lower)) return { problem: `must not contain ${lower}. The server sets it itself. For a bearer token set VLLM_TOKEN.` };

		// Sent as one header, with both values.
		if (seen.has(lower)) return { problem: `${header}: the same name was already given. Upper and lower case do not count.` };

		if (typeof value !== 'string' || !HEADER_VALUE.test(value)) return { problem: `${header}: the value must be 1 to 4096 printable ASCII characters, with no line break and no space at either end` };

		seen.add(lower);
		headers.push([name, value]);
	}

	return { value: Object.fromEntries(headers) };
}

/** What is wrong inside a value, or null. Stops at the depth limit, so it cannot run out of stack. */
function problemIn(value: unknown, depth: number): string | null {
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return 'has a number that is too large to send';

		// JSON.parse has already rounded it to the nearest number that a double can hold.
		return Number.isInteger(value) && !Number.isSafeInteger(value)
			? `has a whole number beyond ${Number.MAX_SAFE_INTEGER} either way, which may not be sent exactly. Give it as text, if the model server takes that.`
			: null;
	}

	if (value === null || typeof value !== 'object') return null;

	if (depth > MAX_DEPTH) return `must not be nested more than ${MAX_DEPTH} levels deep`;

	// JSON.parse makes `__proto__` a key like any other, so it shows up here.
	if (Object.keys(value).some(key => UNSAFE_KEYS.has(key))) return 'must not contain the key __proto__, constructor or prototype, at any depth';

	for (const inner of Object.values(value)) {
		const problem = problemIn(inner, depth + 1);

		if (problem) return problem;
	}

	return null;
}

export function parseExtraBody(text: string): Parsed<Readonly<Record<string, unknown>>> {
	if (text.length > MAX_BODY_TEXT) return { problem: `must be at most ${MAX_BODY_TEXT} characters` };

	const object = parseObject(text);

	if (!object) return { problem: 'must be a JSON object, such as {"chat_template_kwargs":{"enable_thinking":false}}' };

	if (hasRepeatedKey(text)) return { problem: 'must not give a key twice in one object. Only the last value would be sent.' };

	const problem = problemIn(object, 1);

	if (problem) return { problem };

	const taken = Object.keys(object).filter(field => SERVER_FIELDS.includes(field));

	return taken.length > 0 ? { problem: `must not contain ${taken.join(', ')}. The server sets that itself` } : { value: object };
}
