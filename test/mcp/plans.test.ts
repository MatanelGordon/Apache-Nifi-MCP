import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPlans } from '../../src/mcp/plans.js';

const input = { nifi: 'https://one/nifi', user: 'alice', password: 'first', request: 'Stop A' };
const calls = [{ name: 'stop', args: { processor: 'A' }, summary: 'Stop A', basis: 'one' }];

afterEach(() => {
	vi.useRealTimers();
});

describe('plans kept between calls', () => {
	it('accepts a new password and gives out the steps only once', () => {
		const plans = createPlans(1000);
		const id = plans.save(input, calls);
		const changed = { ...input, password: 'second' };

		expect(plans.take(changed, id)).toEqual(calls);
		expect(() => plans.take(input, id)).toThrow('already used');
	});

	it.each([{ nifi: 'https://two/nifi' }, { user: 'bob' }, { request: 'Stop B' }])('refuses another binding (%j) without spending the plan', difference => {
		const plans = createPlans(1000);
		const id = plans.save(input, calls);

		expect(() => plans.take({ ...input, ...difference }, id)).toThrow('same NiFi address, username and request');
		expect(plans.take(input, id)).toEqual(calls);
	});

	it('expires at the deadline even if the timer has not run yet', () => {
		vi.useFakeTimers();
		const plans = createPlans(1000);
		const id = plans.save(input, calls);

		vi.setSystemTime(Date.now() + 1000);
		expect(() => plans.take(input, id)).toThrow('expired');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('still lets Alice confirm her plan after Bob saves 100 plans', () => {
		const plans = createPlans(60_000);
		const alice = plans.save(input, calls);
		const bob = { ...input, user: 'bob' };
		const ids = Array.from({ length: 100 }, () => plans.save(bob, calls));

		expect(plans.take(input, alice)).toEqual(calls);
		expect(ids.filter(id => plans.check(bob, id) === null)).toEqual(ids.slice(-20));
		plans.close();
	});

	it.each([{ nifi: 'https://two/nifi' }, { user: 'bob' }])('keeps a separate quota for %j', difference => {
		const plans = createPlans(1000, 1);
		const first = plans.save(input, calls);
		const other = { ...input, ...difference };
		const second = plans.save(other, calls);

		expect(plans.take(input, first)).toEqual(calls);
		expect(plans.take(other, second)).toEqual(calls);
	});

	it('evicts within the owner first, then across users if there are still 100 plans', () => {
		const plans = createPlans(60_000, 2);
		const others = Array.from({ length: 99 }, (_, i) => {
			const user = { ...input, user: `user-${i}` };

			return { user, id: plans.save(user, calls) };
		});
		const first = plans.save(input, calls);
		const second = plans.save(input, calls);
		const oldest = others[0]!;

		expect(plans.check(oldest.user, oldest.id)).toContain('Unknown');
		const third = plans.save(input, calls);

		expect(plans.check(input, first)).toContain('Unknown');
		expect(plans.take(input, second)).toEqual(calls);
		expect(plans.take(input, third)).toEqual(calls);

		for (const { user, id } of others.slice(1)) expect(plans.take(user, id)).toEqual(calls);
	});

	it('makes room when a plan expires or is confirmed once', () => {
		vi.useFakeTimers();
		const plans = createPlans(1000, 2);
		const expired = plans.save(input, calls);

		vi.advanceTimersByTime(500);
		const waiting = plans.save(input, calls);

		vi.advanceTimersByTime(500);
		expect(vi.getTimerCount()).toBe(1);
		const confirmed = plans.save(input, calls);

		expect(plans.check(input, expired)).toContain('expired');
		expect(plans.take(input, confirmed)).toEqual(calls);
		expect(plans.check(input, confirmed)).toContain('already used');
		const latest = plans.save(input, calls);

		expect(plans.take(input, waiting)).toEqual(calls);
		expect(plans.take(input, latest)).toEqual(calls);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('evicts the oldest first and forgets plans on timeout and shutdown', () => {
		vi.useFakeTimers();
		const plans = createPlans(1000, 2);
		const oldest = plans.save(input, calls);
		const next = plans.save(input, calls);
		const newest = plans.save(input, calls);

		expect(() => plans.take(input, oldest)).toThrow('Unknown');
		vi.advanceTimersByTime(999);
		expect(plans.take(input, next)).toEqual(calls);
		vi.advanceTimersByTime(1);
		expect(() => plans.take(input, newest)).toThrow('expired');
		const last = plans.save(input, calls);

		plans.close();
		expect(vi.getTimerCount()).toBe(0);
		expect(() => plans.take(input, last)).toThrow('Unknown');
	});
});
