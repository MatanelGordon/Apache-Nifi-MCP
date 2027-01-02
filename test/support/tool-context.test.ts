import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { toolContextFor } from './tool-context.js';

const resources = useResources();

it('ends an analysis that still runs before its folder goes, because Windows removes no open file', async () => {
	const nifi = await resources.nifi();

	addSampleFlow(nifi);
	nifi.fail({ path: /bulletin/, delayMs: 600_000 });
	const folder = mkdtempSync(path.join(tmpdir(), 'nifi-mcp-context-'));

	resources.defer(() => rmSync(folder, { recursive: true, force: true, maxRetries: 20 }));
	let cleanups: readonly (() => unknown)[] = [];
	const context = await toolContextFor({ ...resources, tempDir: () => folder, defer: close => { cleanups = [close, ...cleanups]; } }, nifi);
	const { id } = context.jobs.start(context.owner, context.client, { groupId: 'root', provenanceEvents: 0 });

	// By now its thread has the database open.
	await expect.poll(() => context.jobs.get(context.owner, id)?.step).toBe('bulletins');
	expect(readdirSync(folder)).not.toEqual([]);

	for (const close of cleanups) await close();

	expect(readdirSync(folder)).toEqual([]);
});
