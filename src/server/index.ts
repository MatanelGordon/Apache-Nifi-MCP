import { serve } from 'nifi-analyzer';
import { APP_VERSION, loadConfig } from '../config.js';
import { createApp } from './app.js';

serve({
	loadConfig,
	createApp,
	greeting: ({ mcp }, address) => [
		`NiFi MCP ${APP_VERSION} is ready.`,
		`Approve changes and create keys on ${address}`,
		`AI clients connect to ${address}/mcp${mcp.readOnly ? ' (read-only)' : ''}`,
	].join('\n'),
});
