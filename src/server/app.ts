import express, { type ErrorRequestHandler } from 'express';
import type { App } from 'nifi-analyzer';
import { decisionWarning } from '../agent/decision.js';
import type { McpConfig } from '../config.js';
import { createMcpEndpoint } from '../mcp/http.js';
import { createServices } from '../mcp/services.js';

/** A request holds one sentence of the user, so this is plenty. */
const BODY_LIMIT = '1mb';
/** JSON-RPC codes for a request that is not valid JSON, and for one that is refused otherwise. */
const PARSE_ERROR = -32_700;
const INVALID_REQUEST = -32_600;
const SERVER_ERROR = -32_603;
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i;

/** The server for AI clients: `/mcp` and a health check. There is no page. */
export function createApp(config: McpConfig): App {
	const warning = openToOthersWarning(config);

	if (warning) console.error(warning);

	const services = createServices(config, { servesPreviewPages: true });
	const mcp = createMcpEndpoint(services);
	const closed = new AbortController();

	if (config.mcp.decision) void decisionWarning(services.llm, closed.signal).then(problem => problem && console.error(problem));

	const app = express();

	app.disable('x-powered-by');

	// The proxy right in front of the app adds the real address and protocol of the client.
	if (config.trustProxy) app.set('trust proxy', 1);

	app.get('/health', (_req, res) => void res.json({ status: 'ok' }));
	app.all('/mcp', express.json({ limit: BODY_LIMIT }), mcp.handler);

	// Temporary, view-only layout preview pages (no write endpoint here)
	app.get('/preview/:id', (req, res) => {
		const id = req.params.id ?? '';
		const preview = services.previews.get(id);
		const html = services.previewHtmlCache.get(id);

		if (!preview || !html) {
			return void res.status(404).send('Preview not found or expired.');
		}

		res.setHeader('Content-Type', 'text/html; charset=utf-8');
		res.setHeader('Cache-Control', 'no-store');
		// The page shows texts from NiFi. They are escaped, and even if one were not, no script would run.
		res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");

		return void res.send(html);
	});

	app.use((_req, res) => void res.status(404).json({ error: 'Not found. AI clients connect to /mcp.' }));
	app.use(handleError);

	return {
		express: app,
		close() {
			closed.abort();
			mcp.close();
			services.close();
		},
	};
}

/** Without MCP_AUTH_TOKEN, an address that others can reach hands every NiFi this server reaches to them. */
export function openToOthersWarning({ host, port, mcp, profiles }: McpConfig): string | null {
	if (mcp.authToken) return null;

	// Even on localhost another user can call the tool with a saved login.
	if (profiles.size > 0) {
		return `Warning: NiFi MCP listens on ${host} without MCP_AUTH_TOKEN. Anyone who can reach port ${port} can use these NiFi profiles: ${[...profiles.keys()].join(', ')}. `
			+ 'Set MCP_AUTH_TOKEN even on localhost if others use this computer.';
	}

	if (LOOPBACK.test(host.replace(/^\[(.*)\]$/, '$1'))) return null;

	// Inside a container the server cannot see how Docker publishes its port, so the warning says when it applies.
	return `Warning: NiFi MCP listens on ${host} without MCP_AUTH_TOKEN. If other computers can reach port ${port}, anyone there can use this server, and every NiFi it can reach. `
		+ 'Then set MCP_AUTH_TOKEN. In Docker, a port published only on 127.0.0.1, as docker-compose.yml does, stays on this computer.';
}

/** Errors of Express itself, such as malformed JSON or a body that is too large, carry a status and a safe message. */
const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
	if (res.headersSent) return next(error);

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Express errors may have a status property; its value is checked before use.
	const status = (error as { readonly status?: unknown } | null)?.status;

	if (typeof status === 'number' && status >= 400 && status < 500) {
		const code = status === 400 ? PARSE_ERROR : INVALID_REQUEST;

		return void res.status(status).json({ jsonrpc: '2.0', error: { code, message: error instanceof Error ? error.message : 'Invalid request.' }, id: null });
	}

	console.error('NiFi MCP failed:', error);
	res.status(500).json({ jsonrpc: '2.0', error: { code: SERVER_ERROR, message: 'Something went wrong. The log of NiFi MCP has the details.' }, id: null });
};
