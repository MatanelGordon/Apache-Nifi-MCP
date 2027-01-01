import { describeError, getGroupFlow, type NiFiClient } from 'nifi-analyzer';
import { importVersionedFlow, renameProcessGroup } from '../nifi/mutations.js';
import { listBuckets, listFlows, listFlowVersions, listRegistryClients, type FlowVersion } from '../nifi/registry.js';
import { digest, parentBasis } from './basis.js';
import { freePosition } from './layout.js';
import { shownName, ChangeError, describe, quoteName, type Found } from './resolve.js';
import type { Effect } from './state-dependency.js';
import type { StepOf } from './steps.js';

type Created = ReadonlyMap<string, Found>;

export interface ImportTarget {
	readonly text: string;
	readonly within: readonly string[];
	readonly label: string | null;
	get(created: Created): Found;
}

export interface ImportPlan {
	readonly summary: string;
	readonly warnings: readonly string[];
	readonly label: string | null;
	readonly createdName: string;
	readonly step: StepOf<'import_flow'>;
	readonly basis: string;
	readonly within: readonly string[];
	readonly effect: Partial<Effect>;
	readonly parentLabel: string | null;
	readonly importsIntoLabel: string | null;
	run(created: Created, requireComplete?: boolean): Promise<{ readonly text: string; readonly created?: Found }>;
}

export async function planImport(client: NiFiClient, step: StepOf<'import_flow'>, parent: ImportTarget): Promise<ImportPlan> {
	const source = await findFlow(client, step);
	const versions = await listFlowVersions(client, source.registryId, source.bucketId, source.flowId);
	const version = step.version === undefined ? versions[0]?.version : versions.find(item => String(item.version) === String(step.version))?.version;

	if (version === undefined) {
		const available = versions.map(item => showVersion(item.version)).join(', ') || 'none';

		throw new ChangeError(`Flow ${quoteName(source.flowName)} has no version ${step.version === undefined ? '' : showVersion(step.version)}. Available: ${available}.`);
	}

	return {
		summary: `Import ${quoteName(source.flowName)} version ${showVersion(version)} from bucket ${quoteName(source.bucketName)} of registry ${quoteName(source.registryName)} into ${parent.text}${step.name ? ` as ${quoteName(step.name)}` : ''}`,
		warnings: [], label: step.as ?? null, createdName: step.name ?? source.flowName,
		step: {
			...step, flow: source.flowId, bucket: source.bucketId, registry: source.registryId, version,
			parent: parent.label ? step.parent : parent.get(new Map()).id,
		},
		basis: digest(parent.label ? { label: parent.label } : await parentBasis(client, parent.get(new Map()))),
		within: parent.within, effect: { addsTo: parent.within }, parentLabel: parent.label, importsIntoLabel: parent.label,
		async run(created, requireComplete) {
			const flow = await getGroupFlow(client, parent.get(created).id);
			const reference = { registryId: source.registryId, bucketId: source.bucketId, flowId: source.flowId, version };
			const { id } = await importVersionedFlow(client, flow.id, reference, freePosition(flow, 'group'));
			// The flow is there by now, so failing here would invite importing it a second time.
			const wantedName = step.name;
			const renaming = wantedName ? await renameProcessGroup(client, id, wantedName)
				.then(() => '', (error: unknown) => ` It could not be renamed to ${quoteName(wantedName)}: ${describeError(error)}`) : '';

			if (requireComplete && renaming) throw new ChangeError(`Imported ${quoteName(source.flowName)}, id ${id}.${renaming}`);

			let imported: Awaited<ReturnType<typeof getGroupFlow>>;

			try {
				imported = await getGroupFlow(client, id);
			} catch (error) {
				if (requireComplete) throw new ChangeError(`Imported group ${id}, but it could not be read back: ${describeError(error)}`);

				const name = renaming ? source.flowName : wantedName ?? source.flowName;
				const found = { kind: 'PROCESS_GROUP', id, name, groupId: flow.id, groupPath: pathOf(flow) } as const;

				return {
					text: `Created ${describe(found)}, id ${id}. NiFi accepted the import${wantedName && !renaming ? ' and rename' : ''}, but the new state could not be read (${describeError(error)}).${renaming}`,
					created: found,
				};
			}

			const ports = imported.ports.map(port => `${port.kind === 'INPUT_PORT' ? 'input' : 'output'} port ${quoteName(port.name)}`);
			const found = { kind: 'PROCESS_GROUP', id, name: imported.name, groupId: flow.id, groupPath: pathOf(flow) } as const;
			const result = { text: `Created ${describe(found)}, id ${id}`, created: found };

			return { ...result, text: `${result.text}. It has ${imported.processors.length} ${imported.processors.length === 1 ? 'processor' : 'processors'} at its top level${ports.length > 0 ? ` and ${ports.join(', ')}` : ''}. Nothing in it is running yet.${ports.length > 0 ? ' Ports stay invalid until something outside is connected to them.' : ''}${renaming}` };
		},
	};
}

const showVersion = (version: FlowVersion): string => typeof version === 'string' ? quoteName(version) : String(version);

interface FlowSource {
	readonly registryId: string; readonly registryName: string; readonly bucketId: string; readonly bucketName: string;
	readonly flowId: string; readonly flowName: string; readonly version?: FlowVersion;
}

async function findFlow(client: NiFiClient, step: StepOf<'import_flow'>): Promise<FlowSource> {
	const matches = (wanted: string | undefined) => (item: { readonly id: string; readonly name: string }): boolean =>
		wanted === undefined || item.id === wanted || item.name.toLowerCase() === wanted.toLowerCase();
	const registries = (await listRegistryClients(client)).filter(matches(step.registry));

	if (registries.length === 0) throw new ChangeError(step.registry ? `There is no registry client called ${quoteName(step.registry)}.` : 'No NiFi Registry is connected to this NiFi.');

	const buckets = (await Promise.all(registries.map(async registry =>
		(await listBuckets(client, registry.id)).map(bucket => ({ ...bucket, registryId: registry.id, registryName: registry.name }))
	))).flat();
	const chosen = buckets.filter(matches(step.bucket));

	if (chosen.length === 0) {
		throw new ChangeError(step.bucket
			? `There is no bucket called ${quoteName(step.bucket)}. Buckets: ${buckets.map(bucket => quoteName(bucket.name)).join(', ') || 'none'}.`
			: 'The registry has no buckets this NiFi user can see.');
	}

	const flows = (await Promise.all(chosen.map(async bucket =>
		(await listFlows(client, bucket.registryId, bucket.id)).map(flow => ({
			registryId: bucket.registryId, registryName: bucket.registryName, bucketId: bucket.id, bucketName: bucket.name,
			flowId: flow.id, flowName: flow.name,
		}))
	))).flat();
	const found = flows.filter(flow => matches(step.flow)({ id: flow.flowId, name: flow.flowName }));
	const [first, ...others] = found;

	if (!first) throw new ChangeError(`There is no flow called ${quoteName(step.flow)}. Flows: ${flows.map(flow => quoteName(flow.flowName)).join(', ') || 'none'}.`);

	if (others.length > 0) throw new ChangeError(severalFlows(step.flow, found));

	return first;
}

/** The same bucket appears twice when two registry clients lead to one registry. */
function severalFlows(name: string, found: readonly FlowSource[]): string {
	const areRegistriesDifferent = new Set(found.map(flow => flow.registryId)).size > 1;
	const areBucketsDifferent = new Set(found.map(flow => flow.bucketId)).size > 1;
	const options = [areRegistriesDifferent && 'registry', areBucketsDifferent && 'bucket'].filter(option => option !== false);
	const choices = found.map(flow => [
		...(areRegistriesDifferent ? [quoteName(flow.registryName)] : []), ...(areBucketsDifferent ? [quoteName(flow.bucketName)] : []),
	].join(' and '));

	return `Several ${areBucketsDifferent ? 'buckets' : 'registries'} have a flow called ${quoteName(name)}. Unless the user said which, ask. Then set ${options.join(' and ')} to one of: ${choices.join(', ')}.`;
}

function pathOf(flow: { readonly path: readonly { readonly name: string }[] }): string {
	return flow.path.map(group => shownName(group.name)).join(' / ');
}
