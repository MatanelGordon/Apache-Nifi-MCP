import { serve } from 'nifi-analyzer';
import { APP_VERSION, loadHttpConfig } from '../config.js';
import { createApp } from './app.js';

serve({
	loadConfig: loadHttpConfig,
	createApp,
	greeting: ({ mcp, vllm, profiles }, address) => [
		`NiFi MCP ${APP_VERSION} is ready.`,
		`AI clients connect to ${address}/mcp${mcp.readOnly ? ' (read-only)' : ''}${mcp.authToken ? ' with the token of MCP_AUTH_TOKEN' : ''}`,
		`The model is reached at ${new URL(vllm.url).host}`,
		...(profiles.size > 0 ? [`NiFi profiles: ${[...profiles.keys()].join(', ')}`] : []),
	].join('\n'),
});
