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
