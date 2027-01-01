import { createHash } from 'node:crypto';
import { NiFiError, openConnection, REFUSED_LOGIN_PAUSE_MS, type NiFiConnection } from 'nifi-analyzer';

export interface NiFiLogin { readonly url: string; readonly username: string; readonly password: string }

export interface ConnectionSettings {
	readonly verifyTls: boolean;
	readonly caFile: string | undefined;
	readonly localhostAddress: string | undefined;
}

/** Signed-in NiFi clients, so that calls in a row do not sign in every time. */
export interface ConnectionCache {
	open(login: NiFiLogin): Promise<NiFiConnection>;
	close(): void;
}

interface Entry { readonly connection: Promise<NiFiConnection>; readonly lastUsedAt: number }

/** The password lives in a client only while it is used, and for a while after. */
export const IDLE_MS = 15 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export function createConnectionCache(settings: ConnectionSettings, idleMs = IDLE_MS): ConnectionCache {
	/** By address, user and a hash of the password, so that another password signs in anew. */
	const entries = new Map<string, Entry>();
	const isIdle = (entry: Entry): boolean => Date.now() - entry.lastUsedAt > idleMs;
	const sweeper = setInterval(() => {
		for (const [key, entry] of entries) if (isIdle(entry)) entries.delete(key);
	}, Math.min(SWEEP_INTERVAL_MS, idleMs));

	sweeper.unref();

	function signIn(key: string, login: NiFiLogin): Promise<NiFiConnection> {
		const connection = openConnection({ ...login, verifyTls: settings.verifyTls }, settings);

		connection.catch((error: unknown) => {
			const forget = (): void => {
				if (entries.get(key)?.connection === connection) entries.delete(key);
			};

			// Signing in again and again with a wrong password would lock the account in the company directory.
			if (error instanceof NiFiError && error.kind === 'credentials') setTimeout(forget, REFUSED_LOGIN_PAUSE_MS).unref();
			else forget();
		});

		return connection;
	}

	return {
		open(login) {
			const key = JSON.stringify([login.url.trim(), login.username.trim(), hash(login.password)]);
			const known = entries.get(key);
			const connection = known && !isIdle(known) ? known.connection : signIn(key, login);

			entries.set(key, { connection, lastUsedAt: Date.now() });

			return connection;
		},
		close() {
			clearInterval(sweeper);
			entries.clear();
		},
	};
}

function hash(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}
