import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Request, RequestHandler, Response } from 'express';
import { createMcpServer } from './server.js';
import type { Services } from './services.js';

export interface McpEndpoint {
	readonly handler: RequestHandler;
	close(): void;
}

interface McpSession { readonly server: McpServer; readonly transport: StreamableHTTPServerTransport; readonly lastUsedAt: number }

/** Sessions keep a call reachable for its cancellation, which arrives as a request of its own. */
const IDLE_MS = 60 * 60_000;
const SWEEP_INTERVAL_MS = 5 * 60_000;
const MAX_SESSIONS = 100;
/** JSON-RPC codes for errors outside a tool call. */
const UNAUTHORIZED = -32001;
const SESSION_NOT_FOUND = -32001;
const BAD_REQUEST = -32000;

/** The MCP endpoint (Streamable HTTP). With MCP_AUTH_TOKEN, every request needs it, not just the first. */
export function createMcpEndpoint(services: Services): McpEndpoint {
	const { authToken } = services.config.mcp;
	/** Least recently used first. */
	const sessions = new Map<string, McpSession>();
	const touch = (id: string, session: McpSession): void => {
		sessions.delete(id);
		sessions.set(id, { ...session, lastUsedAt: Date.now() });
	};
	const end = (id: string): void => {
		const session = sessions.get(id);
		sessions.delete(id);
		void session?.server.close();
	};
	const sweeper = setInterval(() => {
		for (const [id, session] of sessions) if (Date.now() - session.lastUsedAt > IDLE_MS) end(id);
	}, SWEEP_INTERVAL_MS);
	sweeper.unref();

	async function open(): Promise<StreamableHTTPServerTransport> {
		const [oldest] = sessions.keys();
		if (oldest !== undefined && sessions.size >= MAX_SESSIONS) end(oldest);
		const server = createMcpServer(services);
		const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
			sessionIdGenerator: randomUUID,
			onsessioninitialized: id => touch(id, { server, transport, lastUsedAt: Date.now() }),
			onsessionclosed: id => end(id),
		});
		await server.connect(transport as Parameters<McpServer['connect']>[0]);
		return transport;
	}

	return {
		async handler(req, res) {
			if (authToken && !isSame(bearerToken(req), authToken)) {
				res.setHeader('WWW-Authenticate', 'Bearer');
				return fail(res, 401, UNAUTHORIZED, 'Send the token of MCP_AUTH_TOKEN as: Authorization: Bearer <token>.');
			}
			// AI clients are not browsers. A page in a browser could otherwise reach a server on this computer.
			if (req.header('origin')) return fail(res, 403, BAD_REQUEST, 'Browsers may not call this endpoint.');
			const id = req.header('mcp-session-id');
			if (!id) {
				if (req.method !== 'POST' || !isInitializeRequest(req.body)) return fail(res, 400, BAD_REQUEST, 'Start with an initialize request.');
				return (await open()).handleRequest(req, res, req.body);
			}
			const session = sessions.get(id);
			// 404 tells the client to start over, for example after a restart of this server.
			if (!session) return fail(res, 404, SESSION_NOT_FOUND, 'Session not found.');
			touch(id, session);
			return session.transport.handleRequest(req, res, req.body);
		},
		close() {
			clearInterval(sweeper);
			for (const id of [...sessions.keys()]) end(id);
		},
	};
}

function bearerToken(req: Request): string {
	return /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '')?.[1] ?? '';
}

/** Compared by hashes of the same length, in constant time, so the answer time tells nothing about the token. */
function isSame(given: string, expected: string): boolean {
	const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
	return timingSafeEqual(digest(given), digest(expected));
}

function fail(res: Response, status: number, code: number, message: string): void {
	res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}
