/** Runs the tools of the model directly, without a model, against a fake NiFi. */
import { createJobManager } from 'nifi-analyzer';
import { z } from 'zod';
import { createChangeLog } from '../../src/agent/change-log.js';
import type { AgentTool, ToolContext } from '../../src/agent/tool.js';
import { ALL_TOOLS } from '../../src/agent/registry.js';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor } from '../../nifi-analyzer/test/support/client.js';
import type { FakeNiFi } from '../../nifi-analyzer/test/support/fake-nifi.js';

export interface ToolContextOptions {
	/** For a fake NiFi that was started with a login. */
	readonly login?: { readonly username: string; readonly password: string };
	readonly signal?: AbortSignal;
	/** Shares analyses with another context, as two calls of the same user do. */
	readonly jobs?: ToolContext['jobs'];
}

export interface TestToolContext extends ToolContext {
	/** What the tools reported while they worked, in order. */
	readonly progressMessages: readonly string[];
}

/** A real context, signed in to the fake NiFi, with analyses in a folder that is removed after the test. */
export async function toolContextFor(resources: Resources, nifi: FakeNiFi, options: ToolContextOptions = {}): Promise<TestToolContext> {
	// Retries as often as the real client, but without waiting.
	const client = clientFor(nifi, options.login ?? {});

	await client.login();
	// As the server names the owner of a connection.
	const owner = JSON.stringify([client.url, client.username]);
	const jobs = options.jobs ?? createJobManager({ dataDir: resources.tempDir(), ttlMs: 3_600_000, maxParallel: 2 });

	if (!options.jobs) resources.defer(jobs.close);

	// Runs before that, and before the folder goes. Closing does not wait, and Windows removes no file that a thread still has open.
	resources.defer(() => endAnalyses(jobs, owner));

	let progressMessages: readonly string[] = [];

	return {
		client, owner, jobs,
		schemaDoc: async () => '# The guide',
		changes: createChangeLog(),
		signal: options.signal ?? new AbortController().signal,
		progress: message => { progressMessages = [...progressMessages, message]; },
		get progressMessages() { return progressMessages; },
	};
}

async function endAnalyses(jobs: ToolContext['jobs'], owner: string): Promise<void> {
	const ids = jobs.list(owner).map(job => job.id);

	for (const id of ids) jobs.cancel(owner, id);

	await Promise.all(ids.map(id => jobs.whenDone(owner, id)));
}

/** Checks `args` as the model's call would be checked, then runs the tool. Throws what the tool throws. */
export async function runTool(tool: AgentTool, args: Readonly<Record<string, unknown>>, context: ToolContext): Promise<string> {
	return tool.run(z.object(tool.input).parse(args), context);
}

/** A tool by its name, from every tool there is. */
export function toolNamed(name: string): AgentTool {
	const tool = ALL_TOOLS.find(candidate => candidate.name === name);

	if (!tool) throw new Error(`There is no tool called ${name}.`);

	return tool;
}
