#!/usr/bin/env node
/**
 * `nifi-mcp`: the same server, for AI clients that start a program instead of calling an address.
 * It runs in this process. Only messages of the protocol go to stdout, everything else to stderr.
 */
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { describeError } from 'nifi-analyzer';
import { loadConfig, type McpConfig } from '../config.js';
import { createMcpServer } from './server.js';
import { createServices } from './services.js';

/** An AI client may start this anywhere, even where nothing can be written. Analyses are temporary anyway. */
const DEFAULT_DATA_DIR = path.join(tmpdir(), 'nifi-mcp');

function settings(): McpConfig {
	try {
		return loadConfig({ ...process.env, DATA_DIR: process.env.DATA_DIR?.trim() || DEFAULT_DATA_DIR });
	} catch (error) {
		console.error(describeError(error));
		process.exit(1);
	}
}

const services = createServices(settings());
const transport = new StdioServerTransport();
transport.onclose = () => {
	services.close();
	process.exit(0);
};
process.stdin.on('end', () => void transport.close());
await createMcpServer(services).connect(transport);
