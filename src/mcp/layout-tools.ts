/**
 * Two MCP tools for canvas layout:
 *   nifi_layout_preview — reads the canvas, computes layout options, and over HTTP serves a preview page.
 *   nifi_layout_apply  — applies a chosen option or restores the original (undo).
 *
 * These tools bypass the internal agent loop (ADR-0008): they run without the vLLM model,
 * saving tokens. The LLM is used only for note classification, and for the decision layer when it is on.
 * The server itself calls the tool `move_components`, once for every component that moves.
 */
import { isIPv6 } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { NiFiError, type NiFiConnection } from 'nifi-analyzer';
import { z } from 'zod';
import { untilAborted } from '../agent/abort.js';
import { createChangeLog } from '../agent/change-log.js';
import { errorDetail, isExpected, type ToolContext } from '../agent/tool.js';
import { count } from '../agent/words.js';
import type { McpConfig } from '../config.js';
import { findComponent, quoteName, singleLine } from '../changes/resolve.js';
import { applyLayout, plannedUndo, undoLayout, type Mover } from '../layout/apply.js';
import { computePreview, formatApplySummary, formatPreviewSummary, formatToolCalls, stayingLines } from '../layout/options.js';
import { buildPreviewHtml } from '../layout/preview-html.js';
import { countEntries, type UndoPlan, type UndoRecord } from '../layout/undo.js';
import { readCanvas } from '../nifi/canvas.js';
import { moveComponents } from '../tools/move-components.js';
import type { LayoutPreview } from './layout-previews.js';
import { loginFor, loginInput, type LoginInput } from './login.js';
import { passwordMask, progressOf, withChanges } from './nifi-tool.js';
import type { Services } from './services.js';

type PreviewInput = LoginInput & { readonly group: string; readonly classify_notes: boolean };
type ApplyInput = LoginInput & { readonly preview_id: string; readonly option: string };

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
export type AroundCall = (call: () => Promise<CallToolResult>) => Promise<CallToolResult>;

const previewInput = {
	group: z.string().trim().min(1)
		.describe('The process group to lay out: name, id, path, or "root".'),
	classify_notes: z.boolean().default(true)
		.describe('Ask the configured LLM to classify each note on the canvas. Set false to skip.'),
};

const applyInput = {
	preview_id: z.string().trim().min(1).max(100)
		.describe('The preview_id returned by nifi_layout_preview.'),
	option: z.string().trim().min(1).max(20)
		.describe('Which layout to apply: "B", "C", "D", or "original" to undo a previous apply.'),
};

const NO_UNDO = 'No undo record for this preview_id. It may have expired (24h) or was never applied, nothing was moved, or its file is damaged.';
const NOT_USABLE = 'Unknown, expired or already used preview_id. Call nifi_layout_preview again.';

function text(content: string): CallToolResult {
	return { content: [{ type: 'text', text: content }] };
}

function fail(message: string): CallToolResult {
	return { ...text(message), isError: true };
}

/** Listening on every address, as the URL standard writes it. That is no address to open. */
const WILDCARDS: readonly string[] = ['0.0.0.0', '[::]'];

/** The address browsers open for the pages: the public one, or else where the server listens. */
function previewBase({ publicUrl, host, port }: McpConfig): string {
	if (publicUrl) return publicUrl;

	// An IPv6 address needs brackets, and a URL has no place for the network card in fe80::1%eth0.
	const name = isIPv6(host) ? `[${host.replace(/%.*$/, '')}]` : host;
	const { hostname } = new URL(`http://${name}`);

	return `http://${WILDCARDS.includes(hostname) ? '127.0.0.1' : hostname}:${port}`;
}

export function registerLayoutTools(services: Services, server: McpServer, aroundCall: AroundCall): void {
	const { config } = services;

	server.registerTool('nifi_layout_preview', {
		title: 'NiFi Layout Preview',
		description: 'Reads one NiFi process group and computes layout options (flow down, flow right, grid). '
			+ `Returns ${services.servesPreviewPages ? 'a temporary preview page URL and ' : ''}a text summary of the options with quality metrics. Nothing moves until you call nifi_layout_apply.`,
		inputSchema: loginInput(config).extend(previewInput) as z.ZodType<PreviewInput>,
		annotations: { title: 'NiFi Layout Preview', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	}, (input: PreviewInput, extra: Extra) => aroundCall(() => withNiFi(services, input, extra, async ({ client, signal }) => {
		const group = await findComponent(client, input.group, ['PROCESS_GROUP']);
		const level = await readCanvas(client, group.id);

		if (level.nodes.length === 0) return text(`${quoteName(level.name)} has no components to lay out.`);

		const llm = input.classify_notes ? services.llm : null;
		const result = await computePreview(level, llm, signal);

		if (result.options.length === 0) return text(`${quoteName(level.name)} has nothing to improve.`);

		const previewId = services.previews.save(client.url, client.username, result);
		const preview = services.previews.get(previewId)!;
		const previewUrl = services.servesPreviewPages ? `${previewBase(config)}/preview/${previewId}` : null;

		if (previewUrl) {
			services.previewHtmlCache.set(previewId, buildPreviewHtml(
				level,
				result.currentMetrics,
				result.options,
				result.noteClassifications,
				result.recommendedLetter,
				previewId,
				preview.expires,
				result.staying,
			));
		}

		const ttlMin = Math.round(config.mcp.planTtlMs / 60_000);
		const summary = formatPreviewSummary(result, previewId, previewUrl, ttlMin);

		if (level.isVersioned) {
			return text(`Warning: ${quoteName(level.name)} is inside a version-controlled group. Moving components here counts as local changes.\n\n${summary}`);
		}

		return text(summary);
	})));

	server.registerTool('nifi_layout_apply', {
		title: 'NiFi Layout Apply',
		description: 'Applies a layout option chosen from nifi_layout_preview, or undoes a previous apply with option "original". Call it only after the user chose an option. Each component is moved by a tool call of its own, with scope and revision checks. The canvas fingerprint must match the preview.',
		inputSchema: loginInput(config).extend(applyInput) as z.ZodType<ApplyInput>,
		annotations: { title: 'NiFi Layout Apply', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	}, (input: ApplyInput, extra: Extra) => aroundCall(async () => {
		if (config.mcp.readOnly) return fail('This server is read-only. nifi_layout_apply is not available.');

		const isUndo = input.option.toUpperCase() === 'ORIGINAL';
		const preview = services.previews.get(input.preview_id);
		// An undo outlives the preview. The record on disk has all it needs.
		const undo = isUndo ? services.undo.load(input.preview_id) : null;

		if (isUndo && !undo) return fail(NO_UNDO);

		if (!isUndo && !preview) return fail(NOT_USABLE);

		return withNiFi(services, input, extra, async context => {
			const { client } = context;
			const { nifiUrl, user } = undo ?? preview!;

			if (nifiUrl !== client.url || user !== client.username) return fail('Use the same NiFi address and username as in the preview call.');

			const mover: Mover = { tool: moveComponents, context, judge: config.mcp.decision && services.llm };

			return undo ? undoPreview(services, mover, undo) : applyPreview(services, mover, preview!, input.option);
		});
	}));
}

/** Signs in and runs the work with what a tool needs. Expected problems become an answer. With a profile, its password never shows. */
async function withNiFi(services: Services, input: LoginInput, extra: Extra, work: (context: ToolContext) => Promise<CallToolResult>): Promise<CallToolResult> {
	const { config, connections, jobs, schemaDoc } = services;
	const login = loginFor(config, input);

	if (typeof login === 'string') return fail(login);

	const mask = input.profile ? passwordMask(login.password) : undefined;
	const show = (message: string): string => mask ? mask(message) : message;
	const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(config.agent.timeoutMs)]);
	let connection: NiFiConnection;

	try {
		connection = await untilAborted(connections.open(login), signal);
	} catch (error) {
		// A proxy can echo the sign-in form, so with a profile only the operator gets the details.
		return fail(error instanceof NiFiError && !input.profile ? `Could not connect to NiFi: ${error.message}` : 'Could not connect to NiFi.');
	}

	try {
		const { content, ...rest } = await work({
			client: connection.client, owner: connection.owner, jobs, schemaDoc, changes: createChangeLog(), signal,
			progress: progressOf(extra, show, error => errorDetail(error, mask)), ...mask && { mask },
		});

		return { ...rest, content: content.map(part => part.type === 'text' ? { ...part, text: show(part.text) } : part) };
	} catch (error) {
		if (signal.aborted) return fail('The request was cancelled.');

		if (isExpected(error)) return fail(show(error.message));

		console.error('A layout tool failed:', errorDetail(error, mask));

		return fail('Something went wrong in NiFi MCP. Its log has the details.');
	}
}

/**
 * Saves the record again with what is known by now. When that fails, the earlier one stays, which takes an undo more requests
 * and is as safe: it checks where each component is, and takes as unsettled what the record does not say.
 */
function update({ undo }: Services, record: UndoRecord, entries: UndoPlan, mask: ToolContext['mask']): void {
	try {
		undo.save({ ...record, ...entries });
	} catch (error) {
		console.error('The undo record of a layout could not be updated:', errorDetail(error, mask));

		// A full disk still lets go of a file, and there is nothing in this one to go back to.
		if (countEntries(entries) === 0) undo.remove(record.previewId);
	}
}

function undoPreview(services: Services, mover: Mover, { nifiUrl, groupId, previewId }: UndoRecord): Promise<CallToolResult> {
	return services.layoutLocks.run(nifiUrl, groupId, mover.context.signal, async () => {
		// Read again, because the run this one waited for may have been the apply itself, or another undo.
		const undo = services.undo.load(previewId);

		return undo ? runUndo(services, mover, undo) : fail(NO_UNDO);
	});
}

async function runUndo(services: Services, mover: Mover, undo: UndoRecord): Promise<CallToolResult> {
	const { client, changes, mask } = mover.context;
	const level = await readCanvas(client, undo.groupId);
	const { restored, alreadyBack, secured, toolCalls, skipped, left } = await undoLayout(mover, undo, level);

	// What is back belongs to whoever moves it next, so a second undo must not touch it.
	if (countEntries(left) < countEntries(undo)) update(services, undo, left, mask);

	const lines = [
		countEntries(undo) === 0 ? `Nothing is left to undo in ${quoteName(level.name)}.` : `Undone: restored ${count(restored, 'component')} in ${quoteName(level.name)}.`,
		...alreadyBack > 0 ? [`In the old place already: ${alreadyBack}.`] : [],
		...secured > 0 ? [`For ${count(secured, 'component')}, an earlier move could still have arrived. NiFi took a newer write in the old place, so it refuses that move now.`] : [],
		formatToolCalls(toolCalls),
		...skipped.length > 0 ? [`Could not restore ${skipped.length}:`, ...skipped.map(line => `- ${line}`)] : [],
	];

	return { ...text(withChanges(lines.join('\n'), changes.lines())), ...skipped.length > 0 && { isError: true } };
}

async function applyPreview(services: Services, mover: Mover, { id, result }: LayoutPreview, letter: string): Promise<CallToolResult> {
	const { previews, undo, layoutLocks } = services;
	const { client, changes, mask, signal } = mover.context;
	const { level } = result;
	const chosen = result.options.find(option => option.letter === letter.toUpperCase());

	if (!chosen) return fail(`Option "${letter}" is not available. Choose one of: ${result.options.map(option => option.letter).join(', ')}`);

	// The fingerprint alone does not stop a second run: it fits again after an undo.
	if (!previews.claim(id)) return fail(NOT_USABLE);

	let mayHaveMoved = false;

	try {
		// From before the fingerprint is read, so that a run of another preview of this group counts as a change.
		return await layoutLocks.run(client.url, level.groupId, signal, async () => {
			const current = await readCanvas(client, level.groupId);

			if (current.fingerprint !== level.fingerprint) return fail('The canvas changed since the preview. Call nifi_layout_preview again.');

			const planned = plannedUndo(current, chosen.layout);

			if (countEntries(planned) === 0) return text(`Everything is where option ${chosen.letter} puts it already. Nothing was moved in ${quoteName(level.name)}. ${formatToolCalls(0)}`);

			const record: UndoRecord = { previewId: id, groupId: level.groupId, nifiUrl: client.url, user: client.username, ...planned, createdAt: Date.now() };

			// Before the first move: whatever ends this run, even a crash, the way back is on disk.
			try {
				undo.save(record);
			} catch (error) {
				console.error('The undo record of a layout could not be saved:', errorDetail(error, mask));

				return fail(`The undo record could not be saved, so the layout was not applied. Nothing was moved in ${quoteName(level.name)}. Check the free space and the permissions of the data folder of NiFi MCP, then try again.`);
			}

			// Until the run says otherwise, so that the preview stays used when something breaks.
			mayHaveMoved = true;
			const applied = await applyLayout(mover, current, chosen.layout);
			const { stop, undoNodes: nodes, undoConnections: connections, undoNotes: notes } = applied;

			mayHaveMoved = nodes.length + connections.length + notes.length > 0;

			if (!mayHaveMoved) {
				undo.remove(id);
				const nothing = `Nothing was moved in ${quoteName(level.name)}. ${formatToolCalls(applied.toolCalls)}`;

				return stop ? fail(`Stopped at ${quoteName(stop.stoppedAt)}: ${singleLine(stop.reason)}\n${nothing}`) : text(`Everything is where option ${chosen.letter} puts it already. ${nothing}`);
			}

			// While it is not known what moved, every entry stays. An undo checks where each component is.
			update(services, record, { ...stop?.mayHaveMoved ? planned : { nodes, connections, notes }, unsettled: applied.unsettled }, mask);

			const summary = [
				formatApplySummary(applied.movedNodes + applied.movedConnections + applied.movedNotes, applied.toolCalls, id, chosen.letter, level.name, undo.isLasting(), !stop?.mayHaveMoved),
				...stayingLines(result.staying),
			].join('\n');

			if (!stop) return text(withChanges(summary, changes.lines()));

			const extent = stop.mayHaveMoved
				? 'NiFi may have moved it all the same, or may still do so. What comes after it was not moved. An undo covers it and what was moved before.'
				: 'What comes after it was not moved. An undo covers what was.';

			return fail(withChanges(`Stopped early at ${quoteName(stop.stoppedAt)}: ${singleLine(stop.reason)}\n${extent}\n\n${summary}`, changes.lines()));
		});
	} finally {
		if (!mayHaveMoved) previews.release(id);
	}
}
