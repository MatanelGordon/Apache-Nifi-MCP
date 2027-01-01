import { getGroupFlow, mapLimit, type NiFiClient, searchFlow, type SearchHit } from 'nifi-analyzer';
import { type ControllerService, getControllerServices } from '../nifi/services.js';

export type ComponentKind = 'PROCESSOR' | 'PROCESS_GROUP' | 'INPUT_PORT' | 'OUTPUT_PORT' | 'FUNNEL' | 'CONTROLLER_SERVICE';

export interface Found {
	readonly kind: ComponentKind;
	readonly id: string;
	readonly name: string;
	/** The group it is in. Null only for the root group. */
	readonly groupId: string | null;
	/** Names from the root down to the group it is in. */
	readonly groupPath: string;
	/** The name alone would not tell a person which component this is. */
	readonly showId?: boolean;
}

/** The request cannot be carried out as written. The message tells the caller how to fix it. */
export class ChangeError extends Error {
	override readonly name = 'ChangeError';
}

const KIND_NAMES: Readonly<Record<ComponentKind, string>> = {
	PROCESSOR: 'processor',
	PROCESS_GROUP: 'process group',
	INPUT_PORT: 'input port',
	OUTPUT_PORT: 'output port',
	FUNNEL: 'funnel',
	CONTROLLER_SERVICE: 'controller service',
};
/** How the message starts when a name fits nothing. */
export const NOT_FOUND = 'There is no';
const MAX_CANDIDATES = 10;
const MAX_PARALLEL_READS = 6;
const MAX_LISTED_KINDS = 2;
const PATH_SEPARATOR = /\s*\/\s*/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- KIND_NAMES is declared with exactly the ComponentKind keys.
export const ALL_KINDS = Object.keys(KIND_NAMES) as readonly ComponentKind[];

export function kindName(kind: ComponentKind): string {
	return KIND_NAMES[kind];
}

/** `processor “Slow enrich” in NiFi Flow / Deliver` */
export function describe(component: Found): string {
	const place = component.groupPath ? ` in ${shownPath(component.groupPath)}` : '';

	return component.kind === 'FUNNEL'
		? `funnel (id ${component.id})${place}`
		: `${kindName(component.kind)} ${quoteName(component.name)}${component.showId ? ` (id ${component.id})` : ''}${place}`;
}

/**
 * Finds exactly one component from what people and models naturally write: an id, a name,
 * or a path such as `Deliver / Slow enrich`. Never guesses between several matches.
 */
export async function findComponent(client: NiFiClient, reference: string, kinds: readonly ComponentKind[] = ALL_KINDS): Promise<Found> {
	const text = reference.trim();

	if (!text) throw new ChangeError('A component name or id is missing.');

	const root = await getGroupFlow(client, 'root');
	const rootGroup: Found = { kind: 'PROCESS_GROUP', id: root.id, name: root.name, groupId: null, groupPath: '' };
	const isRoot = text.toLowerCase() === 'root' || text === root.id || same(text, root.name);

	if (isRoot && kinds.includes('PROCESS_GROUP')) return rootGroup;

	const matches = UUID.test(text) ? await findById(client, text, kinds) : await findByName(client, text, root.name, kinds);
	const [first, ...others] = matches;

	if (first && others.length === 0) return await hasLookalike(client, first) ? { ...first, showId: true } : first;

	if (first) {
		throw new ChangeError(`${quoteName(text)} matches several components. Unless the user said which, ask which one is meant. Then use its id:\n${candidates(matches)}`);
	}

	throw new ChangeError(await notFound(client, text, kinds));
}

/**
 * Whether a person could take it for another component: its name or path is shown differently than
 * it is, or another one has the same of both. Showing the id once too often does no harm, so
 * with many candidates it is not worth finding out where each of them is.
 */
async function hasLookalike(client: NiFiClient, { kind, id, name, groupPath }: Found): Promise<boolean> {
	if (shownName(name) !== name || shownPath(groupPath) !== groupPath) return true;

	const group = groupPath.split(' / ').at(-1) ?? '';
	const others = (await search(client, name, [kind])).filter(hit =>
		hit.id !== id && same(hit.name, name) && (hit.groupName === null || same(hit.groupName, group)));

	if (others.length > MAX_CANDIDATES) return true;

	return (await locateAll(client, others)).some(other => same(other.groupPath, groupPath));
}

async function findById(client: NiFiClient, id: string, kinds: readonly ComponentKind[]): Promise<readonly Found[]> {
	return locateAll(client, (await search(client, id, kinds)).filter(hit => hit.id === id.toLowerCase()));
}

async function findByName(client: NiFiClient, text: string, rootName: string, kinds: readonly ComponentKind[]): Promise<readonly Found[]> {
	// A name may contain a slash itself, so try the whole text before reading it as a path.
	const whole = (await search(client, text, kinds)).filter(hit => same(hit.name, text));

	if (whole.length > 0) return locateAll(client, whole);

	for (const path of pathsIn(text, rootName)) {
		const [group = '', name = ''] = path.slice(-2);
		// Most flows have many processors with the same name, so leave out the ones in other groups early.
		const hits = (await search(client, name, kinds)).filter(hit => same(hit.name, name) && (hit.groupName === null || same(hit.groupName, group)));
		const found = (await locateAll(client, hits)).filter(component => endsLike(component, path));

		if (found.length > 0) return found;
	}

	return kinds.includes('CONTROLLER_SERVICE') ? findShownService(client, text) : [];
}

/** list_services shows a service as `JSON writer (JsonRecordSetWriter)`, and models repeat that as its name. */
async function findShownService(client: NiFiClient, text: string): Promise<readonly Found[]> {
	if (!text.endsWith(')')) return [];

	const services = await getControllerServices(client, 'root', { includeAncestors: true, includeDescendants: true });

	return locateAll(client, services.filter(({ name, type }) => same(`${name} (${type})`, text)).map(serviceHit));
}

const serviceHit = ({ id, name, groupId }: ControllerService): SearchHit => ({ kind: 'CONTROLLER_SERVICE', id, name, groupId, groupName: null, matches: [] });

/**
 * The ways to read a text as a path. “Deliver/Slow enrich” has two parts, and so has
 * “Deliver / Read in/out”, where only the slash with spaces around it separates.
 */
function pathsIn(text: string, rootName: string): readonly (readonly string[])[] {
	const readings = [text.split(/\s+\/\s+/), text.split(PATH_SEPARATOR)].filter(parts => parts.length > 1);

	return readings.flatMap(parts => (same(parts[0] ?? '', 'root') ? [parts, [rootName, ...parts.slice(1)]] : [parts]));
}

/** NiFi searches services by name only from some versions on, so they are looked up directly. */
async function search(client: NiFiClient, text: string, kinds: readonly ComponentKind[]): Promise<SearchHit[]> {
	const hits = (await searchFlow(client, text)).filter(hit => (kinds as readonly string[]).includes(hit.kind));

	if (!kinds.includes('CONTROLLER_SERVICE') || hits.some(hit => hit.kind === 'CONTROLLER_SERVICE')) return hits;

	const services = await getControllerServices(client, 'root', { includeAncestors: true, includeDescendants: true });

	return [...hits, ...services
		.filter(service => same(service.id, text) || service.name.toLowerCase().includes(text.toLowerCase()))
		.map(serviceHit)];
}

async function locate(client: NiFiClient, hit: SearchHit): Promise<Found> {
	const groupPath = hit.groupId ? (await getGroupFlow(client, hit.groupId)).path.map(crumb => crumb.name).join(' / ') : '';

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every hit comes from search's ComponentKind filter or serviceHit.
	const kind = hit.kind as ComponentKind;

	return { kind, id: hit.id, name: hit.name || kindName(kind), groupId: hit.groupId, groupPath };
}

const locateAll = (client: NiFiClient, hits: readonly SearchHit[]): Promise<Found[]> => mapLimit(hits, MAX_PARALLEL_READS, hit => locate(client, hit));

/** `Deliver / Slow enrich` matches any path that ends like that. */
function endsLike(component: Found, path: readonly string[]): boolean {
	const full = ` / ${component.groupPath} / ${component.name}`.toLowerCase();

	return full.endsWith(` / ${path.join(' / ')}`.toLowerCase());
}

async function notFound(client: NiFiClient, text: string, kinds: readonly ComponentKind[]): Promise<string> {
	const name = text.split(PATH_SEPARATOR).at(-1) ?? text;
	const hits = UUID.test(text) ? [] : await search(client, name, ALL_KINDS);
	const isWanted = (hit: SearchHit): boolean => (kinds as readonly string[]).includes(hit.kind);
	const [namesake] = await locateAll(client, hits.filter(hit => !isWanted(hit) && same(hit.name, name)).slice(0, 1));
	const similar = await locateAll(client, hits.filter(isWanted).slice(0, MAX_CANDIDATES));
	const wanted = kinds.length > MAX_LISTED_KINDS && !namesake ? 'component' : orList(kinds.map(kindName));
	const other = namesake ? ` But there is ${describe(namesake)}.` : '';
	const hint = similar.length > 0 ? ` Did you mean one of these?\n${candidates(similar)}` : '';

	return `${NOT_FOUND} ${wanted} called ${quoteName(text)} that this NiFi user can see.${other}${hint}`;
}

const orList = (words: readonly string[]): string => [words.slice(0, -1).join(', '), words.at(-1)].filter(Boolean).join(' or ');

function candidates(components: readonly Found[]): string {
	const lines = components.slice(0, MAX_CANDIDATES).map(component => `- ${describe(component)}, id ${component.id}`);

	return [...lines, ...(components.length > MAX_CANDIDATES ? ['- and more'] : [])].join('\n');
}

/** Invisible characters, among them the ones that show the text after them in another order. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const QUOTES = /[“”„‟"«»]/gu;
const MAX_SHOWN_NAME = 200;

export const hasInvisible = (text: string): boolean => text.search(INVISIBLE) >= 0;

/** A name in NiFi may hold line breaks or invisible characters, which could disguise what a summary or the change log says. */
export function singleLine(text: string): string {
	return text.replaceAll(INVISIBLE, '').replaceAll(/[\s\p{Cc}]+/gu, ' ').trim();
}

// Insert the masks last. A secret may itself be part of the mask, so replacing it again can
// multiply the length of an error or preview with every sensitive field.
export function hideValues(values: readonly string[]): (text: string) => string {
	const secrets = [...new Set(values)].filter(Boolean).sort((a, b) => b.length - a.length);

	return text => {
		let parts = [text];

		for (const secret of secrets) {
			if (text.includes(secret)) parts = parts.flatMap(part => part.split(secret));
		}

		return parts.join('********');
	};
}

// A value can contain significant spaces, line breaks or invisible characters. Keep them visible
// even after the whole step is put on one line. JSON escapes use two code units for some characters.
export function previewValue(value: string): string {
	return JSON.stringify(value).replaceAll(/(?<= ) |[^\S ]|[\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, char =>
		// oxlint-disable-next-line unicorn/prefer-code-point -- JSON Unicode escapes must encode each UTF-16 code unit.
		char.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
}

/** Makes untrusted names unable to close or dominate the quotes of a summary, a result or the change log. */
export function shownName(text: string): string {
	const safe = singleLine(text).replaceAll(QUOTES, "'");

	return safe.length > MAX_SHOWN_NAME ? `${safe.slice(0, MAX_SHOWN_NAME)}…` : safe;
}

export const quoteName = (text: string): string => `“${shownName(text)}”`;

/** Group paths contain names, so each part gets the same treatment as a component name. */
export const shownPath = (path: string): string => path.split(' / ').map(shownName).join(' / ');

function same(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}
