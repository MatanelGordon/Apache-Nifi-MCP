import { describe, expect, it } from 'vitest';
import { compactHistory, estimateTokens } from '../../src/agent/context.js';
import type { ChatMessage } from '../../src/agent/llm.js';

const start: readonly ChatMessage[] = [
	{ role: 'system', content: 'Use NiFi.' },
	{ role: 'user', content: 'Why is Deliver slow?' },
];

function step(...results: readonly [string, string][]): readonly ChatMessage[] {
	const calls = results.map(([name]) => ({ id: `call-${name}`, type: 'function' as const, function: { name, arguments: '{}' } }));
	return [
		{ role: 'assistant', content: null, tool_calls: calls },
		...results.map(([name, content]) => ({ role: 'tool' as const, tool_call_id: `call-${name}`, name, content })),
	];
}

describe('the context budget', () => {
	it('counts roughly one token per four characters, including the arguments of a call', () => {
		const call = (args: string): ChatMessage => ({
			role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'query', arguments: args } }],
		});
		expect(estimateTokens([call('x'.repeat(400))]) - estimateTokens([call('')])).toBe(100);
		expect(compactHistory(start, estimateTokens(start))).toBe(start);
		expect(compactHistory(start, estimateTokens(start) - 1)).toBeUndefined();
	});

	it('omits only as much as needed, oldest first, keeping the order and every call with its result', () => {
		const old = step(['overview', 'a'.repeat(4000)], ['find', 'b'.repeat(4000)]);
		const recent = step(['analyze', 'c'.repeat(1500)], ['query', 'd'.repeat(1500)]);
		const messages = [...start, ...old, ...recent];
		const history = compactHistory(messages, 2200)!;
		expect(history).toEqual([
			...start, old[0],
			{ ...old[1], content: expect.stringMatching(/^\[Omitted 4000 characters from overview\. Call it again if needed.*\]$/) },
			old[2], ...recent,
		]);
		expect(estimateTokens(history)).toBeLessThanOrEqual(2200);
		expect(compactHistory(history, 2200)).toBe(history);
		expect(messages[3]?.content).toBe('a'.repeat(4000));
	});

	it('leaves short results and previous notices alone as more results arrive', () => {
		const messages = [...start, ...step(['clock', 'Noon'], ['find', 'x'.repeat(8000)]), ...step(['query', 'y'.repeat(3000)])];
		const first = compactHistory(messages, 1200)!;
		const next = compactHistory([...first, ...step(['overview', 'z'.repeat(3000)])], 1200)!;
		expect(next[3]?.content).toBe('Noon');
		expect(next[4]?.content).toContain('8000 characters from find');
		expect(next[6]?.content).toContain('3000 characters from query');
		expect(next.at(-1)?.content).toBe('z'.repeat(3000));
	});

	it('cuts the largest remaining result only after omitting older ones and counts the cut notice too', () => {
		const messages = [
			...start, ...step(['find', 'a'.repeat(2000)]), ...step(['query', 'b'.repeat(4000)], ['overview', 'c'.repeat(1000)]),
			{ role: 'assistant', content: '' }, { role: 'user', content: 'Please answer.' },
		] as const;
		const history = compactHistory(messages, 700)!;
		expect(history[3]?.content).toContain('2000 characters from find');
		expect(history[5]?.content).toMatch(/^b+\n\n\[Cut: the result has 4000 characters and only the first \d+ are shown\./);
		expect(history.slice(6)).toEqual(messages.slice(6));
		expect(estimateTokens(history)).toBeLessThanOrEqual(700);
		expect(compactHistory(history, 700)).toBe(history);
	});

	it('cuts more than one result if necessary and signals when even the calls do not fit', () => {
		const messages = [...start, ...step(['find', 'a'.repeat(3000)], ['query', 'b'.repeat(2000)])];
		const history = compactHistory(messages, 300)!;
		expect(history[3]?.content).toContain('[Cut:');
		expect(history[4]?.content).toContain('[Cut:');
		expect(estimateTokens(history)).toBeLessThanOrEqual(300);
		expect(compactHistory(messages, estimateTokens(start) + 1)).toBeUndefined();
	});
});
