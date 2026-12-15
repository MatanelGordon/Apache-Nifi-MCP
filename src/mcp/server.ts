import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { APP_VERSION } from '../config.js';
import { answerCall, nifiDescription, nifiInput } from './nifi-tool.js';
import type { Services } from './services.js';

/** One tool, `nifi`. The many tools behind it are for the model of this server only (ADR-0004). */
export function createMcpServer(services: Services): McpServer {
	const server = new McpServer({ name: 'nifi-mcp', title: 'NiFi MCP', version: APP_VERSION });
	server.registerTool('nifi', {
		title: 'NiFi',
		description: nifiDescription(services.config.mcp.readOnly),
		inputSchema: nifiInput,
		// It can change NiFi, and the client's own prompt to allow it is the human check (ADR-0003).
		annotations: { title: 'NiFi', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	}, (input, extra) => answerCall(services, input, extra));
	return server;
}
