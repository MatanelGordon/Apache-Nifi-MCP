import { randomUUID } from 'node:crypto';
import { MALFORMED_STEP, type Draft, type PlannedCall } from '../agent/plans.js';
import { digest } from '../changes/basis.js';
import { ChangeError, singleLine } from '../changes/resolve.js';
import { DEFAULT_PLANS_PER_USER, MAX_PLANS, type McpConfig } from '../config.js';
import type { NifiInput } from './nifi-tool.js';

type Binding = Pick<NifiInput, 'nifi' | 'user' | 'request'>;
type Login = Pick<Binding, 'nifi' | 'user'>;

export interface Plans {
	save(input: Binding, calls: readonly PlannedCall[], owner?: string): string;
	check(input: Binding, id: string): string | null;
	take(input: Binding, id: string): readonly PlannedCall[];
	close(): void;
}

interface Entry {
	readonly binding: string;
	readonly owner: string;
	readonly calls: readonly PlannedCall[];
	readonly expires: number;
	readonly timer: NodeJS.Timeout;
}

/** Never keep the login or the request, which may itself mention secrets. */
const bindingOf = ({ nifi, user, request }: Binding): string => digest([nifi, user, request]);
const ownerOf = ({ nifi, user }: Login): string => digest([nifi, user]);

/** Shared by all calls to this server, including HTTP calls on different transports. */
export function createPlans(ttlMs: number, perUser = DEFAULT_PLANS_PER_USER): Plans {
	const entries = new Map<string, Entry>();

	function forget(id: string): void {
		clearTimeout(entries.get(id)?.timer);
		entries.delete(id);
	}

	// Check before sending credentials to the address, then again after sign-in in case the plan expired or was taken.
	function check(input: Binding, id: string): Entry | string {
		const entry = entries.get(id);

		if (!entry || entry.expires <= Date.now()) {
			forget(id);

			return 'Unknown, expired or already used plan_id. Make a new dry run.';
		}

		if (entry.binding !== bindingOf(input)) return 'Use the same NiFi address, username and request as in the dry run.';

		return entry;
	}

	return {
		save(input, calls, owner = ownerOf(input)) {
			// At both limits, removing this user's oldest plan already makes room for the new one.
			const own = [...entries].filter(([, entry]) => entry.owner === owner);

			if (own.length >= perUser) forget(own[0]![0]);

			const oldest = entries.keys().next().value;

			if (entries.size >= MAX_PLANS && oldest) forget(oldest);

			const id = randomUUID();
			const timer = setTimeout(() => { entries.delete(id); }, ttlMs).unref();

			entries.set(id, { binding: bindingOf(input), owner, calls, expires: Date.now() + ttlMs, timer });

			return id;
		},
		check(input, id) {
			const result = check(input, id);

			return typeof result === 'string' ? result : null;
		},
		take(input, id) {
			const entry = check(input, id);

			if (typeof entry === 'string') throw new ChangeError(entry);

			// Remove it before the first await so two confirmations cannot both run it.
			forget(id);

			return entry.calls;
		},
		close() {
			for (const id of entries.keys()) forget(id);
		},
	};
}

export function planProblem(input: NifiInput, { readOnly, requirePlan }: McpConfig['mcp'], plans: Plans): string | null {
	if (input.dry_run || input.confirm_plan_id !== undefined) {
		if (readOnly) return 'This server is read-only. It cannot plan or confirm changes.';

		if (!input.allow_changes) return 'Set allow_changes to true for both the dry run and its confirmation.';

		if (input.confirm_plan_id !== undefined) {
			if (input.dry_run) return 'Leave out dry_run when sending confirm_plan_id.';

			return plans.check(input, input.confirm_plan_id);
		}
	} else if (requirePlan && input.allow_changes && !readOnly) {
		return 'This server requires a plan. Send dry_run=true first, then confirm_plan_id after the user checks the steps.';
	}

	return null;
}

export function planAnswer(plans: Plans, input: Binding, draft: Draft, login: Login): string {
	if (draft.problem) throw new ChangeError(singleLine(draft.problem));

	if (draft.corrections.length > 0) throw new ChangeError(MALFORMED_STEP);

	if (draft.calls.length === 0) return `No changes were planned. ${draft.reason ? singleLine(draft.reason) : 'Specify the change and its target in a new dry run.'}`;

	const steps = draft.calls.map((call, index) => `${index + 1}. ${call.summary}`).join('\n');
	const { nifi, user, request } = input;
	const id = plans.save({ nifi, user, request }, draft.calls, ownerOf(login));

	return `Planned changes in NiFi:\n${steps}\n\nplan_id: ${id}\nShow these steps to the user. Only after approval, repeat the call with confirm_plan_id set to this id and dry_run omitted.`;
}
