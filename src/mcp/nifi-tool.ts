import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { NiFiError, type NiFiConnection } from 'nifi-analyzer';
import { z } from 'zod';
import { untilAborted } from '../agent/abort.js';
import { createChangeLog } from '../agent/change-log.js';
import { LlmError } from '../agent/llm.js';
import { runAgent } from '../agent/loop.js';
import { systemPrompt, type ChangeMode } from '../agent/prompt.js';
import { toolsFor } from '../agent/registry.js';
import { errorDetail } from '../agent/tool.js';
import { seconds } from '../agent/words.js';
import type { McpConfig } from '../config.js';
import { loginDescription, loginFor, loginInput, type LoginInput } from './login.js';
import type { Services } from './services.js';

export const MAX_REQUEST_LENGTH = 4000;

const requestInput = {
	request: z.string().trim().min(1).max(MAX_REQUEST_LENGTH)
		.describe('What the user wants, in plain words, such as "Why is the group Deliver slow?" or "Stop the processor Slow enrich".'),
	allow_changes: z.boolean().default(false)
		.describe('True only when the user asked to change NiFi. Otherwise nothing in NiFi is changed.'),
};

export type NifiInput = LoginInput & z.output<z.ZodObject<typeof requestInput>>;
type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export function nifiInput(config: McpConfig): z.ZodType<NifiInput> {
	return loginInput(config).extend(requestInput);
}

export function nifiDescription(config: McpConfig): string {
	const changes = config.mcp.readOnly
		? 'This server is read-only: it never changes NiFi.'
		: 'Set allow_changes to true only when the user asked for a change: starting, stopping, enabling or disabling components; creating groups, ports or connections; importing a flow from a registry or changing the version of a group; changing parameters or processor settings. Without it nothing in NiFi is changed.';

	return `Answers questions about an Apache NiFi in plain words, and makes the changes that were asked for. A model on this server does the work: it reads the flow, the cluster and its node history, parameter contexts, processor settings and versioned groups, finds out why a flow is slow or failing, and answers in a few sentences, followed by the list of every change it made. ${loginDescription(config)} ${changes}`;
}

/** One call of the `nifi` tool: sign in, let the model work, and add what the change log says. */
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
		const answer = await runAgent({
			llm,
			tools: toolsFor({ allowChanges: input.allow_changes, readOnly: config.mcp.readOnly }),
			system: systemPrompt(mode),
			request: input.request,
			changeScope: config.mcp.changeScope,
			context: {
				client: connection.client, owner: connection.owner, jobs, schemaDoc, changes, signal, progress,
				profilesConfigured: config.profiles.size > 0, ...(mask && { mask }),
			},
			maxSteps: config.agent.maxSteps,
			signal,
			onProgress: progress,
		});

		return text(show(withChanges(answer, changes.lines())));
	} catch (error) {
		if (signal.aborted) return fail(stopped(config.agent.timeoutMs, deadline));

		if (error instanceof LlmError) return fail(error.message);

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
function passwordMask(password: string): (message: string) => string {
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
function progressOf(extra: Extra, show: (message: string) => string, detail: (error: unknown) => unknown): (message: string) => void {
	const token = extra._meta?.progressToken;

	if (token === undefined) return () => {};

	let sent = 0;

	return message => {
		sent += 1;
		extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: sent, message: show(message) } })
			.catch((error: unknown) => console.error('A progress notification could not be sent:', detail(error)));
	};
}
