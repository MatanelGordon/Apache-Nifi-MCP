/**
 * The endpoints for the settings of a processor that the analyzer's fake NiFi does not know: an
 * edit of a processor, and what NiFi says about its type. They follow NiFi's rules that matter
 * here: an edit needs the latest revision and a processor that is stopped and has no active
 * threads, a processor whose threads have not ended cannot be started, a property without a value
 * shows its default, a required property keeps its value, and secret values come back as a mask. NiFi 2 describes one type at `/flow/processor-definition`; NiFi 1 only in the
 * manifest of everything it can run.
 */
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { processorEntity } from '../../nifi-analyzer/test/support/fake-entities.js';
import type { FakeProcessor, RunState } from '../../nifi-analyzer/test/support/fake-flow.js';
import { at, HttpReply, json, startFakeNiFiPlus, textAt, type ExtraRoute, type FakeNiFi, type FakeNiFiPlusOptions, type FakeRequest, type RouteSet } from './fake-nifi-plus.js';

export const MASK = '********';
export const SECRET = 'hunter2-not-for-anybody';

/** A processor with every kind of setting: allowed values, a secret, a required property, a property of its own, retries. */
export const ENRICH: Partial<FakeProcessor> & { readonly name: string } = {
	name: 'Enrich',
	type: 'org.apache.nifi.processors.standard.InvokeHTTP',
	relationships: [{ name: 'success' }, { name: 'failure', autoTerminate: true, retry: true } as { name: string; autoTerminate: boolean }],
	config: {
		properties: { 'http-method': 'GET', 'Remote URL': 'http://enrich.example', 'Batch Size': '10', password: SECRET, 'x-trace': 'on' },
		descriptors: {
			'http-method': {
				name: 'http-method', displayName: 'HTTP Method', defaultValue: 'GET', required: true,
				allowableValues: [{ allowableValue: { value: 'GET', displayName: 'GET' }, canRead: true }, { allowableValue: { value: 'POST', displayName: 'POST' }, canRead: true }],
			},
			'Remote URL': { name: 'Remote URL', displayName: 'Remote URL', required: true },
			'Batch Size': { name: 'Batch Size', displayName: 'Batch Size', defaultValue: '1', required: false },
			password: { name: 'password', displayName: 'Password', sensitive: true },
			'x-trace': { name: 'x-trace', displayName: 'x-trace', dynamic: true },
		},
		schedulingPeriod: '5 sec', retryCount: 3, retriedRelationships: ['failure'], backoffMechanism: 'PENALIZE_FLOWFILE', maxBackoffPeriod: '10 mins',
	},
};

export interface FakeProcessorType {
	readonly dynamicProperties: boolean;
	readonly parallel: boolean;
	readonly batching: boolean;
	readonly eventDriven: boolean;
	readonly primaryNodeOnly: boolean;
}

/** Types of the sample flow, as NiFi describes them. Other types are not described at all. */
export const SAMPLE_TYPES: Readonly<Record<string, FakeProcessorType>> = {
	'org.apache.nifi.processors.attributes.UpdateAttribute': { dynamicProperties: true, parallel: true, batching: true, eventDriven: true, primaryNodeOnly: false },
	'org.apache.nifi.processors.standard.InvokeHTTP': { dynamicProperties: true, parallel: true, batching: true, eventDriven: false, primaryNodeOnly: false },
	'org.apache.nifi.processors.standard.GenerateFlowFile': { dynamicProperties: true, parallel: true, batching: true, eventDriven: false, primaryNodeOnly: false },
	'org.apache.nifi.processors.standard.LogAttribute': { dynamicProperties: false, parallel: true, batching: true, eventDriven: true, primaryNodeOnly: false },
	'org.apache.nifi.processors.standard.PutFile': { dynamicProperties: false, parallel: true, batching: false, eventDriven: false, primaryNodeOnly: false },
	'org.apache.nifi.processors.standard.ListFile': { dynamicProperties: false, parallel: false, batching: false, eventDriven: false, primaryNodeOnly: false },
};
const UNDESCRIBED: FakeProcessorType = { dynamicProperties: false, parallel: true, batching: true, eventDriven: false, primaryNodeOnly: false };

export interface ProcessorConfigOptions {
	readonly major?: 1 | 2;
	/** Added to the sample types, or replacing them. */
	readonly types?: Readonly<Record<string, FakeProcessorType>>;
	/** How long NiFi checks the settings after an edit, during which the processor reads as validating. */
	readonly validatingMs?: number;
	/** What NiFi makes of an edit, such as a value it changes or problems it finds. */
	readonly afterUpdate?: (processor: FakeProcessor) => Partial<FakeProcessor>;
}

type Config = Readonly<Record<string, unknown>>;
interface Descriptor { readonly name?: string; readonly displayName?: string; readonly sensitive?: boolean; readonly required?: boolean; readonly defaultValue?: string; readonly dynamic?: boolean }

const BUNDLE = { group: 'org.apache.nifi', artifact: 'nifi-standard-nar' } as const;
const CONFIG_FIELDS = ['schedulingStrategy', 'schedulingPeriod', 'concurrentlySchedulableTaskCount', 'executionNode', 'runDurationMillis', 'penaltyDuration', 'yieldDuration', 'bulletinLevel', 'comments'] as const;

/** A fake NiFi of the given version whose processors can be edited. */
export function startFakeProcessorNiFi(resources: Resources, options: FakeNiFiPlusOptions & ProcessorConfigOptions = {}): Promise<FakeNiFi> {
	const { major = 1, types, validatingMs, afterUpdate, ...nifiOptions } = options;

	return startFakeNiFiPlus(resources, {
		version: major === 2 ? '2.2.0' : '1.28.0',
		...nifiOptions,
		routes: [...nifiOptions.routes ?? [], processorConfigRoutes({ major, ...types && { types }, ...validatingMs !== undefined && { validatingMs }, ...afterUpdate && { afterUpdate } })],
	});
}

export function processorConfigRoutes(options: ProcessorConfigOptions = {}): RouteSet {
	const { major = 1, validatingMs = 0, afterUpdate = () => ({}) } = options;
	const types = { ...SAMPLE_TYPES, ...options.types };
	const version = major === 2 ? '2.2.0' : '1.28.0';
	const typeOf = (processor: FakeProcessor): FakeProcessorType => types[processor.type] ?? UNDESCRIBED;

	return (nifi: FakeNiFi): readonly ExtraRoute[] => {
		const { flow } = nifi;
		const find = (id: string): FakeProcessor => flow.find(flow.processors, id, 'processor');

		function entityOf(processor: FakeProcessor): object {
			const base = processorEntity(processor) as Readonly<Record<string, unknown>> & { readonly component?: Readonly<Record<string, unknown>> & { readonly config: Config } };

			if (!base.component) return base;

			const type = typeOf(processor);
			const descriptors = descriptorsOf(processor.config);
			const properties = Object.fromEntries(Object.entries(propertiesOf(processor.config))
				.map(([name, value]) => [name, value === null ? descriptors[name]?.defaultValue ?? null : (descriptors[name]?.sensitive ? MASK : value)]));

			return {
				...base,
				component: {
					...base.component,
					bundle: { ...BUNDLE, version },
					supportsParallelProcessing: type.parallel,
					supportsBatching: type.batching,
					executionNodeRestricted: type.primaryNodeOnly,
					supportsSensitiveDynamicProperties: true,
					...major === 1 && { supportsEventDriven: type.eventDriven },
					config: {
						bulletinLevel: 'WARN',
						...base.component.config,
						properties,
						autoTerminatedRelationships: processor.relationships.filter(r => r.autoTerminate).map(r => r.name),
					},
				},
			};
		}

		function update(request: FakeRequest, id: string): HttpReply {
			const processor = find(id);

			checkRevision(request, processor);

			if (processor.state === 'RUNNING' || processor.readsUntilIdle > 0) throw new HttpReply(409, `${id} is not stopped. Current state is ${processor.state === 'RUNNING' ? 'RUNNING' : 'STOPPING'}.`);

			const wanted = (at(request.body, 'component', 'config') ?? {}) as Config;
			const relationships = wanted.autoTerminatedRelationships as readonly string[] | undefined;

			if (relationships?.some(name => !processor.relationships.some(r => r.name === name))) throw new HttpReply(400, 'Unknown relationship.');

			const edited: FakeProcessor = {
				...processor,
				config: editConfig(processor.config, wanted, typeOf(processor)),
				relationships: relationships ? processor.relationships.map(r => ({ ...r, autoTerminate: relationships.includes(r.name) })) : processor.relationships,
			};
			const checked = { ...edited, validationErrors: problemsOf(edited, typeOf(edited)), validatingUntil: Date.now() + validatingMs };

			return json(entityOf(flow.updateProcessor(id, { ...checked, ...afterUpdate(checked) })));
		}

		function runStatus(request: FakeRequest, id: string): HttpReply {
			const processor = find(id);

			checkRevision(request, processor);
			const state = textAt(request.body, 'state') as RunState;

			if (state === 'RUNNING' && processor.state !== 'RUNNING' && processor.readsUntilIdle > 0) {
				throw new HttpReply(409, `${id} cannot be started because it is not stopped. Current state is STOPPING`);
			}

			flow.setRunState(processor, state);

			return json(entityOf(find(id)));
		}

		function read(id: string): HttpReply {
			const processor = find(id);
			// As in the analyzer's fake: a processor that was stopped shows a busy thread for a few more reads.
			const isFinishing = processor.state !== 'RUNNING' && processor.readsUntilIdle > 0;

			if (isFinishing) flow.processors.set(id, { ...processor, readsUntilIdle: processor.readsUntilIdle - 1 });

			return json(entityOf(isFinishing ? { ...processor, snapshot: { ...processor.snapshot, activeThreadCount: 1 } } : processor));
		}

		const described = Object.entries(types).map(([type, info]) => ({ type, ...definitionOf(info) }));

		return [
			{ method: 'GET', path: /^\/processors\/([^/]+)$/, reply: (_, id = '') => read(id) },
			{ method: 'PUT', path: /^\/processors\/([^/]+)$/, reply: (request, id = '') => update(request, id) },
			{ method: 'PUT', path: /^\/processors\/([^/]+)\/run-status$/, reply: (request, id = '') => runStatus(request, id) },
			{
				method: 'GET',
				path: /^\/flow\/processor-definition\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/,
				reply(_, group = '', artifact = '', bundleVersion = '', type = '') {
					const found = described.find(candidate => candidate.type === type);

					if (major === 1) throw new HttpReply(404, 'The specified resource could not be found.');

					if (!found || bundleVersion !== version) throw new HttpReply(404, `Unable to find definition for [${group}:${artifact}:${bundleVersion}:${type}]`);

					return json({ group, artifact, version, ...found });
				},
			},
			{
				method: 'GET',
				path: /^\/flow\/runtime-manifest$/,
				reply: () => json({ runtimeManifest: { identifier: 'nifi', bundles: [{ ...BUNDLE, version, componentManifest: { processors: described, controllerServices: [] } }] } }),
			},
		];
	};

	function definitionOf(info: FakeProcessorType): object {
		return {
			supportsDynamicProperties: info.dynamicProperties,
			triggerSerially: !info.parallel,
			primaryNodeOnly: info.primaryNodeOnly,
			supportsBatching: info.batching,
			supportedSchedulingStrategies: ['TIMER_DRIVEN', 'CRON_DRIVEN', ...major === 1 && info.eventDriven ? ['EVENT_DRIVEN'] : []],
		};
	}
}

const propertiesOf = (config: Config): Readonly<Record<string, string | null>> => (config.properties ?? {}) as Readonly<Record<string, string | null>>;
const descriptorsOf = (config: Config): Readonly<Record<string, Descriptor>> => (config.descriptors ?? {}) as Readonly<Record<string, Descriptor>>;

/** As NiFi does: a mask keeps the secret, null removes a value but not a required one, and an unknown name becomes a property of its own. */
function editConfig(config: Config, wanted: Config, type: FakeProcessorType): Config {
	const fields = Object.fromEntries(CONFIG_FIELDS.flatMap(field => wanted[field] === undefined ? [] : [[field, wanted[field]]]));
	const serial = !type.parallel && fields.concurrentlySchedulableTaskCount !== undefined ? { concurrentlySchedulableTaskCount: 1 } : {};
	const changes = Object.entries((wanted.properties ?? {}) as Readonly<Record<string, string | null>>);
	const { properties, descriptors } = changes.reduce(({ properties: values, descriptors: known }, [name, value]) => {
		const descriptor = known[name];

		if ((value === MASK && descriptor?.sensitive) || (value === null && descriptor?.required)) return { properties: values, descriptors: known };

		if (value === null && (!descriptor || descriptor.dynamic)) {
			const { [name]: _value, ...otherValues } = values;
			const { [name]: _descriptor, ...otherDescriptors } = known;

			return { properties: otherValues, descriptors: otherDescriptors };
		}

		return {
			properties: { ...values, [name]: value },
			descriptors: descriptor ? known : { ...known, [name]: { name, displayName: name, dynamic: true, required: false, sensitive: false } },
		};
	}, { properties: propertiesOf(config), descriptors: descriptorsOf(config) });

	return { ...config, ...fields, ...serial, properties, descriptors };
}

/**
 * Checked again after every edit: required properties without a value, and properties of its own
 * on a type that takes none. Problems that are not about properties stay.
 */
function problemsOf(processor: FakeProcessor, type: FakeProcessorType): readonly string[] {
	const properties = propertiesOf(processor.config);
	const descriptors = Object.entries(descriptorsOf(processor.config));
	const labels = descriptors.flatMap(([name, descriptor]) => [name, descriptor.displayName ?? name]);
	const others = processor.validationErrors.filter(problem => !labels.some(label => problem.startsWith(`'${label}'`)));

	return [...others, ...descriptors.flatMap(([name, descriptor]) => {
		const label = descriptor.displayName ?? name;

		if (descriptor.required && (properties[name] === null || properties[name] === undefined) && descriptor.defaultValue === undefined) return [`'${label}' is invalid because ${label} is required`];

		if (descriptor.dynamic && !type.dynamicProperties) return [`'${name}' validated against '${properties[name] ?? ''}' is invalid because '${name}' is not a supported property or has no Validator associated with it`];

		return [];
	})];
}

function checkRevision(request: FakeRequest, item: { readonly id: string; readonly revision: number }): void {
	const given = at(request.body, 'revision', 'version');

	if (given === item.revision) return;

	throw new HttpReply(409, `[${String(given)}, ${textAt(request.body, 'revision', 'clientId')}, ${item.id}] is not the most up-to-date revision. This component appears to have been modified`);
}
