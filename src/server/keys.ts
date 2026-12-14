import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { NiFiError, openConnection, REFUSED_LOGIN_PAUSE_MS, type NiFiConnection } from 'nifi-analyzer';
import type { McpConfig } from '../config.js';
import type { McpTokenInfo } from '../shared/api.js';

/** The keys that AI clients connect with. Each one acts as the NiFi user who created it. */
export interface KeyRing {
	/** Replaces the key this user had before. */
	create(connection: NiFiConnection): string;
	revoke(owner: string): void;
	info(owner: string): McpTokenInfo;
	connection(token: string | undefined): Promise<NiFiConnection | null>;
	close(): void;
}

interface Access { readonly connection: NiFiConnection; readonly createdAt: number; readonly lastUsedAt: number | null }

const IDLE_MS = 7 * 24 * 3_600_000;
const SWEEP_INTERVAL_MS = 10 * 60_000;
const PREFIX = 'nifi_';

export function createKeyRing(config: McpConfig): KeyRing {
	/** By a hash of the key, so the keys themselves are not kept. */
	const accesses = new Map<string, Access>();
	let configured: Promise<NiFiConnection> | null = null;

	/** The connection for MCP_TOKEN, opened on first use and retried after a failure. */
	function configuredConnection(): Promise<NiFiConnection> {
		const { url = '', username = '', password = '', verifyTls, caFile } = config.nifi;
		const attempt = configured ?? openConnection({ url, username, password, verifyTls }, caFile);
		configured = attempt;
		attempt.catch((error: unknown) => {
			const retry = (): void => { if (configured === attempt) configured = null; };
			if (error instanceof NiFiError && error.kind === 'credentials') setTimeout(retry, REFUSED_LOGIN_PAUSE_MS).unref();
			else retry();
		});
		return attempt;
	}

	const revoke = (owner: string): void => {
		for (const [key, access] of accesses) if (access.connection.owner === owner) accesses.delete(key);
	};

	const isIdle = (access: Access): boolean => Date.now() - (access.lastUsedAt ?? access.createdAt) > IDLE_MS;
	// The connection behind a forgotten key holds a password, which should not stay in memory.
	const sweeper = setInterval(() => {
		for (const [key, access] of accesses) if (isIdle(access)) accesses.delete(key);
	}, SWEEP_INTERVAL_MS);
	sweeper.unref();

	return {
		create(connection) {
			revoke(connection.owner);
			const token = `${PREFIX}${randomBytes(32).toString('base64url')}`;
			accesses.set(hash(token), { connection, createdAt: Date.now(), lastUsedAt: null });
			return token;
		},
		revoke,
		info(owner) {
			const access = [...accesses.values()].find(entry => entry.connection.owner === owner);
			return { active: access !== undefined, createdAt: access?.createdAt ?? null, lastUsedAt: access?.lastUsedAt ?? null, readOnly: config.mcp.readOnly };
		},
		async connection(token) {
			if (!token) return null;
			if (config.mcp.token && isSame(token, config.mcp.token)) return configuredConnection();
			const key = hash(token);
			const access = accesses.get(key);
			if (!access) return null;
			if (isIdle(access)) {
				accesses.delete(key);
				return null;
			}
			accesses.set(key, { ...access, lastUsedAt: Date.now() });
			return access.connection;
		},
		close: () => clearInterval(sweeper),
	};
}

function hash(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}

function isSame(a: string, b: string): boolean {
	return timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
}
