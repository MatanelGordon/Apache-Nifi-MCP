/**
 * One run at a time for each canvas. Two previews of the same group would otherwise read the same
 * fingerprint before either one moves anything, and then mix their moves.
 * Shared across all connections to the server. Another process is not held back by it, but each move also
 * checks the old place of its component, so its run stops instead of overwriting this one.
 */
import { untilAborted } from '../agent/abort.js';

export interface LayoutLocks {
	/** Runs the work once every earlier one for this group has ended. A wait ends with `signal`, and then nothing runs. */
	run<T>(nifiUrl: string, groupId: string, signal: AbortSignal, work: () => Promise<T>): Promise<T>;
}

export function createLayoutLocks(): LayoutLocks {
	/** Settles when the last one in the queue has ended. */
	const ends = new Map<string, Promise<void>>();

	return {
		async run(nifiUrl, groupId, signal, work) {
			const key = JSON.stringify([nifiUrl, groupId]);
			const earlier = ends.get(key) ?? Promise.resolve();
			let finish = (): void => undefined;
			const own = new Promise<void>(resolve => { finish = resolve; });
			// Also waits for the earlier ones when this one gives up, so that the next does not start too soon.
			const end = earlier.then(() => own);

			ends.set(key, end);
			void end.finally(() => { if (ends.get(key) === end) ends.delete(key); });

			try {
				await untilAborted(earlier, signal);

				return await work();
			} finally {
				finish();
			}
		},
	};
}
