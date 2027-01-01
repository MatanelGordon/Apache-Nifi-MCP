/** How often a long wait tells the caller that it goes on. */
export const HEARTBEAT_MS = 5000;

/**
 * Sends `message` through `progress` every few seconds until `work` settles. A change can wait
 * minutes for NiFi, and an AI client that hears nothing for that long may give up on the call.
 */
export async function withHeartbeat<T>(progress: (message: string) => void, message: string, work: Promise<T>, intervalMs: number = HEARTBEAT_MS): Promise<T> {
	const timer = setInterval(() => progress(message), intervalMs);

	try {
		return await work;
	} finally {
		clearInterval(timer);
	}
}
