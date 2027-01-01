/**
 * NiFi as states change at work: a request that is answered but not carried out, a thread that runs on
 * for a while after a stop, a service that never finishes enabling, a processor that turns out invalid
 * only when it is started. Tests name the components, since the ids only exist once the flow is built.
 *
 * The rules are NiFi's own (1.28 and 2.2): a request for the state a component already has changes
 * nothing; an invalid processor that is asked to start waits until it is valid and refuses a second
 * start meanwhile; nothing starts or gets disabled while a thread of it still runs; NiFi 1 refuses to
 * start what it is still checking, NiFi 2 starts it once the check is done.
 */
import type { FakeNiFiOptions } from '../../nifi-analyzer/test/support/fake-nifi.js';
import type { FakePort, FakeProcessor, RunState } from '../../nifi-analyzer/test/support/fake-flow.js';
import { bulletinEntity, processorEntity, serviceEntity } from '../../nifi-analyzer/test/support/fake-entities.js';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { at, HttpReply, json, startFakeNiFiPlus, textAt, type ExtraRoute, type FakeNiFi, type FakeRequest, type RouteSet } from './fake-nifi-plus.js';

export interface StateQuirks {
	/** How many state requests a processor answers without carrying them out. */
	readonly ignoresRequests?: Readonly<Record<string, number>>;
	/** How long a processor keeps a thread after it was stopped, in ms. */
	readonly threadAfterStopMs?: Readonly<Record<string, number>>;
	/** Processors that look valid until they are started, with the errors NiFi finds then. */
	readonly invalidOnStart?: Readonly<Record<string, readonly string[]>>;
	/** Services that stay ENABLING, with the bulletin NiFi shows for them. */
	readonly staysEnabling?: Readonly<Record<string, string>>;
}

type Runnable = FakeProcessor | FakePort;

/** A fake NiFi of `options.version` with these quirks. */
export function startStateNiFi(resources: Resources, quirks: StateQuirks = {}, options: FakeNiFiOptions = {}): Promise<FakeNiFi> {
	return startFakeNiFiPlus(resources, { ...options, routes: [stateRoutes(quirks, options.version ?? '1.28.0')] });
}

export function stateRoutes(quirks: StateQuirks, version: string): RouteSet {
	// oxlint-disable-next-line unicorn/prefer-number-coercion -- parseInt reads the major version from a dotted version string.
	const isNiFi1 = Number.parseInt(version, 10) < 2;

	return nifi => {
		const { flow } = nifi;
		let ignored: ReadonlyMap<string, number> = new Map();
		/** Invalid processors that were asked to start. NiFi starts them as soon as they are valid. */
		let starting: ReadonlySet<string> = new Set();
		let enabling: ReadonlySet<string> = new Set();

		const threadsOf = (item: Runnable): number => item.kind === 'PROCESSOR' ? item.snapshot.activeThreadCount ?? 0 : 0;
		const isChecking = (item: Runnable): boolean => item.kind === 'PROCESSOR' && item.state === 'STOPPED' && Date.now() < item.validatingUntil;

		/** NiFi checks every component of a request before it changes any. */
		function verify(item: Runnable, state: RunState): void {
			if (state === item.state || state === 'STOPPED') return;

			const threads = threadsOf(item);

			if (threads > 0) throw new HttpReply(409, `${item.id} has ${threads} threads still active`);

			if (state === 'DISABLED' && item.state === 'RUNNING') throw new HttpReply(409, `${item.id} cannot be disabled because is not stopped`);

			if (state !== 'RUNNING') return;

			if (starting.has(item.id)) throw new HttpReply(409, `${item.id} cannot be started because it is not stopped. Current state is STARTING`);

			if (item.state === 'DISABLED') throw new HttpReply(409, `${item.id} cannot be started because it is not stopped. Current state is DISABLED`);

			if (isNiFi1 && isChecking(item)) throw new HttpReply(409, `${item.id} cannot be started because its validation is still being performed`);
		}

		function apply(item: Runnable, state: RunState): void {
			// NiFi only acts on a change, but every request it takes raises the revision.
			if (state === item.state) return flow.setRunState(item, item.state);

			if (item.kind !== 'PROCESSOR') return flow.setRunState(item, state);

			const times = ignored.get(item.name) ?? 0;

			if (times < (quirks.ignoresRequests?.[item.name] ?? 0)) {
				ignored = new Map([...ignored, [item.name, times + 1]]);

				return void flow.updateProcessor(item.id, {});
			}

			const errors = quirks.invalidOnStart?.[item.name] ?? item.validationErrors;

			if (state === 'RUNNING' && errors.length > 0) {
				starting = new Set([...starting, item.id]);

				return void flow.updateProcessor(item.id, { validationErrors: errors });
			}

			starting = new Set([...starting].filter(id => id !== item.id));
			flow.setRunState(item, state);
			const lingers = quirks.threadAfterStopMs?.[item.name];

			if (state === 'STOPPED' && lingers) keepThread(item.id, lingers);
		}

		/** A thread is no edit, so the revision stays as it is. */
		function keepThread(id: string, ms: number): void {
			const setThreads = (count: number): void => {
				const processor = flow.processors.get(id);

				if (processor) flow.processors.set(id, { ...processor, snapshot: { ...processor.snapshot, activeThreadCount: count } });
			};

			setThreads(1);
			setTimeout(() => setThreads(0), ms).unref();
		}

		const changeOne = (item: Runnable, state: RunState): void => {
			verify(item, state);
			apply(item, state);
		};

		const routes: readonly ExtraRoute[] = [
			{
				method: 'PUT', path: /^\/processors\/([^/]+)\/run-status$/,
				reply(request, id = '') {
					const processor = flow.find(flow.processors, id, 'processor');

					checkRevision(request.body, processor);
					changeOne(processor, textAt(request.body, 'state') as RunState);

					return json(processorEntity(flow.find(flow.processors, id, 'processor')));
				},
			},
			{
				method: 'PUT', path: /^\/flow\/process-groups\/([^/]+)$/,
				reply(request, id = '') {
					const group = flow.find(flow.groups, id === 'root' ? flow.rootId : id, 'process group');
					const named = at(request.body, 'components') as Readonly<Record<string, unknown>> | undefined;

					if (!named) throw new HttpReply(400, 'The components have to be named.');

					const inside = new Set(flow.subtree(group.id));
					const requested = textAt(request.body, 'state');
					const state: RunState = requested === 'ENABLED' ? 'STOPPED' : requested as RunState;
					const items = Object.entries(named).map(([itemId, revision]) => {
						const item = flow.processors.get(itemId) ?? flow.find(flow.ports, itemId, 'port');

						if (!inside.has(item.groupId)) throw new HttpReply(400, `${itemId} is not in this process group.`);

						if (!item.readable) throw new HttpReply(403, `Unable to operate ${itemId}.`);

						checkRevision({ revision }, item);
						verify(item, state);

						return item;
					});

					for (const item of items) apply(item, state);

					return json({ id, state: requested });
				},
			},
			{
				method: 'GET', path: /^\/controller-services\/([^/]+)$/,
				reply(_, id = '') {
					const service = flow.find(flow.services, id, 'controller service');
					const entity = serviceEntity(flow, service);

					if (!enabling.has(id)) return json(entity);

					const bulletin = bulletinEntity(1, { sourceId: id, sourceName: service.name, groupId: service.groupId, message: quirks.staysEnabling?.[service.name] ?? '' });

					return json({ ...entity, component: { ...entity.component, state: 'ENABLING' }, bulletins: [bulletin] });
				},
			},
			{
				method: 'PUT', path: /^\/controller-services\/([^/]+)\/run-status$/,
				reply(request: FakeRequest, id = '') {
					const service = flow.find(flow.services, id, 'controller service');

					checkRevision(request.body, service);
					const wanted = textAt(request.body, 'state') === 'ENABLED' ? 'ENABLED' : 'DISABLED';
					const staysEnabling = wanted === 'ENABLED' && quirks.staysEnabling?.[service.name] !== undefined;

					enabling = staysEnabling ? new Set([...enabling, id]) : new Set([...enabling].filter(other => other !== id));

					return json(serviceEntity(flow, flow.updateService(id, staysEnabling ? {} : { state: wanted })));
				},
			},
		];

		return routes;
	};
}

function checkRevision(body: unknown, item: { readonly id: string; readonly revision: number }): void {
	const given = at(body, 'revision', 'version');

	if (given !== item.revision) throw new HttpReply(409, `[${String(given)}, ${item.id}] is not the most up-to-date revision. This component appears to have been modified`);
}
