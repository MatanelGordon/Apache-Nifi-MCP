/**
 * With changes allowed, an instruction hidden in flow data (a comment, a bulletin, a FlowFile
 * attribute) could still make the model change something the request never mentioned. So before
 * a change runs, the loop checks in code that the request names everything it would change.
 */
import { untilAborted } from './abort.js';
import type { AgentTool, ChangeTarget, ToolContext } from './tool.js';

/** `named`: only what the request names can be changed (MCP_CHANGE_SCOPE). `any`: no such check. */
export const CHANGE_SCOPES = ['named', 'any'] as const;

export type ChangeScope = (typeof CHANGE_SCOPES)[number];

export interface RequestScope {
	/** The words of the caller, which name what may be changed. */
	readonly request: string;
	readonly mode: ChangeScope;
}

/** People and models write names with or without quotes. */
const QUOTES = /["'`“”‘’„‟«»‹›]/gu;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORD_CHARACTER = String.raw`[\p{L}\p{N}_]`;

/** Lower case, without quotes, with single spaces. */
const plain = (text: string): string => text.replaceAll(QUOTES, '').replaceAll(/\s+/gu, ' ').trim().toLowerCase();
const escaped = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

/** Whether `name` stands in `text` as a whole: “Log” does not stand in “login”. */
function standsIn(text: string, name: string): boolean {
	return name.length > 0 && new RegExp(`(?<!${WORD_CHARACTER})${escaped(name)}(?!${WORD_CHARACTER})`, 'u').test(text);
}

/** Whether the request names the target by one of its names, or by its id exactly. */
export function isNamed(request: string, { names }: ChangeTarget): boolean {
	const words = plain(request);

	return names.some(name => UUID.test(name.trim()) ? standsIn(request, name.trim()) : standsIn(words, plain(name)));
}

/** Why the call may not run, or null when it may. Only change tools are checked. */
export async function outOfScope(tool: AgentTool, args: Record<string, unknown>, context: ToolContext, scope: RequestScope): Promise<string | null> {
	if (!tool.changesNiFi || scope.mode === 'any') return null;

	// Fail closed: what cannot be checked does not run.
	if (!tool.targets) return `Not changed: ${tool.name} cannot say what it would change, so it cannot be checked against the request.`;

	const targets = await untilAborted(tool.targets(args, context), context.signal);

	if (targets.length === 0) return `Not changed: ${tool.name} found no targets to check against the request.`;

	const unnamed = targets.find(target => !isNamed(scope.request, target));

	if (!unnamed) return null;

	return `Not changed: the request does not name ${unnamed.label}, nor a group that contains it. Only what the request names can be changed. If this change is needed, say so in your answer.`;
}
