#!/usr/bin/env node
/**
 * `nifi-mcp`: the same server, for AI clients that start a program instead of calling an address.
 * It runs in this process. Only messages of the protocol go to stdout, everything else to stderr.
 */
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { describeError } from 'nifi-analyzer';
import { loadConfig, type McpConfig } from '../config.js';
import { createMcpServer } from './server.js';
import { createServices } from './services.js';
import { lastingUndoFolder } from './undo-folder.js';

/**
 * An AI client may start this anywhere, even where nothing can be written, and may start it more
 * than once. Without DATA_DIR each process gets a folder of its own that only this user can open
 * (mkdtemp makes it so), so that one does not remove the analyses of another at its start, nor
 * reads a guide that someone else put there. It goes when the process ends. Only the undo of a layout
 * has to outlive it, so that is kept elsewhere (see `undo-folder.ts`).
 */
const givenDataDir = process.env.DATA_DIR?.trim();

async function dataDir(): Promise<string> {
	if (givenDataDir) return givenDataDir;

	const own = await mkdtemp(path.join(tmpdir(), 'nifi-mcp-'));

	process.once('exit', () => rmSync(own, { recursive: true, force: true }));

	return own;
}

async function settings(): Promise<McpConfig> {
	try {
		return loadConfig({ ...process.env, DATA_DIR: await dataDir() });
	} catch (error) {
		console.error(describeError(error));
		process.exit(1);
	}
}

const config = await settings();
const services = createServices(config, { servesPreviewPages: false, ...!givenDataDir && { undoFolder: lastingUndoFolder(config.dataDir) } });
const transport = new StdioServerTransport();

transport.onclose = () => {
	services.close();
	process.exit(0);
};

process.stdin.on('end', () => void transport.close());

// The folder of its own goes also when the AI client stops this with a signal.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void transport.close());

await createMcpServer(services).connect(transport);
