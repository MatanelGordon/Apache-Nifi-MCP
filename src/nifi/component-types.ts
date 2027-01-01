/**
 * The types of processors and controller services this NiFi can create. Which there are, and in
 * which bundle, differs between versions and installations, so nobody should guess them.
 */
import { getInfo, NiFiError, type NiFiClient } from 'nifi-analyzer';
import { ChangeError, quoteName } from '../changes/resolve.js';
import { toProperties, type Bundle, type Property } from './processor-config.js';

/** As NiFi spells it in its paths. */
export type TypeKind = 'processor' | 'controller-service';

export interface ComponentType {
	/** The full class name. */
	readonly type: string;
	readonly bundle: Bundle;
	readonly tags: readonly string[];
	readonly description: string;
	/** The services it can stand in for, such as org.apache.nifi.serialization.RecordSetWriterFactory. Empty for processors. */
	readonly apis: readonly string[];
}

interface TypeDto {
	readonly type?: string;
	readonly bundle?: Partial<Bundle>;
	readonly tags?: readonly string[];
	readonly description?: string;
	readonly controllerServiceApis?: readonly { readonly type?: string }[];
}

const MAX_SIMILAR = 5;
const KIND_WORDS: Readonly<Record<TypeKind, string>> = { processor: 'processor', 'controller-service': 'controller service' };
const SEARCH_TOOLS: Readonly<Record<TypeKind, string>> = { processor: 'find_processor_types', 'controller-service': 'find_service_types' };

export const shortType = (type: string): string => type.split('.').at(-1) ?? type;
export const bundleName = ({ group, artifact, version }: Bundle): string => `${group}:${artifact}:${version}`;

export async function componentTypes(client: NiFiClient, kind: TypeKind): Promise<readonly ComponentType[]> {
	const { processorTypes, controllerServiceTypes } = await client.get<{ readonly processorTypes?: readonly TypeDto[]; readonly controllerServiceTypes?: readonly TypeDto[] }>(`/flow/${kind}-types`);

	return ((kind === 'processor' ? processorTypes : controllerServiceTypes) ?? [])
		.flatMap(toType)
		// NiFi does not promise any order, and a list that is cut off should always be cut at the same place.
		.sort((a, b) => a.type.localeCompare(b.type) || bundleName(a.bundle).localeCompare(bundleName(b.bundle)));
}

/** Without a class or its bundle nothing can be created from it. */
function toType({ type, bundle, tags = [], description = '', controllerServiceApis = [] }: TypeDto): ComponentType[] {
	const { group, artifact, version } = bundle ?? {};

	if (!type || !group || !artifact || !version) return [];

	return [{ type, bundle: { group, artifact, version }, tags, description, apis: controllerServiceApis.flatMap(api => api.type ?? []) }];
}

/** Every word has to appear somewhere. Types with the words in their own name come first, since descriptions mention many others. */
export function searchTypes(types: readonly ComponentType[], query: string): readonly ComponentType[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	const rank = ({ type }: ComponentType): number => {
		const short = shortType(type).toLowerCase();

		if (short === words.join('')) return 0;

		return words.every(word => short.includes(word)) ? 1 : 2;
	};

	return types
		.filter(({ type, tags, description }) => {
			const text = [type, ...tags, description].join('\n').toLowerCase();

			return words.every(word => text.includes(word));
		})
		.sort((a, b) => rank(a) - rank(b));
}

/**
 * Exactly one type, by its short name or its full class. The same class can be installed in several
 * versions, and different classes can share a short name. Then it takes `bundle`, and never picks one itself.
 */
export async function resolveType(client: NiFiClient, kind: TypeKind, name: string, bundle?: string): Promise<ComponentType> {
	const types = await componentTypes(client, kind);
	const word = KIND_WORDS[kind];
	const named = types.filter(({ type }) => [type, shortType(type)].some(candidate => candidate.toLowerCase() === name.trim().toLowerCase()));
	const matches = bundle ? named.filter(type => bundleName(type.bundle) === bundle.trim()) : named;
	const [only, ...others] = matches;

	if (only && others.length === 0) return only;

	if (only) throw new ChangeError(`${quoteName(name)} fits several ${word} types. Unless the user said which, ask which one is meant. Then give its full class as type, and its bundle:\n${listed(matches)}`);

	if (named.length > 0) throw new ChangeError(`The ${word} type ${quoteName(name)} is not in bundle ${quoteName(bundle ?? '')}. It is in:\n${listed(named)}`);

	const similar = searchTypes(types, shortType(name)).slice(0, MAX_SIMILAR);
	const hint = similar.length > 0 ? ` Did you mean one of these?\n${listed(similar)}` : '';

	throw new ChangeError(`This NiFi has no ${word} type ${quoteName(name)}. Search with ${SEARCH_TOOLS[kind]}.${hint}`);
}

const listed = (types: readonly ComponentType[]): string => types.map(({ type, bundle }) => `- ${quoteName(type)}, bundle ${quoteName(bundleName(bundle))}`).join('\n');

// --- What a type is like, before one is created ---------------------------------------------

export interface TypeDefinition {
	readonly properties: readonly Property[];
	/** Whether it accepts properties of its own (dynamic properties). Null when NiFi does not say. */
	readonly acceptsOwn: boolean | null;
}

interface DefinitionDto {
	readonly type?: string;
	readonly supportsDynamicProperties?: boolean;
	readonly propertyDescriptors?: Readonly<Record<string, {
		readonly name?: string; readonly displayName?: string; readonly defaultValue?: string | null; readonly required?: boolean; readonly sensitive?: boolean;
		readonly allowableValues?: readonly { readonly value?: string; readonly displayName?: string }[];
	}>>;
}
type ManifestPart = Readonly<{ processors?: readonly DefinitionDto[]; controllerServices?: readonly DefinitionDto[] }>;
type Manifest = Readonly<{ runtimeManifest?: { readonly bundles?: readonly (Partial<Bundle> & { readonly componentManifest?: ManifestPart })[] } }>;

/**
 * The properties of a type, so that a wrong name or value is refused before anything is created.
 * Null when NiFi cannot tell: it only saves a detour, because the new component is checked again.
 * NiFi 2 describes one type at a time; NiFi 1 only in the manifest of everything it can run.
 */
export async function readDefinition(client: NiFiClient, kind: TypeKind, { type, bundle }: Pick<ComponentType, 'type' | 'bundle'>): Promise<TypeDefinition | null> {
	try {
		if ((await getInfo(client)).majorVersion < 2) return (await manifestOf(client)).get(definitionKey(kind, type, bundle)) ?? null;

		return toDefinition(await client.get<DefinitionDto>(`/flow/${kind}-definition/${[bundle.group, bundle.artifact, bundle.version, type].map(encodeURIComponent).join('/')}`));
	} catch (error) {
		if (error instanceof NiFiError) return null;

		throw error;
	}
}

type Definitions = ReadonlyMap<string, TypeDefinition | null>;

/** The manifest is several megabytes and only changes when NiFi restarts, so it is read once per signed-in client. */
const manifests = new WeakMap<NiFiClient, Promise<Definitions>>();
const definitionKey = (kind: TypeKind, type: string, { group, artifact, version }: Partial<Bundle>): string => JSON.stringify([kind, group, artifact, version, type]);

function manifestOf(client: NiFiClient): Promise<Definitions> {
	const known = manifests.get(client);

	if (known) return known;

	const reading = readManifest(client);

	manifests.set(client, reading);
	// A failed read is tried again next time.
	reading.catch(() => manifests.delete(client));

	return reading;
}

async function readManifest(client: NiFiClient): Promise<Definitions> {
	const { runtimeManifest } = await client.get<Manifest>('/flow/runtime-manifest');

	return new Map((runtimeManifest?.bundles ?? []).flatMap(bundle => {
		const { processors = [], controllerServices = [] } = bundle.componentManifest ?? {};
		const entries = (kind: TypeKind, definitions: readonly DefinitionDto[]) => definitions.map(definition => [definitionKey(kind, definition.type ?? '', bundle), toDefinition(definition)] as const);

		return [...entries('processor', processors), ...entries('controller-service', controllerServices)];
	}));
}

/** As a new component would show it: with its defaults, and each allowed value wrapped once more. */
function toDefinition({ propertyDescriptors, supportsDynamicProperties }: DefinitionDto): TypeDefinition | null {
	if (!propertyDescriptors) return null;

	const descriptors = Object.fromEntries(Object.entries(propertyDescriptors).map(([name, { allowableValues = [], ...descriptor }]) =>
		[name, { ...descriptor, allowableValues: allowableValues.map(allowableValue => ({ allowableValue })) }]));
	const properties = Object.fromEntries(Object.entries(propertyDescriptors).map(([name, { defaultValue = null }]) => [name, defaultValue]));

	return { properties: toProperties({ descriptors, properties }), acceptsOwn: supportsDynamicProperties ?? null };
}
