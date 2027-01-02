import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { APP_VERSION } from '../config.js';
import { registerLayoutTools } from './layout-tools.js';
import { answerCall, nifiDescription, nifiInput } from './nifi-tool.js';
import type { Services } from './services.js';

export interface McpServerOptions {
	/** Wraps every call of the tool, such as to know whether one is in progress. */
	readonly aroundCall?: (call: () => Promise<CallToolResult>) => Promise<CallToolResult>;
}

/**
 * Three tools: `nifi`, `nifi_layout_preview`, and `nifi_layout_apply`.
 * The layout tools bypass the agent loop (ADR-0008) to save tokens.
 */
export function createMcpServer(services: Services, { aroundCall = call => call() }: McpServerOptions = {}): McpServer {
	const server = new McpServer({ name: 'nifi-mcp', title: 'NiFi MCP', version: APP_VERSION });

	server.registerTool('nifi', {
		title: 'NiFi',
		description: nifiDescription(services.config, services.config.mcp.requirePlan),
		inputSchema: nifiInput(services.config),
		// It can change NiFi, and the client's own prompt to allow it is the human check (ADR-0003).
		annotations: { title: 'NiFi', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	}, (input, extra) => aroundCall(() => answerCall(services, input, extra)));

	registerLayoutTools(services, server);

	return server;
}
