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
import { createChangeLog } from '../agent/change-log.js';
import { DecisionError } from '../agent/decision.js';
import { dispatchChange } from '../agent/dispatch.js';
import type { Llm } from '../agent/llm.js';
import { errorDetail, type AgentTool, type ToolContext } from '../agent/tool.js';
import { ChangeError, quoteName, singleLine } from '../changes/resolve.js';
import { changedSince } from '../nifi/positions.js';
import { canBend, isMovable, nameOfNote, type Layout, type Level } from './model.js';
import type { NoteUndoEntry, UndoBendEntry, UndoEntries, UndoEntry, UndoPlan } from './undo.js';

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
	/** Name or id of the component that could not be moved, or the start of a note. As it is in the flow, so quote it before you show it. */
	readonly stoppedAt: string;
	readonly reason: string;
	/** NiFi may have moved it all the same: a try ended in an error that was no refusal. */
	readonly mayHaveMoved: boolean;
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
	/** Ids of what NiFi may still move later, see `UndoPlan`. What is in its new place is not among them: NiFi refuses older requests for it. */
	readonly unsettled: readonly string[];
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

/**
 * One component, by id, so that no name from the flow can lead to another one, and only while it still is at `from`.
 * A try that NiFi did not refuse may have moved it. So then it counts as moved when a later one finds it in place,
 * and as possibly moved when none does.
 */
async function moveOne({ tool, context, judge, retryDelaysMs = RETRY_DELAYS_MS }: Mover, groupId: string, { id, name }: { readonly id: string; readonly name: string }, from: Point | readonly Point[], goal: Goal): Promise<Outcome> {
	// Only what the user approved is in the request, so the scope check refuses anything else.
	const request = `The user chose a layout. Component ${id}, in process group ${groupId}: ${showGoal(goal)}. Change nothing else.`;
	/** Of the last try that changed something, or may have. So one move takes one line, however many tries it took. */
	let logged: readonly string[] = [];

	for (let calls = 1; ; calls++) {
		const changes = createChangeLog();
		let problem: string | null = null;
		let canRetry = false;

		try {
			await dispatchChange(tool, { group: groupId, components: [{ component: id, ...goal }] }, { ...context, changes, expectedPlaces: new Map([[id, from]]) }, { request, mode: 'named' }, judge);
		} catch (error) {
			const isExplained = error instanceof ChangeError || error instanceof NiFiError || error instanceof DecisionError;

			// What moved before has to reach the undo record, so even a bug only stops the run.
			if (!isExplained && !context.signal.aborted) console.error('Moving one component for a layout failed:', errorDetail(error, context.mask));

			const failed = isExplained ? error.message : 'It failed unexpectedly. The log of NiFi MCP has the details.';

			problem = context.signal.aborted ? 'cancelled' : failed;
			canRetry = !context.signal.aborted && isTransient(error);
		}

		// The tool also logs a failure after which NiFi may show the new place.
		const lines = changes.lines();
		const isThereAfterAll = problem === null && lines.length === 0 && logged.length > 0;

		if (isThereAfterAll) logged = [`Moved ${quoteName(name)}: it is in its new place, although NiFi did not confirm the move.`];
		else if (lines.length > 0) logged = lines;

		const delay = retryDelaysMs[calls - 1];

		if (!canRetry || delay === undefined) {
			for (const line of logged) context.changes.record(line);

			return { calls, mayHaveMoved: logged.length > 0, problem };
		}

		await sleep(delay, undefined, { signal: context.signal }).catch(() => {});
	}
}

const isSamePlace = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y;
const isSameBends = (a: readonly Point[], b: readonly Point[]): boolean => a.length === b.length && a.every((bend, i) => isSamePlace(bend, b[i]!));

type Kind = keyof UndoEntries;
/** One component that has to move: from where, to where, and its entry for the undo. */
type Step = { readonly id: string; readonly name: string } & (
	| { readonly kind: 'nodes'; readonly from: Point; readonly goal: Goal; readonly entry: UndoEntry }
	| { readonly kind: 'connections'; readonly from: readonly Point[]; readonly goal: Goal; readonly entry: UndoBendEntry }
	| { readonly kind: 'notes'; readonly from: Point; readonly goal: Goal; readonly entry: NoteUndoEntry }
);

/** What is in its place already, or may not be moved, takes no step. */
function stepsOf(level: Level, layout: Layout): readonly Step[] {
	return [
		...level.nodes.flatMap((node): readonly Step[] => {
			const goal = layout.nodes.get(node.key);

			if (!goal || !isMovable(node) || isSamePlace(goal, node)) return [];

			const [from, applied] = [{ x: node.x, y: node.y }, { x: goal.x, y: goal.y }];

			return [{ kind: 'nodes', id: node.id, name: node.name || node.id, from, goal: applied, entry: { nodeId: node.id, ...from, applied } }];
		}),
		...level.edges.flatMap((edge): readonly Step[] => {
			const bends = layout.edges.get(edge.key);

			if (!bends || !canBend(edge) || isSameBends(bends, edge.bends)) return [];

			return [{ kind: 'connections', id: edge.id, name: `connection ${edge.id}`, from: edge.bends, goal: { bends }, entry: { connectionId: edge.id, bends: edge.bends, labelIndex: edge.labelIndex, applied: bends } }];
		}),
		...level.notes.flatMap((note): readonly Step[] => {
			const goal = layout.notes.get(note.key);

			if (!goal || !note.canWrite || isSamePlace(goal, note)) return [];

			const [from, applied] = [{ x: note.x, y: note.y }, { x: goal.x, y: goal.y }];

			return [{ kind: 'notes', id: note.id, name: nameOfNote(note), from, goal: applied, entry: { noteId: note.id, ...from, applied } }];
		}),
	];
}

const entriesOf = (steps: readonly Step[]): UndoEntries => ({
	nodes: steps.flatMap(step => step.kind === 'nodes' ? [step.entry] : []),
	connections: steps.flatMap(step => step.kind === 'connections' ? [step.entry] : []),
	notes: steps.flatMap(step => step.kind === 'notes' ? [step.entry] : []),
});

/** Everything `applyLayout` is going to move, to be saved before it starts. */
export const plannedUndo = (level: Level, layout: Layout): UndoEntries => entriesOf(stepsOf(level, layout));

/**
 * `level` was just read from NiFi and matches the preview, so the old places in it are the ones to go back to.
 * What somebody else moves before its turn stops the run: otherwise an undo would bring back a place that is no longer the old one.
 * After a stop, the undo entries hold everything that may have moved.
 */
export async function applyLayout(mover: Mover, level: Level, layout: Layout): Promise<ApplyResult> {
	const count: Record<Kind, number> = { nodes: 0, connections: 0, notes: 0 };
	let touched: readonly Step[] = [];
	let toolCalls = 0;
	let unsettled: readonly string[] = [];
	let stop: ApplyStop | undefined;

	for (const step of stepsOf(level, layout)) {
		if (mover.context.signal.aborted) {
			stop = { stoppedAt: step.name, reason: 'cancelled', mayHaveMoved: false };
			break;
		}

		const { calls, mayHaveMoved, problem } = await moveOne(mover, level.groupId, step, step.from, step.goal);

		toolCalls += calls;

		if (mayHaveMoved) touched = [...touched, step];

		if (problem !== null) {
			stop = { stoppedAt: step.name, reason: problem, mayHaveMoved };
			unsettled = mayHaveMoved ? [step.id] : [];
			break;
		}

		if (mayHaveMoved) count[step.kind]++;
	}

	const undo = entriesOf(touched);

	return { movedNodes: count.nodes, movedConnections: count.connections, movedNotes: count.notes, toolCalls, undoNodes: undo.nodes, undoConnections: undo.connections, undoNotes: undo.notes, unsettled, ...stop && { stop } };
}

export interface UndoResult {
	readonly restored: number;
	/** What was in its old place already: it never moved, or somebody else took it back. */
	readonly alreadyBack: number;
	/** How many of those were written again, because NiFi could still have moved them by an earlier request. */
	readonly secured: number;
	readonly toolCalls: number;
	readonly skipped: readonly string[];
	/** What an undo could still restore, without everything that is back now. */
	readonly left: UndoEntries;
}

/**
 * Puts everything back that still is where the layout put it. What somebody has moved since stays there,
 * and what fails does not hold back the rest.
 *
 * What is in its old place but unsettled is written there again. Only when NiFi has taken that is it back for good. Otherwise it stays
 * in the undo, because the earlier request can still arrive.
 */
export async function undoLayout(mover: Mover, undo: UndoPlan, level: Level): Promise<UndoResult> {
	const nodes = new Map(level.nodes.filter(isMovable).map(node => [node.id, { name: node.name || node.id, now: { x: node.x, y: node.y } }]));
	const edges = new Map(level.edges.filter(edge => edge.canWrite).map(edge => [edge.id, { name: `connection ${edge.id}`, now: edge.bends }]));
	const notes = new Map(level.notes.filter(note => note.canWrite).map(note => [note.id, { name: nameOfNote(note), now: { x: note.x, y: note.y } }]));
	const skipped: string[] = [];
	const back = new Set<string>();
	/** Writing it again moves nothing, so it takes no line in the list of changes. */
	const unlisted: Mover = { ...mover, context: { ...mover.context, changes: createChangeLog() } };
	let restored = 0, secured = 0, toolCalls = 0;

	/** `current` is undefined for what is gone, or may no longer be moved. */
	const restore = async <T extends Point | readonly Point[]>(id: string, current: { readonly name: string; readonly now: T } | undefined, old: T, applied: T, same: (a: T, b: T) => boolean, goal: Goal): Promise<void> => {
		if (!current || mover.context.signal.aborted) {
			skipped.push(current ? quoteName(current.name) : id);

			return;
		}

		if (same(current.now, old)) {
			const isSettled = undo.unsettled !== undefined && !undo.unsettled.includes(id);
			const again = isSettled ? null : await moveOne(unlisted, level.groupId, { id, name: current.name }, old, goal);

			toolCalls += again?.calls ?? 0;

			if (again && again.problem !== null) {
				skipped.push(`${quoteName(current.name)}: it was in its old place, but NiFi may still carry out the earlier move, and the write that would prevent that did not succeed. Call option "original" again later. ${singleLine(again.problem)}`);

				return;
			}

			back.add(id);

			if (again) secured++;

			return;
		}

		// The same check runs again with the revision of the write, for what changes until then.
		const { calls, mayHaveMoved, problem } = same(current.now, applied)
			? await moveOne(mover, level.groupId, { id, name: current.name }, applied, goal)
			: { calls: 0, mayHaveMoved: false, problem: changedSince(current.now) };

		toolCalls += calls;

		if (problem !== null) {
			skipped.push(`${quoteName(current.name)}: ${singleLine(problem)}`);

			return;
		}

		back.add(id);

		if (mayHaveMoved) restored++;
	};

	for (const { nodeId: id, x, y, applied } of undo.nodes) await restore<Point>(id, nodes.get(id), { x, y }, applied, isSamePlace, { x, y });

	for (const { connectionId: id, bends, applied } of undo.connections) await restore<readonly Point[]>(id, edges.get(id), bends, applied, isSameBends, { bends });

	for (const { noteId: id, x, y, applied } of undo.notes) await restore<Point>(id, notes.get(id), { x, y }, applied, isSamePlace, { x, y });

	return {
		restored, alreadyBack: back.size - restored, secured, toolCalls, skipped,
		left: {
			nodes: undo.nodes.filter(({ nodeId }) => !back.has(nodeId)),
			connections: undo.connections.filter(({ connectionId }) => !back.has(connectionId)),
			notes: undo.notes.filter(({ noteId }) => !back.has(noteId)),
		},
	};
}
