/** Who may apply a layout preview, and for how long. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LayoutPreviewResult } from '../../src/layout/options.js';
import { createPreviews, MAX_PREVIEWS, MAX_PREVIEWS_PER_USER } from '../../src/mcp/layout-previews.js';

const TTL = 1000;
const result = {} as LayoutPreviewResult;

afterEach(() => { vi.useRealTimers(); });

describe('layout previews', () => {
	it('are claimed by one caller, until that one gives them back, and can be read all the time', () => {
		const previews = createPreviews(TTL);
		const id = previews.save('http://nifi', 'ada', result);
		const other = previews.save('http://nifi', 'ada', result);

		expect([previews.claim(id), previews.claim(id)]).toEqual([true, false]);
		expect(previews.get(id)).toMatchObject({ id, claimed: true });
		expect(previews.claim(other)).toBe(true);
		previews.release(id);
		expect([previews.claim(id), previews.claim(id), previews.claim(other)]).toEqual([true, false, false]);
		previews.close();
	});

	it('cannot be claimed when unknown or expired, and giving one back does not revive it', () => {
		vi.useFakeTimers();
		const onForget = vi.fn<(id: string) => void>();
		const previews = createPreviews(TTL, onForget);
		const id = previews.save('http://nifi', 'ada', result);

		expect(previews.claim('unknown')).toBe(false);
		expect(previews.claim(id)).toBe(true);
		vi.advanceTimersByTime(TTL);
		expect(onForget).toHaveBeenCalledWith(id);
		previews.release(id);
		expect(previews.get(id)).toBeNull();
		expect(previews.claim(id)).toBe(false);
	});

	it('are kept up to a limit for each NiFi address and user, and the oldest goes first, with its page', () => {
		const onForget = vi.fn<(id: string) => void>();
		const previews = createPreviews(TTL, onForget);
		const [first = '', second = '', ...others] = Array.from({ length: MAX_PREVIEWS_PER_USER }, () => previews.save('http://nifi', 'ada', result));
		const foreign = [previews.save('http://nifi', 'bob', result), previews.save('http://other', 'ada', result)];

		expect(onForget).not.toHaveBeenCalled();
		const latest = previews.save('http://nifi', 'ada', result);

		expect(onForget.mock.calls).toEqual([[first]]);
		expect(previews.get(first)).toBeNull();
		expect(previews.claim(first)).toBe(false);

		for (const id of [second, ...others, ...foreign, latest]) expect(previews.get(id)).toMatchObject({ id });

		previews.close();
	});

	it('are kept up to a limit for the whole process, whoever asked for them', () => {
		const forgotten: string[] = [];
		const previews = createPreviews(TTL, id => { forgotten.push(id); });
		const ids = Array.from({ length: MAX_PREVIEWS + 3 }, (_, index) => previews.save('http://nifi', `user ${index}`, result));

		expect(forgotten).toEqual(ids.slice(0, 3));
		expect(ids.filter(id => previews.get(id) !== null)).toEqual(ids.slice(3));
		previews.close();
	});

	it('make room only once when both limits are reached', () => {
		const forgotten: string[] = [];
		const previews = createPreviews(TTL, id => { forgotten.push(id); });
		const others = Array.from({ length: MAX_PREVIEWS - MAX_PREVIEWS_PER_USER }, (_, index) => previews.save('http://nifi', `user ${index}`, result));
		const own = Array.from({ length: MAX_PREVIEWS_PER_USER }, () => previews.save('http://nifi', 'ada', result));

		previews.save('http://nifi', 'ada', result);
		expect(forgotten).toEqual([own[0]]);
		expect(previews.get(others[0]!)).not.toBeNull();
		previews.close();
	});

	it('leave no timer behind for one that made room', () => {
		vi.useFakeTimers();
		const previews = createPreviews(TTL);

		for (let count = 0; count < MAX_PREVIEWS_PER_USER * 3; count += 1) previews.save('http://nifi', 'ada', result);

		expect(vi.getTimerCount()).toBe(MAX_PREVIEWS_PER_USER);
		previews.close();
		expect(vi.getTimerCount()).toBe(0);
	});
});
