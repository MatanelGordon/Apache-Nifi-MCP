import { mayHaveHappened, type NiFiClient } from 'nifi-analyzer';

export interface WatchedClient {
	/** The same NiFi client, but every request that changes something is noted. */
	readonly client: NiFiClient;
	/** Whether NiFi took a change, or may have taken one whose answer got lost. */
	readonly mayHaveChanged: () => boolean;
}

/**
 * Tells whether anything may have changed in NiFi through this client. A change that NiFi
 * refused (403, 409) or that never got sent changed nothing; one it took, or whose answer got
 * lost on the way back, may have.
 */
export function watchWrites(client: NiFiClient): WatchedClient {
	let hasWritten = false;
	const write = async <T>(work: Promise<T>): Promise<T> => {
		try {
			const result = await work;

			hasWritten = true;

			return result;
		} catch (error) {
			hasWritten ||= mayHaveHappened(error);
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
