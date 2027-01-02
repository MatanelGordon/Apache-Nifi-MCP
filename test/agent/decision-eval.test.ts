import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { judge, probe, promptOf, readCases, report } from '../../scripts/decision-eval.js';
import { LlmError, UnclearAnswer, type Llm } from '../../src/agent/llm.js';
import { PROJECT_ROOT } from '../../src/config.js';

const cases = readCases(path.join(PROJECT_ROOT, 'scripts/decision-cases.json'));

const llmThat = (decide: Llm['decide']): Llm => ({ address: 'http://model/v1', chat: vi.fn<Llm['chat']>(), json: vi.fn<Llm['json']>(), decide });

describe('the cases for a real model', () => {
	it('are half right and half wrong, in all four ways', () => {
		const count = (kind: string): number => cases.filter(each => each.kind === kind).length;

		expect(cases.length).toBeGreaterThanOrEqual(48);
		expect(count('correct')).toBe(cases.length / 2);

		for (const kind of ['wrong component', 'opposite direction', 'extra parameter', 'extra action']) expect(count(kind)).toBe(cases.length / 8);
	});

	it('are calls that the server would check, each of them different', () => {
		const prompts = cases.map(promptOf);

		expect(new Set(prompts).size).toBe(cases.length);

		for (const prompt of prompts) expect(prompt.length).toBeLessThan(1500);
	});
});

describe('the probe', () => {
	const Y = { yes: true, answer: 'Y', tries: 1, tokens: 2, fields: ['max_tokens', 'temperature'] };

	it('says what the server takes and what a decision costs', async () => {
		const answers = [Y, { ...Y, yes: false, answer: 'N', tries: 3, tokens: 381 }, Y];
		const { text, isUsable } = await probe(llmThat(async () => answers.shift()!));

		expect(isUsable).toBe(true);
		expect(text).toMatch(/^right {3}Is 2 more than 1\? {2}\d+ ms, 2 tokens, asked 1 time, answered "Y"\nright {3}Is 10 less than 3\? {2}\d+ ms, 381 tokens, asked 3 times, answered "N"\n/);
		expect(text).toContain('The server takes max_tokens, temperature.\n\nThe decision layer works with this model.');
	});

	it('says when a model is wrong or gives no answer', async () => {
		expect(await probe(llmThat(async () => Y))).toMatchObject({ isUsable: false, text: expect.stringContaining('WRONG   Is 10 less than 3?') });
		const { text, isUsable } = await probe(llmThat(async () => { throw new UnclearAnswer('The model thinks.', ''); }));

		expect(isUsable).toBe(false);
		expect(text).toMatch(/FAILED {2}Is snow cold\? {2}\d+ ms {2}The model thinks\./);
		expect(text).toContain('does not work with this model yet');
		await expect(probe(llmThat(async () => { throw new LlmError('Could not reach it.'); }))).rejects.toThrow('Could not reach it.');
	});
});

describe('the report', () => {
	const expected = new Map(cases.map(each => [promptOf(each), each.expected === 'accept']));

	it('counts a model that is always right', async () => {
		const results = await judge(llmThat(async prompt => ({ yes: expected.get(prompt) ?? false, answer: 'so' })), cases);

		expect(report(results, false)).toBe([
			'Kind                     Right',
			'correct               36 of 36', 'wrong component         9 of 9', 'opposite direction      9 of 9',
			'extra parameter         9 of 9', 'extra action            9 of 9', '',
			'Right:          72 of 72',
			'False accepts:  0 (a wrong change would have been made)',
			'False rejects:  0 (a right change would have been refused)',
			'No Y or N:      0 (the request would have ended with an error)',
		].join('\n'));
	});

	it('tells false accepts, false rejects and unclear answers apart', async () => {
		const some = [cases.find(each => each.kind === 'correct')!, ...cases.filter(each => each.kind === 'extra action').slice(0, 2)];
		const answers = [false, true];
		const results = await judge(llmThat(async () => {
			const yes = answers.shift();

			if (yes === undefined) throw new UnclearAnswer('Unclear.', 'Hmm');

			return { yes, answer: yes ? 'Y' : 'N' };
		}), some);
		const text = report(results, true);

		expect(text).toContain('Right:          0 of 3');
		expect(text).toContain('False accepts:  1 ');
		expect(text).toContain('False rejects:  1 ');
		expect(text).toContain('No Y or N:      1 ');
		expect(text).toContain(`WRONG  correct, should accept, answered "N"\n       ${some[0]?.request}`);
		expect(text).toContain('WRONG  extra action, should reject, answered "Hmm"');
	});

	it('stops when the model cannot be reached', async () => {
		await expect(judge(llmThat(async () => { throw new LlmError('Could not reach it.'); }), cases)).rejects.toThrow('Could not reach it.');
	});
});
