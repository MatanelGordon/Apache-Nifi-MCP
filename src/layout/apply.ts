/**
 * Carries out a layout the user chose, or takes it back: one call of the tool `move_components`
 * per component, each with that one component only. So every move passes the checks of the
 * tool (arguments, scope, decision layer), and is read back and listed in the change log.
 *
 * Owner decision: try again a few times after a failure that may pass, then STOP at the first one that
 * stays, report what changed and offer undo.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { NiFiError, type Point } from 'nifi-analyzer';
import { DecisionError } from '../agent/decision.js';
import { dispatchChange } from '../agent/dispatch.js';
import type { Llm } from '../agent/llm.js';
import { errorDetail, type AgentTool, type ToolContext } from '../agent/tool.js';
import { ChangeError } from '../changes/resolve.js';
import type { Layout, Level } from './model.js';
import type { NoteUndoEntry, UndoBendEntry, UndoEntry } from './undo.js';

/** Waits before the next try. Its length is the number of retries. */
const RETRY_DELAYS_MS: readonly number[] = [100, 200, 400];

/** What `move_components` needs for one component: a place, or bends for a connection. */
type Goal = { readonly x: number; readonly y: number } | { readonly bends: readonly Point[] };

export interface Mover {
	/** `move_components`. */
	readonly tool: AgentTool;
	readonly context: ToolContext;
	/** Given when the decision layer is on. */
	readonly judge?: Llm | undefined;
	readonly retryDelaysMs?: readonly number[];
}

export interface ApplyStop {
	/** Name or id of the component that could not be moved. */
	readonly stoppedAt: string;
	readonly reason: string;
}

export interface ApplyResult {
	readonly movedNodes: number;
	readonly movedConnections: number;
	readonly movedNotes: number;
	/** How often `move_components` was called, retries included. Counted where it is called. */
	readonly toolCalls: number;
	readonly undoNodes: readonly UndoEntry[];
	readonly undoConnections: readonly UndoBendEntry[];
	readonly undoNotes: readonly NoteUndoEntry[];
	/** Set when a failure or a cancellation ended it early. */
	readonly stop?: ApplyStop;
}

/** A network failure or an error of the server may pass. A refusal does not. */
function isTransient(error: unknown): boolean {
	const cause = error instanceof ChangeError ? error.cause : error;

	return cause instanceof NiFiError && (cause.status === undefined || cause.status >= 500);
}

interface Outcome { readonly calls: number; readonly mayHaveMoved: boolean; readonly problem: string | null }

const showGoal = (goal: Goal): string => 'bends' in goal
	? `Set the bends of it to ${JSON.stringify(goal.bends)}`
	: `Move it to x ${goal.x}, y ${goal.y}`;

/** One component, by id, so that no name from the flow can lead to another one. */
async function moveOne({ tool, context, judge, retryDelaysMs = RETRY_DELAYS_MS }: Mover, groupId: string, id: string, goal: Goal): Promise<Outcome> {
	// Only what the user approved is in the request, so the scope check refuses anything else.
	const request = `The user chose a layout. Component ${id}, in process group ${groupId}: ${showGoal(goal)}. Change nothing else.`;
	const before = context.changes.lines().length;

	for (let calls = 1; ; calls++) {
		let problem: string | null = null;
		let canRetry = false;

		try {
			await dispatchChange(tool, { group: groupId, components: [{ component: id, ...goal }] }, context, { request, mode: 'named' }, judge);
		} catch (error) {
			const isExplained = error instanceof ChangeError || error instanceof NiFiError || error instanceof DecisionError;

			// What moved before has to reach the undo record, so even a bug only stops the run.
			if (!isExplained && !context.signal.aborted) console.error('Moving one component for a layout failed:', errorDetail(error, context.mask));

			const failed = isExplained ? error.message : 'It failed unexpectedly. The log of NiFi MCP has the details.';

			problem = context.signal.aborted ? 'cancelled' : failed;
			canRetry = !context.signal.aborted && isTransient(error);
		}

		const delay = retryDelaysMs[calls - 1];

		// The tool also logs a failure after which NiFi may show the new place.
		if (!canRetry || delay === undefined) return { calls, mayHaveMoved: context.changes.lines().length > before, problem };

		await sleep(delay, undefined, { signal: context.signal }).catch(() => {});
	}
}

const isMovable = ({ kind, canWrite }: Level['nodes'][number]): boolean => canWrite && kind !== 'REMOTE_GROUP';
const isSamePlace = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y;
const isSameBends = (a: readonly Point[], b: readonly Point[]): boolean => a.length === b.length && a.every((bend, i) => isSamePlace(bend, b[i]!));

/**
 * `level` was just read from NiFi and matches the preview, so the old places in it are the ones to go back to.
 * What is in its place already takes no call. After a stop, the undo entries hold everything that may have moved.
 */
export async function applyLayout(mover: Mover, level: Level, layout: Layout): Promise<ApplyResult> {
	const undoNodes: UndoEntry[] = [];
	const undoConnections: UndoBendEntry[] = [];
	const undoNotes: NoteUndoEntry[] = [];
	const count = { nodes: 0, connections: 0, notes: 0, calls: 0 };
	const steps: readonly { readonly id: string; readonly name: string; readonly goal: Goal; readonly kind: 'nodes' | 'connections' | 'notes'; readonly keep: () => void }[] = [
		...level.nodes.flatMap(node => {
			const goal = layout.nodes.get(node.key);

			return goal && isMovable(node) && !isSamePlace(goal, node)
				? [{ id: node.id, name: node.name || node.id, goal: { x: goal.x, y: goal.y }, kind: 'nodes' as const, keep: () => { undoNodes.push({ nodeId: node.id, x: node.x, y: node.y }); } }]
				: [];
		}),
		...level.edges.flatMap(edge => {
			const bends = layout.edges.get(edge.key);

			return bends && edge.canWrite && !isSameBends(bends, edge.bends)
				? [{ id: edge.id, name: `connection ${edge.id}`, goal: { bends }, kind: 'connections' as const, keep: () => { undoConnections.push({ connectionId: edge.id, bends: edge.bends, labelIndex: edge.labelIndex }); } }]
				: [];
		}),
		...level.notes.flatMap(note => {
			const goal = layout.notes.get(note.key);

			return goal && note.canWrite && !isSamePlace(goal, note)
				? [{ id: note.id, name: note.text.slice(0, 40) || note.id, goal: { x: goal.x, y: goal.y }, kind: 'notes' as const, keep: () => { undoNotes.push({ noteId: note.id, x: note.x, y: note.y }); } }]
				: [];
		}),
	];
	let stop: ApplyStop | undefined;

	for (const { id, name, goal, kind, keep } of steps) {
		if (mover.context.signal.aborted) {
			stop = { stoppedAt: name, reason: 'cancelled' };
			break;
		}

		const { calls, mayHaveMoved, problem } = await moveOne(mover, level.groupId, id, goal);

		count.calls += calls;

		if (mayHaveMoved) keep();

		if (problem !== null) {
			stop = { stoppedAt: name, reason: problem };
			break;
		}

		if (mayHaveMoved) count[kind]++;
	}

	return { movedNodes: count.nodes, movedConnections: count.connections, movedNotes: count.notes, toolCalls: count.calls, undoNodes, undoConnections, undoNotes, ...stop && { stop } };
}

export interface UndoResult { readonly restored: number; readonly toolCalls: number; readonly skipped: readonly string[] }

/** Puts everything back that can be. What fails does not hold back the rest. */
export async function undoLayout(mover: Mover, undo: { readonly nodes: readonly UndoEntry[]; readonly connections: readonly UndoBendEntry[]; readonly notes: readonly NoteUndoEntry[] }, level: Level): Promise<UndoResult> {
	const nodes = new Map(level.nodes.filter(isMovable).map(node => [node.id, node.name || node.id]));
	const edges = new Map(level.edges.filter(edge => edge.canWrite).map(edge => [edge.id, `connection ${edge.id}`]));
	const notes = new Map(level.notes.filter(note => note.canWrite).map(note => [note.id, note.text.slice(0, 40) || note.id]));
	const steps: readonly { readonly id: string; readonly name: string | undefined; readonly goal: Goal }[] = [
		...undo.nodes.map(({ nodeId: id, x, y }) => ({ id, name: nodes.get(id), goal: { x, y } })),
		...undo.connections.map(({ connectionId: id, bends }) => ({ id, name: edges.get(id), goal: { bends } })),
		...undo.notes.map(({ noteId: id, x, y }) => ({ id, name: notes.get(id), goal: { x, y } })),
	];
	const skipped: string[] = [];
	let restored = 0, toolCalls = 0;

	for (const { id, name, goal } of steps) {
		if (name === undefined || mover.context.signal.aborted) {
			skipped.push(name ?? id);
			continue;
		}

		const { calls, mayHaveMoved, problem } = await moveOne(mover, level.groupId, id, goal);

		toolCalls += calls;

		if (problem !== null) skipped.push(`${name}: ${problem}`);
		else if (mayHaveMoved) restored++;
	}

	return { restored, toolCalls, skipped };
}
