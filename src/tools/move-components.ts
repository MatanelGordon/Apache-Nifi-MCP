import { describeError, getGroupFlow, type GroupFlow, type NiFiClient, type Point } from 'nifi-analyzer';
import { z } from 'zod';
import { withHeartbeat } from '../agent/heartbeat.js';
import { defineTool, isExpected, type ChangeTarget, type PreparedChange, type ToolContext } from '../agent/tool.js';
import { count } from '../agent/words.js';
import { digest } from '../changes/basis.js';
import { ChangeError, findComponent, quoteName, shownPath, singleLine } from '../changes/resolve.js';
import { componentReference, pointFields } from '../changes/steps.js';
import { bendConnection, moveComponent, showBends, showPoint } from '../nifi/positions.js';
import { isNoRefusal, watchWrites } from '../nifi/writes.js';
import { canvasItems, findOnCanvas, type CanvasItem } from './canvas.js';
import { pathOf } from './format.js';
import { componentTarget } from './targets.js';

const MAX_COMPONENTS = 100;
const MAX_BENDS = 50;
/** With more components than this, the request has to name their group instead of each of them. */
const MAX_NAMED_ONE_BY_ONE = 10;

const fields = {
	group: componentReference.default('root').describe('The process group they are directly in: name, id or path.'),
	components: z.array(z.object({
		component: componentReference.describe('Processor, port, process group, funnel, label or connection: name, id or path. A connection also as "A -> B".'),
		x: pointFields.x.optional(),
		y: pointFields.y.optional(),
		bends: z.array(z.object(pointFields)).max(MAX_BENDS).optional().describe('For a connection: its bend points from start to end. [] makes it straight.'),
	})).min(1).max(MAX_COMPONENTS, `at most ${MAX_COMPONENTS} components fit in one call. Move the others with another call`),
	shift: z.object({ dx: pointFields.x.default(0), dy: pointFields.y.default(0) }).optional()
		.describe('Moves everything in the list by this much instead, such as {"dx": 400, "dy": 0}. Then give no x, y or bends. A connection in the list moves its bend points.'),
};

type Args = z.output<z.ZodObject<typeof fields>>;
type Entry = Args['components'][number];

/** What to do with one entry of the list. */
type Move =
	| { readonly kind: 'place'; readonly to: Point }
	| { readonly kind: 'bend'; readonly bends: readonly Point[] }
	| { readonly kind: 'shift'; readonly dx: number; readonly dy: number };

export const moveComponents = defineTool({
	name: 'move_components',
	description: 'Moves components on the canvas of one process group, or changes the bend points of connections. Give each its new x and y (top left corner, y grows downwards), or one shift for all. A processor takes 352 x 128 pixels, a process group 384 x 176, a port 240 x 48: columns 544 apart and rows 248 apart leave room for the connections. show_group with positions tells where everything is. Running components can be moved. Connections keep their bends unless they are in the list.',
	input: fields,
	changesNiFi: true,
	decide: true,
	targets,
	prepare: (args, context) => prepareMove(args, context),
	run: (args, context) => withHeartbeat(context.progress, `Waiting for NiFi to move ${count(args.components.length, 'component')} in ${quoteName(args.group)}`, move(args, context)),
});

async function prepareMove(args: Args, context: ToolContext): Promise<PreparedChange> {
	const flow = await openGroup(context.client, args.group);
	const items = canvasItems(flow);
	const place = shownPath(pathOf(flow));
	const found = args.components.map(({ component }) => {
		try {
			return { component, item: findOnCanvas(flow, items, component) };
		} catch (error) {
			if (!isExpected(error)) throw error;

			return { component, item: null };
		}
	});
	const twice = found.find(({ item }, i) => item && found.findIndex(other => other.item?.id === item.id) !== i);

	if (twice) throw new ChangeError(`${quoteName(twice.component)} is in the list twice. Give each component once.`);

	const ids = found.flatMap(({ item }) => item ? [item.id] : []);
	const positions = found.map(({ item }) => {
		if (!item) return null;

		return item.kind === 'CONNECTION' ? item.bends : item.position;
	});
	const summary = singleLine(`Move ${count(args.components.length, 'component')} in ${place}`);

	return {
		summary,
		basis: digest([flow.id, ids, positions]),
		references: { group: flow.id },
		touches: ids,
		run: () => withHeartbeat(context.progress, `Waiting for NiFi to move ${count(args.components.length, 'component')} in ${quoteName(args.group)}`, move(args, context)),
	};
}

async function openGroup(client: NiFiClient, reference: string): Promise<GroupFlow> {
	return getGroupFlow(client, (await findComponent(client, reference, ['PROCESS_GROUP'])).id);
}

/** Every component on its own, or the group when the list is long. */
async function targets({ group, components }: Args, { client }: ToolContext): Promise<readonly ChangeTarget[]> {
	if (components.length > MAX_NAMED_ONE_BY_ONE) return [await componentTarget(client, group, ['PROCESS_GROUP'])];

	const flow = await openGroup(client, group);
	const items = canvasItems(flow);
	// Naming the flow is not naming everything in it, so the root group does not count.
	const groups = flow.path.slice(1).map(crumb => crumb.name);
	const place = groups.length > 0 ? ` in ${quoteName(groups.join(' / '))}` : '';

	return components.flatMap(({ component }): ChangeTarget[] => {
		const item = lookUp(flow, items, component);

		// It may be there by the time the change runs, so the request has to name it all the same.
		if (!item) return [{ label: `${quoteName(component)}${place}`, names: [component, ...groups] }];

		if (item.kind !== 'CONNECTION') return [{ label: `${item.text}${place}`, names: [...item.names, item.id, ...groups] }];

		// Like a new connection, it is named by both of its ends.
		return item.ends.map(end => ({ label: `both ends of the ${item.text}${place}`, names: [...end, item.id, ...groups] }));
	});
}

function lookUp(flow: GroupFlow, items: readonly CanvasItem[], reference: string): CanvasItem | null {
	try {
		return findOnCanvas(flow, items, reference);
	} catch (error) {
		if (error instanceof ChangeError) return null;

		throw error;
	}
}

interface Outcome {
	readonly state: 'moved' | 'there' | 'failed';
	readonly line: string;
	readonly wasRunning?: string;
	/** It failed, but NiFi may have moved it all the same. */
	readonly isUncertain?: boolean;
	/** Why it failed, for a caller in code that wants to know whether trying again may help. */
	readonly cause?: unknown;
}

async function move({ group, components, shift }: Args, { client, changes, signal, expectedPlaces }: ToolContext): Promise<string> {
	// What is wrong with the call itself is refused as a whole, before anything moves.
	const wanted = components.map(entry => ({ reference: entry.component, move: moveOf(entry, shift) }));
	const flow = await openGroup(client, group);
	const items = canvasItems(flow);
	const found = wanted.map(entry => {
		try {
			return { ...entry, item: findOnCanvas(flow, items, entry.reference), problem: null };
		} catch (error) {
			if (!isExpected(error)) throw error;

			return { ...entry, item: null, problem: describeError(error) };
		}
	});
	const twice = found.find(({ item }, i) => item && found.findIndex(other => other.item?.id === item.id) !== i);

	if (twice) throw new ChangeError(`${quoteName(twice.reference)} is in the list twice. Give each component once.`);

	const place = shownPath(pathOf(flow));
	const moveOne = async ({ reference, item, move: wantedMove, problem }: (typeof found)[number]): Promise<Outcome> => {
		if (signal.aborted) return { state: 'failed', line: `${item?.text ?? quoteName(reference)} was not moved: the call was stopped.` };

		if (!item) return { state: 'failed', line: `${quoteName(reference)} was not moved: ${problem}` };

		const watched = watchWrites(client, isNoRefusal);

		try {
			const { line, changed } = await carryOut(watched.client, item, wantedMove, expectedPlaces?.get(item.id));

			if (!changed) return { state: 'there', line: `${item.text} was there already: ${line}` };

			changes.record(`Moved ${item.text} in ${place}: ${line}.`);

			return { state: 'moved', line: `${item.text}: ${line}`, ...item.kind !== 'CONNECTION' && item.isRunning && { wasRunning: item.text } };
		} catch (error) {
			// One that fails does not hold back the others.
			if (!isExpected(error)) throw error;

			const why = singleLine(describeError(error));
			// The layout tools retry by it, and the error itself may only say what was read afterwards.
			const cause = error instanceof ChangeError ? error.cause : error;

			if (!watched.mayHaveChanged()) return { state: 'failed', line: `${item.text} was not moved: ${why}`, cause };

			changes.record(`Failed: Move ${item.text} in ${place}. ${why}`);

			return { state: 'failed', line: `${item.text} may or may not have been moved: ${why}`, cause, isUncertain: true };
		}
	};
	// One after the other, so that the change log has them in the order of the list. NiFi takes a few milliseconds for each.
	let outcomes: readonly Outcome[] = [];

	for (const entry of found) outcomes = [...outcomes, await moveOne(entry)];

	const text = report(outcomes, place);

	if (outcomes.every(outcome => outcome.state === 'failed')) throw new ChangeError(text, { cause: outcomes.find(outcome => outcome.cause !== undefined)?.cause });

	return text;
}

function moveOf({ component, x, y, bends }: Entry, shift: Args['shift']): Move {
	const hasGoal = x !== undefined || y !== undefined || bends !== undefined;

	if (shift) {
		if (hasGoal) throw new ChangeError(`${quoteName(component)} has a place of its own, and there is a shift for the whole list. Give one or the other.`);

		return { kind: 'shift', ...shift };
	}

	if (bends !== undefined) {
		if (x !== undefined || y !== undefined) throw new ChangeError(`${quoteName(component)} has both bends and a position. A connection takes bends, everything else x and y.`);

		return { kind: 'bend', bends };
	}

	if (x === undefined || y === undefined) throw new ChangeError(`Where should ${quoteName(component)} go? Give both x and y, or bends for a connection, or one shift for the whole list.`);

	return { kind: 'place', to: { x, y } };
}

async function carryOut(client: NiFiClient, item: CanvasItem, wanted: Move, expected?: Point | readonly Point[]): Promise<{ readonly line: string; readonly changed: boolean }> {
	const shifted = (from: Point): Point => wanted.kind === 'shift' ? { x: from.x + wanted.dx, y: from.y + wanted.dy } : from;

	if (item.kind === 'CONNECTION') {
		if (wanted.kind === 'place') throw new ChangeError('A connection has no position. Give bends instead.');

		const { from, to, changed } = await bendConnection(client, item.id, wanted.kind === 'bend' ? wanted.bends : bends => bends.map(shifted), expected && 'x' in expected ? undefined : expected);

		return { line: changed ? `bends from ${showBends(from)} to ${showBends(to)}` : `bends ${showBends(to)}`, changed };
	}

	if (wanted.kind === 'bend') throw new ChangeError('Only a connection has bends. Give x and y instead.');

	const { from, to, changed } = await moveComponent(client, item, wanted.kind === 'place' ? wanted.to : shifted, expected && 'x' in expected ? expected : undefined);

	return { line: changed ? `from ${showPoint(from)} to ${showPoint(to)}` : showPoint(to), changed };
}

function report(outcomes: readonly Outcome[], place: string): string {
	const moved = outcomes.filter(outcome => outcome.state === 'moved');
	const running = moved.flatMap(outcome => outcome.wasRunning ?? []);
	const total = count(outcomes.length, 'component');
	const sure = outcomes.some(outcome => outcome.isUncertain) ? 'Known to have moved: ' : 'Moved ';

	return [
		`${moved.length > 0 ? 'Done: ' : ''}${moved.length === outcomes.length ? `Moved ${total}` : `${sure}${moved.length} of ${total}`} in ${place}.`,
		...outcomes.map(outcome => `- ${outcome.line}`),
		running.length > 0 && `Running while they were moved, which does not disturb them: ${running.join(', ')}.`,
		moved.length > 0 && 'NiFi shows the new places. To undo this, move them back to the old ones above.',
	].filter(Boolean).join('\n');
}
