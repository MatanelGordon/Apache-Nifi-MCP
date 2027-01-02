/** Who may apply a layout preview, and for how long. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LayoutPreviewResult } from '../../src/layout/options.js';
import { createPreviews } from '../../src/mcp/layout-previews.js';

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
});
