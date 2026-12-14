import type { Router } from 'express';
import { createSignedApi, HttpError, param, parse, type ConnectionRegistry } from 'nifi-analyzer';
import { z } from 'zod';
import type { ApprovalStore } from '../changes/approvals.js';
import { APP_VERSION, type McpConfig } from '../config.js';
import type { McpEndpoint } from '../mcp/http.js';
import type { AppInfo, ChangeRequest, McpTokenInfo, NewMcpToken } from '../shared/api.js';
import type { KeyRing } from './keys.js';

export interface ApiServices {
	readonly config: McpConfig;
	readonly connections: ConnectionRegistry;
	readonly keys: KeyRing;
	readonly approvals: ApprovalStore;
	readonly mcp: McpEndpoint;
}

const SESSION_COOKIE = 'nifi_mcp_session';
const decision = z.object({ decision: z.enum(['approve', 'reject']) });

/** What the web page asks for: signing in, changes that wait for approval, and the key for AI clients. */
export function createApi({ config, connections, keys, approvals, mcp }: ApiServices): Router {
	return createSignedApi({
		connections,
		cookieName: SESSION_COOKIE,
		addRoutes(api, signed) {
			api.get('/app', (_req, res) => {
				res.json({
					version: APP_VERSION,
					defaultUrl: config.nifi.url ?? null,
					verifyTlsByDefault: config.nifi.verifyTls,
					approval: config.mcp.approval,
				} satisfies AppInfo);
			});

			// The page asks for this even in a hidden tab, so it must not keep a forgotten session open.
			api.get('/changes', (req, res) => void res.json(approvals.list(signed(req, { isUse: false }).owner) satisfies ChangeRequest[]));
			api.post('/changes/:id', (req, res) => {
				const { owner } = signed(req);
				const id = param(req, 'id');
				if (!approvals.decide(owner, id, parse(decision, req.body).decision, 'web')) {
					throw new HttpError(409, 'This change was already decided or has expired.');
				}
				res.json(approvals.get(owner, id));
			});

			api.get('/mcp-token', (req, res) => void res.json(keys.info(signed(req).owner) satisfies McpTokenInfo));
			api.post('/mcp-token', (req, res) => {
				const connection = signed(req);
				mcp.disconnect(connection.owner);
				res.status(201).json({ token: keys.create(connection) } satisfies NewMcpToken);
			});
			api.delete('/mcp-token', (req, res) => {
				const { owner } = signed(req);
				keys.revoke(owner);
				mcp.disconnect(owner);
				res.status(204).end();
			});
		},
	});
}
