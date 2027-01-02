/**
 * One tool call made by the server itself, such as for a layout the user chose, instead of by the model.
 * It passes the same checks as a call of the model: the form of the arguments, the scope of
 * the request and, when it is on, the decision layer. A problem is thrown, because no model reads it.
 */
import { z } from 'zod';
import { ChangeError } from '../changes/resolve.js';
import { decideCall, withTargetsOnce } from './decision.js';
import type { Llm } from './llm.js';
import { prepareInScope } from './plans.js';
import { outOfScope, type RequestScope } from './scope.js';
import type { AgentTool, ToolContext } from './tool.js';

export async function dispatchChange(tool: AgentTool, args: Record<string, unknown>, context: ToolContext, scope: RequestScope, judge?: Llm): Promise<string> {
	const parsed = z.object(tool.input).safeParse(args);

	if (!parsed.success) throw new ChangeError(`The arguments of ${tool.name} are not valid: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);

	if (judge && tool.decide) {
		const checked = withTargetsOnce(tool);
		const refusal = await outOfScope(checked, parsed.data, context, scope);

		if (refusal) throw new ChangeError(refusal);

		const rejection = await decideCall(judge, checked, parsed.data, context, scope.request);

		if (rejection) throw new ChangeError(`The decision layer refused it: ${rejection.reason}.`);
	}

	const change = await prepareInScope(tool, parsed.data, context, scope);

	context.signal.throwIfAborted();

	return typeof change === 'string' ? change : change.run();
}
