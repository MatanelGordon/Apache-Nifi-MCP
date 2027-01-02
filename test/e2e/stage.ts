/**
 * What one run against a real NiFi works with: a process group of its own with the seeded flow,
 * the tools of the model signed in as the server signs in, and raw REST calls to check in NiFi
 * what a tool says it did. Everything it creates is removed at the end, also outside the group.
 */
import { createJobManager, openConnection, type NiFiClient } from 'nifi-analyzer';
import { createChangeLog } from '../../src/agent/change-log.js';
import { isExpected, type ToolContext } from '../../src/agent/tool.js';
import { eventually, openOwnGroup, type OwnGroup } from '../../nifi-analyzer/test/e2e/own-group.js';
import { REGISTRY_URL, waitUntilReady, type Target } from '../../nifi-analyzer/test/e2e/seed.js';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { runTool, toolNamed } from '../support/tool-context.js';
import { createParameterContext, deleteParameterContext, disableService, isGone, publishNextVersion, registry, type Http } from './rest.js';

export type Args = Readonly<Record<string, unknown>>;

/** What a tool answered, and what it wrote into the change log the server lists under the answer. */
export interface Called {
	readonly text: string;
	readonly changes: readonly string[];
}

/** Made by REST before the tests, as somebody would have made them in NiFi. */
export interface Extras {
	readonly contextId: string;
	readonly contextName: string;
	/** A processor right in the own group, whose property refers to the parameter `greeting`. */
	readonly greeterId: string;
	/** A controller service in the own group, disabled. */
	readonly serviceId: string;
}

export interface Stage {
	readonly target: Target;
	readonly own: OwnGroup;
	readonly http: Http;
	readonly extras: Extras;
	/** The path of something in the own group, as a model writes it: `e2e v1 … / Deliver / Slow enrich`. */
	path(...names: readonly string[]): string;
	/** Runs a tool of the model, with its arguments checked as the model's would be. */
	call(tool: string, args?: Args): Promise<Called>;
	/** Runs a tool that must refuse, with a reason the model can act on. Returns the reason. */
	refusal(tool: string, args?: Args): Promise<Called>;
}

const ANALYSIS_TTL_MS = 3_600_000;
const REMOVE_TRIES = 15;
const REMOVE_PAUSE_MS = 2000;
const GREETING = 'hello';
/** Often enough to have a status history soon, and seldom enough to queue little. */
const GREETER_PERIOD = '10 sec';

export const PARAMETER = { name: 'greeting', value: GREETING } as const;

/** Signs in as the `nifi` tool does for a call, and keeps analyses in a folder that is removed after the run. */
async function signIn(resources: Resources, target: Target): Promise<{ readonly client: NiFiClient; readonly owner: string; readonly jobs: ToolContext['jobs'] }> {
	const { client, owner } = await openConnection({ url: target.url, username: target.username ?? '', password: target.password ?? '', verifyTls: false }, {});
	const jobs = createJobManager({ dataDir: resources.tempDir(), ttlMs: ANALYSIS_TTL_MS, maxParallel: 2 });

	resources.defer(jobs.close);

	return { client, owner, jobs };
}

/**
 * Opens the own group and everything around it. Each clean-up is registered as soon as its thing
 * exists, and they run newest first: the service is disabled, the group goes, then the context it used.
 */
export async function openStage(resources: Resources, target: Target): Promise<Stage> {
	const http = await waitUntilReady(target);
	const contextName = `e2e parameters ${target.name} ${Date.now()}`;
	const contextId = await createParameterContext(http, contextName, [PARAMETER]);

	resources.defer(() => deleteParameterContext(http, contextId));
	const own = await openOwnGroup(target);

	resources.defer(() => removeOwnGroup(own));

	await bindContext(own, contextId);
	const greeterId = await addGreeter(own);
	const serviceId = await addService(own);

	resources.defer(() => disableService(http, serviceId));
	await publishNextVersion(own.seeded.bucketId, own.seeded.flowId, 'Second version');

	const { client, owner, jobs } = await signIn(resources, target);
	const contextFor = (): ToolContext => ({
		client, owner, jobs,
		schemaDoc: async () => '# The guide',
		changes: createChangeLog(),
		signal: new AbortController().signal,
		progress: () => {},
	});
	const call = async (tool: string, args: Args = {}): Promise<Called> => {
		const context = contextFor();

		return { text: await runTool(toolNamed(tool), args, context), changes: context.changes.lines() };
	};

	return {
		target, own, http: own.http,
		extras: { contextId, contextName, greeterId, serviceId },
		path: (...names) => [own.name, ...names].join(' / '),
		call,
		async refusal(tool, args = {}) {
			const context = contextFor();
			const outcome = await runTool(toolNamed(tool), args, context).then(
				text => { throw new Error(`${tool} did not refuse, it answered: ${text}`); },
				(error: unknown) => error,
			);

			if (!isExpected(outcome)) throw outcome;

			return { text: (outcome as Error).message, changes: context.changes.lines() };
		},
	};
}

/**
 * NiFi 2.2 starts the invalid processor of the seed along with its group and keeps trying, though it
 * shows it as stopped. With FlowFiles waiting in front of it, NiFi then refuses for a moment to delete
 * the group ("because Processor is running"), after it has deleted part of it. Trying again works.
 */
export async function removeOwnGroup(own: OwnGroup): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await own.remove();
		} catch (error) {
			if (attempt >= REMOVE_TRIES || !String(error).includes('because Processor is running')) throw error;

			await new Promise(resolve => { setTimeout(resolve, REMOVE_PAUSE_MS); });
		}
	}
}

async function bindContext({ http, id }: OwnGroup, contextId: string): Promise<void> {
	const { revision } = (await http.get(`/process-groups/${id}`)).data;

	await http.put(`/process-groups/${id}`, { revision, component: { id, parameterContext: { id: contextId } } });
}

/** A GenerateFlowFile whose attribute of its own takes the parameter, running. */
async function addGreeter({ http, id, seeded }: OwnGroup): Promise<string> {
	const { data: generate } = await http.get(`/processors/${seeded.generateId}`);
	const { data: greeter } = await http.post(`/process-groups/${id}/processors`, {
		revision: { version: 0 },
		component: {
			name: 'Greeter', type: generate.component.type, bundle: generate.component.bundle, position: { x: 1200, y: 0 },
			config: { schedulingPeriod: GREETER_PERIOD, properties: { [PARAMETER.name]: `#{${PARAMETER.name}}` }, autoTerminatedRelationships: ['success'] },
		},
	});

	await eventually('the greeter is valid', async () => (await http.get(`/processors/${greeter.id}`)).data.status.runStatus === 'Stopped');
	const { revision } = (await http.get(`/processors/${greeter.id}`)).data;

	await http.put(`/processors/${greeter.id}/run-status`, { revision, state: 'RUNNING' });

	return greeter.id as string;
}

async function addService({ http, id }: OwnGroup): Promise<string> {
	const { data } = await http.post(`/process-groups/${id}/controller-services`, {
		revision: { version: 0 }, component: { type: 'org.apache.nifi.json.JsonTreeReader', name: 'Order reader' },
	});

	return data.id as string;
}

/** Everything the run made, inside the own group and outside it, is gone. Call after the clean-up. */
export async function findLeftovers({ http, own, extras }: Stage): Promise<readonly string[]> {
	const { registries } = (await http.get('/flow/registries')).data as { registries: readonly { component?: { name: string }; registry?: { name: string } }[] };
	const checks: readonly (readonly [string, () => Promise<boolean>])[] = [
		[`process group ${own.name}`, () => isGone(() => http.get(`/process-groups/${own.id}`))],
		[`parameter context ${extras.contextName}`, () => isGone(() => http.get(`/parameter-contexts/${extras.contextId}`))],
		[`registry client ${own.registryName}`, async () => !registries.some(client => (client.component ?? client.registry)?.name === own.registryName)],
		[`bucket ${own.seeded.bucketId}`, () => isGone(() => registry(`${REGISTRY_URL}/nifi-registry-api/buckets/${own.seeded.bucketId}`))],
	];
	const left = await Promise.all(checks.map(async ([what, isClean]) => (await isClean() ? [] : [what])));

	return left.flat();
}
