import { mayHaveHappened, NiFiError, type NiFiClient } from 'nifi-analyzer';

export interface WatchedClient {
	/** The same NiFi client, but every request that changes something is noted. */
	readonly client: NiFiClient;
	/** Whether NiFi took a change, or may have taken one whose answer got lost. */
	readonly mayHaveChanged: () => boolean;
}

/**
 * The stricter rule, for a change that is read back afterwards: only a refusal, or a request that was never sent, is
 * sure to have changed nothing. A 500 may come after the change was saved, a 503 from a proxy that lost NiFi
 * after passing the request on, and a page that is not from NiFi takes the place of its answer.
 */
export const isNoRefusal = (error: unknown): boolean =>
	mayHaveHappened(error) || (error instanceof NiFiError && (error.kind === 'not-nifi' || (error.status ?? 0) >= 500));

/**
 * Tells whether anything may have changed in NiFi through this client. A change that NiFi
 * refused (403, 409) or that never got sent changed nothing; one it took, or whose answer got
 * lost on the way back, may have. `mayHaveWorked` decides which failures those are.
 */
export function watchWrites(client: NiFiClient, mayHaveWorked = mayHaveHappened): WatchedClient {
	let hasWritten = false;
	const write = async <T>(work: Promise<T>): Promise<T> => {
		try {
			const result = await work;

			hasWritten = true;

			return result;
		} catch (error) {
			hasWritten ||= mayHaveWorked(error);
			throw error;
		}
	};

	return {
		client: {
			url: client.url,
			username: client.username,
			login: () => client.login(),
			get: (path, options) => client.get(path, options),
			post: (path, body, options) => write(client.post(path, body, options)),
			put: (path, body, options) => write(client.put(path, body, options)),
			delete: (path, options) => write(client.delete(path, options)),
		},
		mayHaveChanged: () => hasWritten,
	};
}
