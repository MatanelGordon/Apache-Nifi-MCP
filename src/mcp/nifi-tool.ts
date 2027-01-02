import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { NiFiError, type NiFiConnection } from 'nifi-analyzer';
import { z } from 'zod';
import { untilAborted } from '../agent/abort.js';
import { createChangeLog } from '../agent/change-log.js';
import { DecisionError } from '../agent/decision.js';
import { LlmError } from '../agent/llm.js';
import { runAgent } from '../agent/loop.js';
import { replay, startPlan } from '../agent/plans.js';
import { systemPrompt, type ChangeMode } from '../agent/prompt.js';
import { toolsFor } from '../agent/registry.js';
import { errorDetail } from '../agent/tool.js';
import { seconds } from '../agent/words.js';
import type { McpConfig } from '../config.js';
import { ChangeError } from '../changes/resolve.js';
import { loginDescription, loginFor, loginInput, type LoginInput } from './login.js';
import { planAnswer, planProblem } from './plans.js';
import type { Services } from './services.js';

export const MAX_REQUEST_LENGTH = 4000;

/** What the AI client fills in, without the login part (supplied by loginInput). */
// Silently dropping a misspelled dry_run or confirm_plan_id would let the model write at once.
const requestInput = {
	request: z.string().trim().min(1).max(MAX_REQUEST_LENGTH)
		.describe('What the user wants, in plain words, such as "Why is the group Deliver slow?" or "Stop the processor Slow enrich".'),
	allow_changes: z.boolean().default(false)
		.describe('True only when the user asked to change NiFi. Otherwise nothing in NiFi is changed.'),
	dry_run: z.boolean().default(false)
		.describe('With allow_changes, check the changes and return the steps and a plan_id without changing NiFi.'),
	confirm_plan_id: z.string().trim().min(1).max(100).optional()
		.describe('After the user approves the steps, send their plan_id with the same address, username, request and allow_changes=true. Leave out dry_run.'),
};

export type NifiInput = LoginInput & z.input<z.ZodObject<typeof requestInput>>;
type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export function nifiInput(config: McpConfig): z.ZodType<NifiInput> {
	// Always strict so a misspelled dry_run or confirm_plan_id is rejected, not silently dropped.
	return loginInput(config).extend(requestInput).strict() as z.ZodType<NifiInput>;
}

export function nifiDescription(config: McpConfig, requirePlan = false): string {
	const changes = config.mcp.readOnly
		? 'This server is read-only: it never changes NiFi.'
		: `Without allow_changes, nothing changes in NiFi. Set allow_changes to true only when the user asked for a change. You can start, stop, enable or disable components, create groups, ports, processors or controller services, connect components, move components on the canvas, import a flow or change a group's version, and set parameters or processor settings. ${requirePlan ? 'A dry run is required.' : 'Changes run at once unless you set dry_run.'} With dry_run, show the user the steps, and send confirm_plan_id only after approval.`;

	// For the AI client only: the model behind this tool has no layout tools. The answer of the preview leads to the apply.
	const layout = 'To tidy a canvas, use nifi_layout_preview.';

	return `Answers questions about Apache NiFi. A model reads the flow, cluster and node history, parameter contexts, processor settings and versioned groups. It can diagnose slow or failing flows. Answers list any changes made. ${loginDescription(config)} ${changes} ${layout}`;
}

/** One call of the `nifi` tool: sign in, run the model or the confirmed plan, then add the change log. */
export async function answerCall(services: Services, input: NifiInput, extra: Extra): Promise<CallToolResult> {
	const { config, connections, jobs, schemaDoc, llm } = services;
	const deadline = AbortSignal.timeout(config.agent.timeoutMs);
	const signal = AbortSignal.any([extra.signal, deadline]);
	const login = loginFor(config, input);

	if (typeof login === 'string') return { ...text(login), isError: true };

	const mask = input.profile ? passwordMask(login.password) : undefined;
	const show = (message: string): string => mask ? mask(`Profile ${input.profile}: ${message}`) : message;
	const detail = (error: unknown): unknown => errorDetail(error, mask);
	const progress = progressOf(extra, show, detail);
	const changes = createChangeLog();
	const mode: ChangeMode = config.mcp.readOnly ? 'read-only' : (input.allow_changes ? 'allowed' : 'not-asked');
	const fail = (problem: string): CallToolResult => ({ ...text(show(withChanges(problem, changes.lines()))), isError: true });

	const problem = planProblem(input, config.mcp, services.plans);

	if (problem) return fail(problem);

	let connection: NiFiConnection;

	try {
		signal.throwIfAborted();
		connection = await untilAborted(connections.open(login), signal);
	} catch (error) {
		if (signal.aborted) return fail(stopped(config.agent.timeoutMs, deadline));

		const target = input.profile ? 'NiFi' : `NiFi at ${shown(login.url)}`;

		// A proxy can echo the sign-in form. The analyzer may already have cut the password in half.
		if (input.profile && error instanceof NiFiError && error.status !== undefined) {
			const advice = error.kind === 'credentials'
				? 'Ask the operator to check the profile username and password.'
				: 'Ask the operator to check the profile address and NiFi permissions.';

			return fail(`Could not use NiFi (HTTP ${error.status}). ${advice}`);
		}

		if (error instanceof NiFiError) return fail(`Could not use ${target}: ${error.message}`);

		console.error('Signing in to NiFi failed:', detail(error));

		return fail(`Could not use ${target}. The log of NiFi MCP has the details.`);
	}

	try {
		const tools = toolsFor({ allowChanges: input.allow_changes ?? false, readOnly: config.mcp.readOnly });
		const context = { client: connection.client, owner: connection.owner, jobs, schemaDoc, changes, signal, progress, profilesConfigured: config.profiles.size > 0, ...(mask && { mask }) };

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
			decision: config.mcp.decision,
			maxSteps: config.agent.maxSteps,
			contextTokens: config.agent.contextTokens,
			signal,
			onProgress: progress,
		});

		if (plan) {
			// Use the resolved login so named profiles for the same NiFi user share one limit.
			const planLogin = { nifi: connection.client.url, user: connection.client.username };

			return text(show(withChanges(planAnswer(services.plans, input, plan, planLogin), changes.lines())));
		}

		return text(show(withChanges(answer, changes.lines())));
	} catch (error) {
		if (signal.aborted) return fail(stopped(config.agent.timeoutMs, deadline));

		if (error instanceof LlmError || error instanceof DecisionError || error instanceof ChangeError) return fail(error.message);

		console.error('The nifi tool failed:', detail(error));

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

// Tool results can quote JSON. A proxy can repeat the login with spaces as + or %20.
export function passwordMask(password: string): (message: string) => string {
	const form = new URLSearchParams({ password }).toString().slice('password='.length);
	const spellings = new Set([password, form, encodeURIComponent(password), JSON.stringify(password).slice(1, -1)]);
	// An escaped password may contain the original, so replace the longest spelling first.
	const longestFirst = [...spellings].sort((a, b) => b.length - a.length);

	return message => {
		for (const spelling of longestFirst) message = message.replaceAll(spelling, '***');

		// Token renewal happens inside a tool too. Hide the field even if the proxy response was cut short.
		return message.replaceAll(/\b(?:username=[^&\s]*&)?password=[^&\s]*/gi, 'password=***');
	};
}

/** Without a login that somebody may have put into the address. */
function shown(url: string): string {
	const { protocol, host, pathname } = new URL(url);

	return `${protocol}//${host}${pathname}`.replace(/\/+$/, '');
}

/** Sent only when the AI client asked for progress, by giving a token. */
export function progressOf(extra: Extra, show: (message: string) => string, detail: (error: unknown) => unknown): (message: string) => void {
	const token = extra._meta?.progressToken;

	if (token === undefined) return () => {};

	let sent = 0;

	return message => {
		sent += 1;
		extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: sent, message: show(message) } })
			.catch((error: unknown) => console.error('A progress notification could not be sent:', detail(error)));
	};
}
