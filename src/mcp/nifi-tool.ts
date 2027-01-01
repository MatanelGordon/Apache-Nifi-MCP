import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { NiFiError, type NiFiConnection } from 'nifi-analyzer';
import { z } from 'zod';
import { untilAborted } from '../agent/abort.js';
import { createChangeLog } from '../agent/change-log.js';
import { LlmError } from '../agent/llm.js';
import { runAgent } from '../agent/loop.js';
import { replay, startPlan } from '../agent/plans.js';
import { systemPrompt, type ChangeMode } from '../agent/prompt.js';
import { toolsFor } from '../agent/registry.js';
import { seconds } from '../agent/words.js';
import { ChangeError } from '../changes/resolve.js';
import { planAnswer, planProblem } from './plans.js';
import type { Services } from './services.js';

export const MAX_REQUEST_LENGTH = 4000;

/** What the AI client fills in. The password only signs in to NiFi: the model of this server never sees it. */
// Silently dropping a misspelled dry_run or confirm_plan_id would let the model write at once.
export const nifiInput = z.strictObject({
	nifi: z.url({ protocol: /^https?$/, error: 'must be the address of NiFi, starting with https:// or http://' }).max(2000)
		.describe('Address of NiFi as in the browser, such as https://nifi.example.com:8443/nifi'),
	user: z.string().max(500).default('').describe('NiFi username. Empty for a NiFi without login.'),
	password: z.string().max(5000).default('').describe('Password of that user. Empty for a NiFi without login.'),
	request: z.string().trim().min(1).max(MAX_REQUEST_LENGTH)
		.describe('What the user wants, in plain words, such as "Why is the group Deliver slow?" or "Stop the processor Slow enrich".'),
	allow_changes: z.boolean().default(false)
		.describe('True only when the user asked to change NiFi. Otherwise nothing in NiFi is changed.'),
	dry_run: z.boolean().default(false)
		.describe('With allow_changes, check the changes and return the steps and a plan_id without changing NiFi.'),
	confirm_plan_id: z.string().trim().min(1).max(100).optional()
		.describe('After the user approves the steps, send their plan_id with the same address, username, request and allow_changes=true. Leave out dry_run.'),
});

export type NifiInput = z.output<typeof nifiInput>;
type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export function nifiDescription(readOnly: boolean, requirePlan = false): string {
	const changes = readOnly
		? 'This server is read-only: it never changes NiFi.'
		: `Without allow_changes, nothing changes in NiFi. Set allow_changes to true only when the user asked for a change. You can start, stop, enable or disable components, create groups, ports or connections, import a flow or change a group's version, and set parameters or processor settings. ${requirePlan ? 'A dry run is required.' : 'Changes run at once unless you set dry_run.'} With dry_run=true show the user the planned steps, then use confirm_plan_id only after approval.`;

	return `Answers questions about Apache NiFi. A model on this server reads the flow, cluster and node history, parameter contexts, processor settings and versioned groups. It can diagnose slow or failing flows. Each answer lists any changes made. Give the NiFi address and login with every call. ${changes}`;
}

/** One call of the `nifi` tool: sign in, run the model or the confirmed plan, then add the change log. */
export async function answerCall(services: Services, input: NifiInput, extra: Extra): Promise<CallToolResult> {
	const { config, connections, jobs, schemaDoc, llm } = services;
	const deadline = AbortSignal.timeout(config.agent.timeoutMs);
	const signal = AbortSignal.any([extra.signal, deadline]);
	const progress = progressOf(extra);
	const changes = createChangeLog();
	const mode: ChangeMode = config.mcp.readOnly ? 'read-only' : (input.allow_changes ? 'allowed' : 'not-asked');
	const fail = (problem: string): CallToolResult => ({ ...text(withChanges(problem, changes.lines())), isError: true });

	const problem = planProblem(input, config.mcp, services.plans);

	if (problem) return fail(problem);

	let connection: NiFiConnection;

	try {
		connection = await untilAborted(connections.open({ url: input.nifi, username: input.user, password: input.password }), signal);
	} catch (error) {
		return fail(signal.aborted ? stopped(config.agent.timeoutMs, deadline) : signInProblem(input.nifi, error));
	}

	try {
		const tools = toolsFor({ allowChanges: input.allow_changes, readOnly: config.mcp.readOnly });
		const context = { client: connection.client, owner: connection.owner, jobs, schemaDoc, changes, signal, progress };

		if (input.confirm_plan_id !== undefined) {
			const calls = services.plans.take(input, input.confirm_plan_id);

			await replay(calls, tools, context, { request: input.request, mode: config.mcp.changeScope });

			return text(withChanges('Ran the confirmed plan.', changes.lines()));
		}

		const plan = input.dry_run ? startPlan() : undefined;
		const answer = await runAgent({
			llm, tools, context, plan,
			system: systemPrompt(mode, input.dry_run),
			request: input.request,
			changeScope: config.mcp.changeScope,
			maxSteps: config.agent.maxSteps,
			contextTokens: config.agent.contextTokens,
			signal,
			onProgress: progress,
		});

		if (plan) {
			// Use the resolved login so named profiles for the same NiFi user share one limit.
			const login = { nifi: connection.client.url, user: connection.client.username };

			return text(withChanges(planAnswer(services.plans, input, plan, login), changes.lines()));
		}

		return text(withChanges(answer, changes.lines()));
	} catch (error) {
		if (signal.aborted) return fail(stopped(config.agent.timeoutMs, deadline));

		if (error instanceof LlmError || error instanceof ChangeError) return fail(error.message);

		console.error('The nifi tool failed:', error);

		return fail('Something went wrong in NiFi MCP. Its log has the details.');
	}
}

/** The list comes from the log, never from the model, so it is complete and true. */
export function withChanges(answer: string, lines: readonly string[]): string {
	const list = lines.length === 0 ? 'Nothing was changed in NiFi.' : `Changes made in NiFi:\n${lines.map(line => `- ${line}`).join('\n')}`;

	return `${answer}\n\n${list}`;
}

function text(content: string): CallToolResult {
	return { content: [{ type: 'text', text: content }] };
}

function stopped(timeoutMs: number, deadline: AbortSignal): string {
	return deadline.aborted
		? `The request took longer than ${seconds(timeoutMs)} and was stopped. Ask for less at a time.`
		: 'The request was cancelled.';
}

function signInProblem(url: string, error: unknown): string {
	if (error instanceof NiFiError) return `Could not use NiFi at ${shown(url)}: ${error.message}`;

	console.error('Signing in to NiFi failed:', error);

	return `Could not use NiFi at ${shown(url)}. The log of NiFi MCP has the details.`;
}

/** Without a login that somebody may have put into the address. */
function shown(url: string): string {
	const { protocol, host, pathname } = new URL(url);

	return `${protocol}//${host}${pathname}`.replace(/\/+$/, '');
}

/** Sent only when the AI client asked for progress, by giving a token. */
function progressOf(extra: Extra): (message: string) => void {
	const token = extra._meta?.progressToken;

	if (token === undefined) return () => {};

	let sent = 0;

	return message => {
		sent += 1;
		extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: sent, message } })
			.catch((error: unknown) => console.error('A progress notification could not be sent:', error));
	};
}
