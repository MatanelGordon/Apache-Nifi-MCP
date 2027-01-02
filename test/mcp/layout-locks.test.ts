import { describe, expect, it } from 'vitest';
import { createLayoutLocks } from '../../src/mcp/layout-locks.js';

const SIGNAL = new AbortController().signal;
const turn = (): Promise<void> => new Promise(resolve => { setImmediate(resolve); });

function setUp() {
	const locks = createLayoutLocks();
	const log: string[] = [];
	/** A run that lasts until `end` is called. */
	const start = (name: string, { nifi = 'http://a', group = 'g', signal = SIGNAL }: { readonly nifi?: string; readonly group?: string; readonly signal?: AbortSignal } = {}) => {
		let end = (): void => undefined;
		const gate = new Promise<void>(resolve => { end = resolve; });
		const done = locks.run(nifi, group, signal, async () => {
			log.push(name);
			await gate;

			return name;
		});

		return { done, end: () => end() };
	};

	return { locks, log, start };
}

describe('the lock of a canvas', () => {
	it('lets one run at a time, in the order they came', async () => {
		const { log, start } = setUp();
		const runs = ['first', 'second', 'third'].map(name => start(name));

		for (const [i, { end, done }] of runs.entries()) {
			await turn();
			expect(log).toHaveLength(i + 1);
			end();
			await done;
		}

		expect(log).toEqual(['first', 'second', 'third']);
	});

	it('holds back nobody at another group or another NiFi', async () => {
		const { log, start } = setUp();
		const runs = [start('one'), start('other group', { group: 'h' }), start('other NiFi', { nifi: 'http://b' })];

		await turn();
		expect(log).toHaveLength(3);

		for (const { end, done } of runs) {
			end();
			await done;
		}
	});

	it('goes on after a run that failed', async () => {
		const { locks, log, start } = setUp();

		await expect(locks.run('http://a', 'g', SIGNAL, async () => { throw new Error('broken'); })).rejects.toThrow('broken');
		const next = start('next');

		await turn();
		expect(log).toEqual(['next']);
		next.end();
		await next.done;
	});

	it('never runs one that was cancelled while it waited, and still holds back the ones after it', async () => {
		const { log, start } = setUp();
		const controller = new AbortController();
		const first = start('first');
		const cancelled = start('cancelled', { signal: controller.signal });

		await turn();
		controller.abort(new Error('cancelled'));
		await expect(cancelled.done).rejects.toThrow('cancelled');
		const third = start('third');

		await turn();
		expect(log).toEqual(['first']);
		first.end();
		await first.done;
		await turn();
		expect(log).toEqual(['first', 'third']);
		third.end();
		await third.done;
	});
});
