/** Settles like `work`, or rejects with the reason of `signal` as soon as it is aborted. `work` goes on regardless. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason as Error);

	return new Promise<T>((resolve, reject) => {
		const stop = (): void => reject(signal.reason as Error);

		signal.addEventListener('abort', stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
	});
}
