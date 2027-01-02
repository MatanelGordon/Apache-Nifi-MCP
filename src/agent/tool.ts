import { NiFiError, SqlError, TooManyAnalyses, type JobManager, type NiFiClient, type Point } from 'nifi-analyzer';
import type { z } from 'zod';
import { ChangeError } from '../changes/resolve.js';
import { withHeartbeat } from './heartbeat.js';
import type { ChangeLog } from './change-log.js';

/** What a tool works with during one call of the `nifi` tool. It never holds the password. */
export interface ToolContext {
	/** During preview and replay, also check what NiFi might restart before the next step. */
	readonly forPlan?: boolean;
	/** Signed in to the NiFi of this call. */
	readonly client: NiFiClient;
	/** Same NiFi and same user. Analyses belong to this. */
	readonly owner: string;
	readonly jobs: JobManager;
	/** Even an explicit login can read analyses started with a saved password. */
	readonly profilesConfigured?: boolean;
	/** The long guide to the tables of an analysis. */
	readonly schemaDoc: () => Promise<string>;
	/** Every change tool records here what it did. */
	readonly changes: ChangeLog;
	/** Aborted when the call is cancelled or takes too long. */
	readonly signal: AbortSignal;
	/** Set by the server itself, never by a model: where each of these components has to be (or its bends) right before `move_components` changes it. What already is where it has to go is then written again, which outdates every request sent before. */
	readonly expectedPlaces?: ReadonlyMap<string, Point | readonly Point[]>;
	/** In case NiFi repeats a secret in a reply or an error. */
	readonly mask?: (message: string) => string;
	/** Tells the caller that a long tool is still at work, such as an analysis that runs for minutes. */
	readonly progress: (message: string) => void;
}

/** Something a change would change, such as a processor, a group or a parameter. */
export interface ChangeTarget {
	/** How the model is told about it, such as processor “Send to bank” in “Sales”. */
	readonly label: string;
	/** Any of these in the request is enough: its name or id, or the name of a group it is in. */
	readonly names: readonly string[];
}

/** Prepared against the live flow. Only run may write, and the server never saves it between calls. */
export interface PreparedChange {
	readonly summary: string;
	/** What the summary relies on, including the resolved ids. */
	readonly basis: string;
	/** Look up scope by the ids this write will use. A second search by name can find another component. */
	readonly references: Readonly<Record<string, string>>;
	/** Changes to the same thing need separate dry runs. */
	readonly touches: readonly string[];
	/** Several additions can share a parent, but a change to the whole group needs a separate plan. */
	readonly reads?: readonly string[];
	/** A partial result can guide the model in a direct call, but must stop a confirmed sequence. */
	run(requireComplete?: boolean): Promise<string>;
}

/** A tool the model of this server can call. The AI client never sees these. */
export interface AgentTool<Shape extends z.ZodRawShape = z.ZodRawShape> {
	readonly name: string;
	/** For the model: what it does and when to use it. */
	readonly description: string;
	readonly input: Shape;
	/** Only offered when the caller allowed changes, and never on a read-only server. */
	readonly changesNiFi: boolean;
	/**
	 * With the decision layer on (see `decision.ts`), a call runs only when the model judged it to be
	 * what the request asks. For changes that do harm when they are wrong. `describe` adds what the arguments
	 * leave unsaid, in words of this server and never of NiFi.
	 */
	readonly decide?: true | { describe(args: z.output<z.ZodObject<Shape>>): string };
	/**
	 * What a call would change, found in NiFi without changing anything. A change tool needs it:
	 * the model may only change what the request names (see `scope.ts`), and one without it is refused.
	 */
	targets?(args: z.output<z.ZodObject<Shape>>, context: ToolContext): Promise<readonly ChangeTarget[]>;
	/** A dry run stops here. A plain answer means there is nothing to change. */
	prepare?(args: z.output<z.ZodObject<Shape>>, context: ToolContext): Promise<PreparedChange | string>;
	/** Returns the text the model reads. Throws an expected error (see `isExpected`) for what the model can fix. */
	run(args: z.output<z.ZodObject<Shape>>, context: ToolContext): Promise<string>;
}

/** Keeps the type of the arguments for `run`, and gives a tool that fits in any list of tools. */
export function defineTool<Shape extends z.ZodRawShape>(tool: AgentTool<Shape>): AgentTool {
	return tool;
}

/** Direct changes and confirmed changes use the same checks and the same write. */
export function defineChangeTool<Shape extends z.ZodRawShape>(tool: Omit<AgentTool<Shape>, 'run' | 'changesNiFi'> & {
	waitingFor(args: z.output<z.ZodObject<Shape>>): string;
	prepare(args: z.output<z.ZodObject<Shape>>, context: ToolContext): Promise<PreparedChange | string>;
}): AgentTool {
	const prepare = async (args: z.output<z.ZodObject<Shape>>, context: ToolContext): Promise<PreparedChange | string> => {
		const action = tool.waitingFor(args);
		const message = `Waiting for NiFi to ${action}`;
		const check = context.forPlan ? `Checking with NiFi: ${action}` : message;
		const change = await withHeartbeat(context.progress, check, tool.prepare(args, context));

		if (typeof change === 'string') return change;

		return { ...change, run: requireComplete => withHeartbeat(context.progress, message, change.run(requireComplete)) };
	};

	return defineTool<Shape>({
		...tool, changesNiFi: true, prepare,
		async run(args, context) {
			const change = await prepare(args, context);

			return typeof change === 'string' ? change : change.run();
		},
	});
}

/** Problems the model can act on, such as a name that fits nothing. Anything else is a bug. */
export function isExpected(error: unknown): error is ChangeError | NiFiError | SqlError | TooManyAnalyses {
	return error instanceof ChangeError || error instanceof NiFiError || error instanceof SqlError || error instanceof TooManyAnalyses;
}

/** Keep the stacks of a profile failure and its causes. Other error properties may hold request headers. */
export function errorDetail(error: unknown, mask: ToolContext['mask']): unknown {
	if (!mask) return error;

	const seen = new Set<Error>();
	const details: string[] = [];

	while (error instanceof Error && !seen.has(error)) {
		seen.add(error);
		details.push(error.stack ?? String(error));
		error = error.cause;
	}

	if (details.length === 0 || (error !== undefined && !(error instanceof Error))) details.push(String(error));

	return mask(details.join('\nCaused by: '));
}
