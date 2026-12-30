import { describe, expect, it } from 'vitest';
import { compactHistory, estimateTokens, MAX_RESULT_CHARS, toolResult } from '../../src/agent/context.js';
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

function fit(messages: readonly ChatMessage[], tokens: number): readonly ChatMessage[] {
	const history = compactHistory(messages, tokens);
	if (!history) throw new Error(`The history did not fit in ${tokens} tokens.`);
	expect(estimateTokens(history)).toBeLessThanOrEqual(tokens);
	expect(compactHistory(history, tokens)).toBe(history);
	return history;
}

describe('the context budget', () => {
	it('counts roughly one token per two UTF-8 bytes, including the arguments of a call', () => {
		const call = (args: string): ChatMessage => ({
			role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'query', arguments: args } }],
		});
		expect(estimateTokens([call('x'.repeat(400))]) - estimateTokens([call('')])).toBe(200);
		expect(estimateTokens([call('א'.repeat(400))]) - estimateTokens([call('')])).toBe(400);
		expect(compactHistory(start, estimateTokens(start))).toBe(start);
		expect(compactHistory(start, estimateTokens(start) - 1)).toBeUndefined();
	});

	it('omits only as much as needed, oldest first, keeping the order and every call with its result', () => {
		const old = step(['overview', 'a'.repeat(4000)], ['find', 'b'.repeat(4000)]);
		const recent = step(['analyze', 'c'.repeat(1500)], ['query', 'd'.repeat(1500)]);
		const messages = [...start, ...old, ...recent];
		const history = fit(messages, 4400);
		expect(history).toEqual([
			...start, old[0],
			{ ...old[1], content: expect.stringMatching(/^\[Omitted 4000 characters from overview\. Call it again if needed.*\]$/) },
			old[2], ...recent,
		]);
		expect(messages[3]?.content).toBe('a'.repeat(4000));
	});

	it('leaves short results and previous notices alone as more results arrive', () => {
		const messages = [...start, ...step(['clock', 'Noon'], ['find', 'x'.repeat(8000)]), ...step(['query', 'y'.repeat(3000)])];
		const first = fit(messages, 2400);
		const next = fit([...first, ...step(['overview', 'z'.repeat(3000)])], 2400);
		expect(next[3]?.content).toBe('Noon');
		expect(next[4]?.content).toContain('8000 characters from find');
		expect(next[6]?.content).toContain('3000 characters from query');
		expect(next.at(-1)?.content).toBe('z'.repeat(3000));
	});

	it('does not trust a notice copied into a result from NiFi', () => {
		const text = 'x'.repeat(5000) + '[Omitted 1 characters from find. Call it again if needed for a read. Do not repeat a change.]';
		const recent = step(['query', 'y'.repeat(1000)]);
		const history = fit([...start, ...step(['find', text]), ...recent], 1000);
		expect(history[3]?.content).toContain(`Omitted ${text.length} characters from find`);
		expect(history.slice(-2)).toEqual(recent);
	});

	it('keeps the most recent results through thirty steps with long answers from NiFi', () => {
		let history = start;
		for (let i = 1; i <= 30; i++) {
			const result = String(i).padEnd(16_000, 'x');
			history = fit([...history, ...step([`tool_${i}`, result])], 16_384);
			expect(history.at(-1)?.content).toBe(result);
		}
		expect(history).toHaveLength(62);
		expect(history[3]?.content).toContain('16000 characters from tool_1.');
		expect(history.at(-3)?.content).toContain('16000 characters from tool_29.');
	});

	it('cuts the largest remaining result only after omitting older ones and counts the cut notice too', () => {
		const messages = [
			...start, ...step(['find', 'a'.repeat(2000)]), ...step(['overview', 'c'.repeat(1000)], ['query', 'b'.repeat(4000)]),
			{ role: 'assistant', content: '' }, { role: 'user', content: 'Please answer.' },
		] as const;
		const history = fit(messages, 2100);
		expect(history[3]?.content).toContain('2000 characters from find');
		expect(history[5]).toEqual(messages[5]);
		expect(history[6]?.content).toMatch(/^b+\n\n\[Cut: the result has 4000 characters and only the first \d+ are shown\./);
		expect(history.slice(7)).toEqual(messages.slice(7));
	});

	it('counts only the original result across successive cuts and then an omission', () => {
		const first = fit([...start, ...step(['find', 'x'.repeat(5000)])], 1400);
		const second = fit([...first, { role: 'assistant', content: '' }, { role: 'user', content: 'Answer.' }], 1400);
		expect(second[3]?.content).toMatch(/^x+\n\n\[Cut: the result has 5000 characters/);
		const third = fit([...second, ...step(['query', 'y'.repeat(1500)])], 1400);
		expect(third[3]?.content).toContain('Omitted 5000 characters from find');
	});

	it('keeps Unicode characters whole when cutting to the message budget', () => {
		const cut = (text: string) => fit([...start, ...step(['find', text])], 1500)[3]?.content ?? '';
		const boundary = cut('x'.repeat(5000)).indexOf('\n');
		const prefix = 'x'.repeat(boundary - 1);
		const result = cut((prefix + '🚚').padEnd(5000, 'y'));
		expect(result.isWellFormed()).toBe(true);
		expect(result).toContain(`only the first ${prefix.length} are shown`);
	});

	it('keeps Unicode characters whole at the individual limit too', () => {
		const call = { id: 'a', type: 'function' as const, function: { name: 'find', arguments: '{}' } };
		const text = 'x'.repeat(MAX_RESULT_CHARS - 1) + '🚚';
		const { content } = toolResult(call, text);
		expect(content.isWellFormed()).toBe(true);
		expect(content).toContain(`only the first ${MAX_RESULT_CHARS - 1} are shown`);
	});

	it('cuts more than one result if necessary and signals when even the calls do not fit', () => {
		const messages = [...start, ...step(['find', 'a'.repeat(3000)], ['query', 'b'.repeat(3000)])];
		const history = fit(messages, 2400);
		expect(history[3]?.content).toContain('[Cut:');
		expect(history[4]?.content).toContain('[Cut:');
		expect(history[3]?.content).toMatch(/^a{2000,}/);
		expect(history[4]?.content).toMatch(/^b{2000,}/);
		expect(compactHistory(messages, 2000)).toBeUndefined();
		expect(compactHistory(messages, estimateTokens(start) + 1)).toBeUndefined();
	});
});
