import { z } from 'zod';
import { defineTool } from '../agent/tool.js';
import { count } from '../agent/words.js';
import { quoteName } from '../changes/resolve.js';
import { bundleName, componentTypes, searchTypes, shortType, type ComponentType } from '../nifi/component-types.js';

/** Some types have dozens, and the description says more. */
const MAX_TAGS = 8;

export const typeSearchFields = {
	query: z.string().trim().max(200).default('').describe('Words from the type name, its tags or its description, such as "generate record". All of them have to fit. Empty lists everything.'),
	limit: z.number().int().min(1).max(100).default(20),
};

/** Descriptions and tags come from whoever wrote the extension, so they are quoted like any other flow data. */
export function typeList(types: readonly ComponentType[], query: string, limit: number): string {
	const found = searchTypes(types, query);

	if (found.length === 0) return `No type fits ${quoteName(query)}. Try fewer or other words.`;

	const lines = found.slice(0, limit).map(({ type, bundle, tags, description }) => [
		`- ${quoteName(shortType(type))}`, quoteName(type), `bundle ${quoteName(bundleName(bundle))}`,
		tags.length > 0 && `tags ${quoteName(tags.slice(0, MAX_TAGS).join(', '))}`, description && quoteName(description),
	].filter(Boolean).join(' · '));
	const hidden = found.length - lines.length;

	return [count(found.length, 'type'), ...lines, ...hidden > 0 ? [`- and ${hidden} more, narrow the search`] : []].join('\n');
}

export const findProcessorTypes = defineTool({
	name: 'find_processor_types',
	description: 'Searches the processor types this NiFi can create, with the bundle each comes from. They differ between NiFi versions, so call it before create_processor instead of guessing a type.',
	input: typeSearchFields,
	changesNiFi: false,
	run: async ({ query, limit }, { client }) => typeList(await componentTypes(client, 'processor'), query, limit),
});
