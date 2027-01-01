/** Settles like `work`, or rejects with the reason of `signal` as soon as it is aborted. `work` goes on regardless. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- AbortSignal.reason can be any value and is passed through unchanged.
	if (signal.aborted) return Promise.reject(signal.reason);

	return new Promise<T>((resolve, reject) => {
		// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Pass through the original reason from the abort event.
		const stop = (): void => reject(signal.reason);

		signal.addEventListener('abort', stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
	});
}
