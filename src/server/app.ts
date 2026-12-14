import express from 'express';
import { createConnectionRegistry, createJobManager, createLlmDoc, createWebApp, type App } from 'nifi-analyzer';
import path from 'node:path';
import { createApprovalStore } from '../changes/approvals.js';
import { PROJECT_ROOT, type McpConfig } from '../config.js';
import { createMcpEndpoint } from '../mcp/http.js';
import { createApi } from './api.js';
import { createKeyRing } from './keys.js';

const WEB_ROOT = path.join(PROJECT_ROOT, 'dist', 'web');

export function createApp(config: McpConfig): App {
	const connections = createConnectionRegistry(config.nifi);
	const keys = createKeyRing(config);
	const jobs = createJobManager({ dataDir: config.dataDir, ttlMs: config.analysisTtlMs, maxParallel: config.maxParallelAnalyses });
	const approvals = createApprovalStore({ onAudit: entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry })) });
	const schemaDoc = createLlmDoc(config.dataDir).read;
	const mcp = createMcpEndpoint({
		connectionFor: token => keys.connection(token),
		contextFor: ({ owner, client }) => ({
			owner, client, jobs, approvals, schemaDoc, approval: config.mcp.approval, readOnly: config.mcp.readOnly,
		}),
	});

	return {
		express: createWebApp({
			webRoot: WEB_ROOT,
			trustProxy: config.trustProxy,
			quietPaths: ['/api/changes'],
			addRoutes(app) {
				app.all('/mcp', express.json({ limit: '4mb' }), mcp.handler);
				app.use('/api', express.json({ limit: '1mb' }), createApi({ config, connections, keys, approvals, mcp }));
			},
		}),
		close() {
			mcp.close();
			approvals.close();
			jobs.close();
			keys.close();
			connections.close();
		},
	};
}
