/** How two layers of a request body become one (ADR-0014). */
import { describe, expect, it } from 'vitest';
import { mergeBody } from '../../src/agent/merge-body.js';

const json = (text: string) => JSON.parse(text) as Record<string, unknown>;

function frozen<T>(value: T): T {
	if (value !== null && typeof value === 'object') {
		for (const inner of Object.values(value)) frozen(inner);

		Object.freeze(value);
	}

	return value;
}

describe('the merge of two request bodies', () => {
	it('keeps what the body on top does not have, inside an object too', () => {
		expect(mergeBody({ a: { c: 2 } }, { a: { b: 1 } })).toEqual({ a: { b: 1, c: 2 } });
		expect(mergeBody({ a: { b: 1 } }, { a: { c: 2 } })).toEqual({ a: { b: 1, c: 2 } });
	});

	it('lets the body on top win at each leaf, however deep', () => {
		expect(mergeBody({ a: { b: { c: 1, d: 2 }, e: 3 } }, { a: { b: { c: 9 } } })).toEqual({ a: { b: { c: 9, d: 2 }, e: 3 } });
	});

	it('replaces an array as a whole, and does not merge what is in it', () => {
		expect(mergeBody({ stop: ['a', 'b'], list: [{ x: 1 }] }, { stop: ['c'], list: [{ y: 2 }] })).toEqual({ stop: ['c'], list: [{ y: 2 }] });
		expect(mergeBody({ stop: ['a'] }, { stop: [] })).toEqual({ stop: [] });
	});

	it.each<[string, unknown, unknown]>([
		['a number', { b: 1 }, 5],
		['a text', { b: 1 }, 'text'],
		['false', { b: 1 }, false],
		['null', { b: 1 }, null],
		['an array', { b: 1 }, [1]],
		['an object instead of a number', 5, { b: 1 }],
		['an object instead of null', null, { b: 1 }],
		['an object instead of an array', [1], { b: 1 }],
	])('takes the value on top as it is: %s', (_name, under, over) => {
		expect(mergeBody({ a: under, kept: true }, { a: over })).toEqual({ a: over, kept: true });
	});

	it('changes nothing with an empty object, at any depth', () => {
		expect(mergeBody({ a: { b: 1 } }, { a: {} })).toEqual({ a: { b: 1 } });
		expect(mergeBody({ a: {} }, { a: { b: 1 } })).toEqual({ a: { b: 1 } });
		expect(mergeBody({}, { a: {} })).toEqual({ a: {} });
		expect(mergeBody({ a: {} }, {})).toEqual({ a: {} });
		expect(mergeBody({}, {})).toEqual({});
	});

	it('writes to neither body', () => {
		const under = frozen(json('{"a":{"b":{"c":1}},"list":[{"x":1}]}'));
		const over = frozen(json('{"a":{"b":{"d":2}}}'));
		const merged = mergeBody(under, over) as { a: { b: Record<string, unknown> } };

		expect(merged).toEqual({ a: { b: { c: 1, d: 2 } }, list: [{ x: 1 }] });
		merged.a.b.c = 'changed';
		expect(under).toEqual({ a: { b: { c: 1 } }, list: [{ x: 1 }] });
		expect(over).toEqual({ a: { b: { d: 2 } } });
	});

	it('treats __proto__, constructor and prototype as keys like any other, and reaches no prototype', () => {
		// The settings refuse these in VLLM_EXTRA_BODY, but not below the top of MCP_DECISION_REQUEST_BODY.
		const over = json('{"a":{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}}}}');
		const merged = mergeBody({ a: { kept: 1 } }, over);

		expect(JSON.stringify(merged)).toBe('{"a":{"kept":1,"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}}}}');
		expect(Object.getPrototypeOf(merged.a)).toBe(Object.prototype);
		expect(Object.prototype).not.toHaveProperty('polluted');
		expect(Object).not.toHaveProperty('polluted');
		expect(Function.prototype).not.toHaveProperty('polluted');
	});
});
