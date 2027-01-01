import { z } from 'zod';
import { defineTool } from '../agent/tool.js';
import { quoteName } from '../changes/resolve.js';
import { componentTypes } from '../nifi/component-types.js';
import { typeList, typeSearchFields } from './find-processor-types.js';

export const findServiceTypes = defineTool({
	name: 'find_service_types',
	description: 'Searches the controller service types this NiFi can create, with the bundle each comes from. Give api for the kind of service a processor needs. Call it before create_controller_service instead of guessing a type.',
	input: {
		...typeSearchFields,
		api: z.string().trim().min(1).max(200).optional().describe('Only services of this kind, such as RecordReader or RecordSetWriter.'),
	},
	changesNiFi: false,
	async run({ query, limit, api }, { client }) {
		const types = await componentTypes(client, 'controller-service');
		const fitting = types.filter(({ apis }) => !api || apis.some(candidate => candidate.toLowerCase().includes(api.toLowerCase())));

		if (api && fitting.length === 0) return `No controller service type is a ${quoteName(api)}.`;

		return typeList(fitting, query, limit);
	},
});
