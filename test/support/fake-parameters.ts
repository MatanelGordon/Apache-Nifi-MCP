/**
 * Parameter contexts for the fake NiFi, by the rules of NiFi 1.28 and 2.2: revisions that must match,
 * update requests that take a few looks to finish, stop what uses the parameters and start it again,
 * and that can be told to fail or never finish. Removing a request that still runs cancels it and
 * leaves stopped what it stopped, as NiFi does.
 */
import type { SampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';
import { at, HttpReply, json, textAt, type FakeNiFi, type FakeRequest, type RouteSet } from './fake-nifi-plus.js';

export interface FakeParameter {
	readonly name: string;
	readonly value: string | null;
	readonly sensitive: boolean;
	readonly description: string | null;
	readonly provided: boolean;
	/** Names of assets (NiFi 2). */
	readonly assets: readonly string[];
}

export interface FakeContext {
	readonly id: string;
	readonly name: string;
	readonly description: string | null;
	readonly revision: number;
	readonly parameters: readonly FakeParameter[];
	/** Ids of the contexts it inherits from, first one first. */
	readonly inherits: readonly string[];
	/** Ids of the process groups bound to it. */
	readonly groups: readonly string[];
	/** Name of the parameter provider its parameters come from. */
	readonly provider: string | null;
	readonly readable: boolean;
}

/** How the next update request goes. */
export interface UpdateScript {
	/** Looks at the request before it is complete, 2 when left out. 0: done at once. Infinity: never. */
	readonly looks?: number;
	readonly failure?: string;
	/** Whether the parameters were changed before the failure, as when restarting fails. */
	readonly failsAfterChange?: boolean;
	/** Happens at the first look, as another user would do it. */
	readonly meanwhile?: () => void;
}

type New<T> = Partial<T> & { readonly name: string };
type Change = FakeParameter | { readonly name: string; readonly deleted: true };

interface FakeUpdate {
	readonly id: string;
	readonly contextId: string;
	readonly changes: readonly Change[];
	readonly script: UpdateScript;
	/** Looks so far. */
	readonly looks: number;
	readonly complete: boolean;
	readonly failure: string | null;
	/** Components that use a changed parameter. */
	readonly affected: readonly string[];
	/** The ones it stopped or disabled, to start again. */
	readonly stopped: readonly string[];
}

const NAME = /^[A-Za-z0-9 ._-]+$/;
const MASK = '********';
const ALLOWED = { canRead: true, canWrite: true };
const DENIED = { canRead: false, canWrite: false };

export function createFakeParameters(options: { readonly version?: string } = {}) {
	// oxlint-disable-next-line unicorn/prefer-number-coercion -- parseInt reads the major version from a dotted version string.
	const hasAssets = Number.parseInt(options.version ?? '1.28.0', 10) >= 2;
	const contexts = new Map<string, FakeContext>();
	const updates = new Map<string, FakeUpdate>();
	let uses: readonly { readonly componentId: string; readonly parameter: string }[] = [];
	let scripts: readonly UpdateScript[] = [];
	let serial = 0;
	let nifi: FakeNiFi | null = null;

	const nextId = (): string => `cafe0000-0000-4000-8000-${(++serial).toString(16).padStart(12, '0')}`;
	const flow = (): FakeNiFi['flow'] => {
		if (!nifi) throw new Error('Start the fake NiFi with these routes first.');

		return nifi.flow;
	};
	const find = (id: string): FakeContext => {
		const context = contexts.get(id);

		if (!context) throw new HttpReply(404, `Unable to find Parameter Context with id '${id}'.`);

		return context;
	};
	const put = (context: FakeContext): FakeContext => {
		contexts.set(context.id, context);

		return context;
	};

	/** The context and every one that inherits from it, at any depth. */
	const family = (id: string): FakeContext[] => [...contexts.values()].filter(context => context.id === id || context.inherits.some(parent => family(parent).some(c => c.id === id)));

	/** Its own parameters first, then those it inherits, in order. The first one of a name wins. */
	function effective(context: FakeContext): readonly { readonly parameter: FakeParameter; readonly owner: FakeContext }[] {
		const all = [
			...context.parameters.map(parameter => ({ parameter, owner: context })),
			...context.inherits.flatMap(id => effective(find(id))),
		];

		return all.filter((item, i) => all.findIndex(other => other.parameter.name === item.parameter.name) === i);
	}

	function component(id: string) {
		const { processors, services, groups } = flow();
		const item = processors.get(id) ?? services.get(id);

		if (!item) throw new Error(`No processor or service ${id} in the fake flow.`);

		return { item, kind: processors.has(id) ? 'PROCESSOR' : 'CONTROLLER_SERVICE', groupName: groups.get(item.groupId)?.name ?? null };
	}

	function usersOf(names: readonly string[], groupIds: readonly string[]): string[] {
		const ids = uses.filter(use => names.includes(use.parameter)).map(use => use.componentId);

		return [...new Set(ids)].filter(id => groupIds.includes(component(id).item.groupId));
	}

	function affectedEntity(id: string) {
		const { item, kind, groupName } = component(id);

		return {
			id, referenceType: kind, revision: { version: item.revision }, permissions: ALLOWED,
			processGroup: { id: item.groupId, name: groupName },
			component: { id, processGroupId: item.groupId, referenceType: kind, name: item.name, state: item.state, activeThreadCount: 0, validationErrors: [] },
		};
	}

	function parameterEntity(parameter: FakeParameter, owner: FakeContext, context: FakeContext) {
		return {
			canWrite: true,
			parameter: {
				name: parameter.name, description: parameter.description, sensitive: parameter.sensitive,
				...(parameter.value !== null && { value: parameter.sensitive ? MASK : parameter.value }),
				provided: parameter.provided,
				...(hasAssets && { referencedAssets: parameter.assets.map(name => ({ id: `asset-${name}`, name })) }),
				referencingComponents: usersOf([parameter.name], context.groups).map(affectedEntity),
				parameterContext: { id: owner.id, permissions: ALLOWED, component: { id: owner.id, name: owner.name } },
				inherited: owner.id !== context.id,
			},
		};
	}

	function contextEntity(context: FakeContext, withInherited: boolean) {
		const revision = { version: context.revision };

		if (!context.readable) return { id: context.id, revision, permissions: DENIED };

		const parameters = withInherited ? effective(context) : context.parameters.map(parameter => ({ parameter, owner: context }));

		return {
			id: context.id, revision, permissions: ALLOWED,
			component: {
				id: context.id, name: context.name, description: context.description,
				parameters: parameters.map(({ parameter, owner }) => parameterEntity(parameter, owner, context)),
				boundProcessGroups: context.groups.map(id => {
					const group = flow().groups.get(id);

					return { id, permissions: ALLOWED, component: { id, name: group?.name, parentGroupId: group?.groupId } };
				}),
				inheritedParameterContexts: context.inherits.map(id => ({ id, permissions: ALLOWED, component: { id, name: find(id).name } })),
				...(context.provider && {
					parameterProviderConfiguration: {
						id: 'provider-1',
						component: { parameterProviderId: 'provider-1', parameterProviderName: context.provider, parameterGroupName: 'group', synchronized: true },
					},
				}),
			},
		};
	}

	function updateEntity(update: FakeUpdate) {
		const context = find(update.contextId);

		return {
			...(update.complete && { parameterContextRevision: { version: context.revision } }),
			request: {
				requestId: update.id, uri: `/parameter-contexts/${context.id}/update-requests/${update.id}`,
				complete: update.complete, failureReason: update.failure,
				percentCompleted: update.complete ? 100 : 20, state: update.complete ? 'Complete' : 'Stopping Affected Processors',
				referencingComponents: update.affected.map(affectedEntity),
				...(update.complete && { parameterContext: contextEntity(context, false).component }),
			},
		};
	}

	/** Stops or disables what uses the changed parameters, as NiFi does before it changes them. */
	function setActive(ids: readonly string[], active: boolean): void {
		for (const id of ids) {
			if (component(id).kind === 'PROCESSOR') flow().updateProcessor(id, { state: active ? 'RUNNING' : 'STOPPED' });
			else flow().updateService(id, { state: active ? 'ENABLED' : 'DISABLED' });
		}
	}

	function apply(context: FakeContext, changes: readonly Change[]): void {
		const busy = usersOf(changes.map(change => change.name), family(context.id).flatMap(c => c.groups))
			.map(component).find(({ item }) => item.state === 'RUNNING' || item.state === 'ENABLED');

		if (busy) throw new Error(`Cannot update parameter '${changes[0]?.name}' because it is referenced by ${busy.item.name}, which is currently running`);

		const kept = context.parameters.filter(parameter => !changes.some(change => change.name === parameter.name));
		const added = changes.flatMap(change => 'deleted' in change ? [] : [change]);

		put({ ...context, parameters: [...kept, ...added], revision: context.revision + 1 });
	}

	function finish(update: FakeUpdate): FakeUpdate {
		const { script } = update;
		let failure = script.failure ?? null;

		if (!failure || script.failsAfterChange) {
			try {
				apply(find(update.contextId), update.changes);
			} catch (error) {
				failure = `Failed to update Parameter Context due to java.lang.IllegalStateException: ${(error as Error).message}`;
			}
		}

		setActive(update.stopped, true);

		return { ...update, complete: true, failure };
	}

	/** What NiFi makes of one parameter of the request: a deletion, or the parameter as it will be. */
	function changeOf(entry: unknown, context: FakeContext): Change | null {
		const name = textAt(entry, 'parameter', 'name') ?? '';

		if (at(entry, 'parameter', 'inherited') === true) return null;

		if (!NAME.test(name)) throw new HttpReply(400, `The Parameter Name '${name}' is not a valid Parameter Name. Parameter Names may only contain letters, numbers, spaces, '.', '-' and '_'.`);

		const [value, sensitive, description] = ['value', 'sensitive', 'description'].map(key => at(entry, 'parameter', key));

		if ([value, sensitive, description].every(item => item === null || item === undefined)) return { name, deleted: true };

		const existing = context.parameters.find(parameter => parameter.name === name);
		const newValue = typeof value === 'string' ? value : (at(entry, 'parameter', 'valueRemoved') === true ? null : existing?.value ?? null);

		if (existing && existing.sensitive !== (sensitive === true) && newValue !== null) {
			const words = (is: boolean): string => is ? 'sensitive' : 'not sensitive';

			throw new HttpReply(409, `Cannot update Parameters because doing so would change Parameter '${name}' from ${words(existing.sensitive)} to ${words(sensitive === true)}`);
		}

		return {
			name, value: newValue, sensitive: sensitive === true,
			description: typeof description === 'string' ? description : existing?.description ?? null,
			provided: false, assets: [],
		};
	}

	function submit(request: FakeRequest, contextId: string): HttpReply {
		const context = find(contextId);

		if (textAt(request.body, 'component', 'id') !== context.id) throw new HttpReply(400, 'ID of Parameter Context in message body does not match Parameter Context ID supplied in URI');

		const version = at(request.body, 'revision', 'version');

		if (version !== context.revision) {
			throw new HttpReply(409, `[${String(version)}, ${textAt(request.body, 'revision', 'clientId')}, ${context.id}] is not the most up-to-date revision. This component appears to have been modified`);
		}

		const entries = at(request.body, 'component', 'parameters');

		if (!Array.isArray(entries)) throw new HttpReply(400, 'Parameter Context must be specified');

		const changes = entries.flatMap(entry => changeOf(entry, context) ?? []);

		if (context.provider && changes.length > 0) {
			throw new HttpReply(400, `Parameters for Context [${context.name}] cannot be manually updated because they are provided by Parameter Provider [${context.provider}]`);
		}

		const [script = {}, ...rest] = scripts;

		scripts = rest;
		const affected = usersOf(changes.map(change => change.name), family(context.id).flatMap(c => c.groups));
		const stopped = affected.filter(id => ['RUNNING', 'ENABLED'].includes(component(id).item.state));

		setActive(stopped, false);
		const started: FakeUpdate = { id: nextId(), contextId, changes, script, looks: 0, complete: false, failure: null, affected, stopped };
		const update = script.looks === 0 ? finish(started) : started;

		updates.set(update.id, update);

		return json(updateEntity(update));
	}

	function look(updateId: string): HttpReply {
		const update = updates.get(updateId);

		if (!update) throw new HttpReply(404, `Could not find request of type update-requests with ID ${updateId}`);

		if (update.looks === 0) update.script.meanwhile?.();

		const looked = { ...update, looks: update.looks + 1 };
		const next = !update.complete && looked.looks >= (update.script.looks ?? 2) ? finish(looked) : looked;

		updates.set(updateId, next);

		return json(updateEntity(next));
	}

	function removeUpdate(updateId: string): HttpReply {
		const update = updates.get(updateId);

		if (!update) throw new HttpReply(404, `Could not find request of type update-requests with ID ${updateId}`);

		updates.delete(updateId);

		// A cancelled request does not start again what it stopped.
		return json(updateEntity(update));
	}

	const routes: RouteSet = started => {
		nifi = started;

		return [
			{ method: 'GET', path: /^\/flow\/parameter-contexts$/, reply: () => json({ parameterContexts: [...contexts.values()].map(c => contextEntity(c, false)), currentTime: '22:15:24 UTC' }) },
			{
				method: 'GET', path: /^\/parameter-contexts\/([^/]+)$/,
				reply: (request, id = '') => {
					const context = find(id);

					if (!context.readable) throw new HttpReply(403, `Unable to view Parameter Context with ID ${id}. Contact the system administrator.`);

					return json(contextEntity(context, request.query.includeInheritedParameters === 'true'));
				},
			},
			{ method: 'POST', path: /^\/parameter-contexts\/([^/]+)\/update-requests$/, reply: (request, id = '') => submit(request, id) },
			{ method: 'GET', path: /^\/parameter-contexts\/[^/]+\/update-requests\/([^/]+)$/, reply: (_, id = '') => look(id) },
			{ method: 'DELETE', path: /^\/parameter-contexts\/[^/]+\/update-requests\/([^/]+)$/, reply: (_, id = '') => removeUpdate(id) },
		];
	};

	return {
		routes,
		addContext(context: New<Omit<FakeContext, 'parameters'>> & { readonly parameters?: readonly New<FakeParameter>[] }): FakeContext {
			const parameters = (context.parameters ?? []).map(p => ({ value: null, sensitive: false, description: null, provided: false, assets: [], ...p }));

			return put({ id: nextId(), description: null, revision: 0, inherits: [], groups: [], provider: null, readable: true, ...context, parameters });
		},
		/** The component uses these parameters of the context bound to its group. */
		use(componentId: string, ...parameters: readonly string[]): void {
			uses = [...uses, ...parameters.map(parameter => ({ componentId, parameter }))];
		},
		/** For the next update requests, in order. */
		script(...more: readonly UpdateScript[]): void {
			scripts = [...scripts, ...more];
		},
		context: (id: string): FakeContext => find(id),
		/** Changes a context behind the back of the tools, as another user would. */
		edit: (id: string, change: Partial<FakeContext>): FakeContext => put({ ...find(id), revision: find(id).revision + 1, ...change }),
		/** Update requests that were not removed. */
		get openRequests(): number { return updates.size; },
	};
}

export type FakeParameters = ReturnType<typeof createFakeParameters>;

/**
 * For the sample flow: “Prod” inherits from “Base” and is bound to Ingest and Deliver, “Base” to Billing.
 * Tag order and the service Orders database, moved into Ingest, use db.url; the service also uses
 * db.password; Slow enrich uses region, which Prod inherits.
 */
export function addSampleContexts(nifi: FakeNiFi, parameters: FakeParameters, ids: SampleFlow) {
	nifi.flow.updateService(ids.serviceId, { groupId: ids.ingestId });
	const base = parameters.addContext({ name: 'Base', groups: [ids.billingId], parameters: [{ name: 'region', value: 'eu', description: 'Where it runs' }] });
	const prod = parameters.addContext({
		name: 'Prod', description: 'Production settings', inherits: [base.id], groups: [ids.ingestId, ids.deliverId],
		parameters: [
			{ name: 'db.url', value: 'jdbc:postgresql://db/prod', description: 'Database address' },
			{ name: 'db.password', value: 'old-secret', sensitive: true },
			{ name: 'model', assets: ['model.bin'] },
		],
	});

	parameters.use(ids.tagId, 'db.url');
	parameters.use(ids.serviceId, 'db.url', 'db.password');
	parameters.use(ids.slowId, 'region');

	return { base, prod };
}
