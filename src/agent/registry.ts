import { analysisTools } from '../tools/analysis.js';
import { changeTools } from '../tools/changes.js';
import { clusterTools } from '../tools/cluster.js';
import { createControllerService } from '../tools/create-controller-service.js';
import { createProcessor } from '../tools/create-processor.js';
import { findProcessorTypes } from '../tools/find-processor-types.js';
import { findServiceTypes } from '../tools/find-service-types.js';
import { moveComponents } from '../tools/move-components.js';
import { parameterTools } from '../tools/parameters.js';
import { processorSettingsTools } from '../tools/processor-settings.js';
import { readTools } from '../tools/read.js';
import { versionTools } from '../tools/versions.js';
import type { AgentTool } from './tool.js';

/** Every tool of the model. A module adds its own by exporting them, so that nobody edits a shared list. */
export const ALL_TOOLS: readonly AgentTool[] = [
	...readTools,
	...analysisTools,
	...changeTools,
	...parameterTools,
	...processorSettingsTools,
	...versionTools,
	...clusterTools,
	findProcessorTypes,
	findServiceTypes,
	createProcessor,
	createControllerService,
	moveComponents,
];

export interface ToolChoice {
	/** The caller asked for a change: `allow_changes` of the `nifi` tool. */
	readonly allowChanges: boolean;
	/** `MCP_READ_ONLY`, which wins over everything. */
	readonly readOnly: boolean;
}

/** The tools for one call. Without changes allowed, the model does not even know the change tools. */
export function toolsFor({ allowChanges, readOnly }: ToolChoice): readonly AgentTool[] {
	const mayChange = allowChanges && !readOnly;

	return ALL_TOOLS.filter(tool => mayChange || !tool.changesNiFi);
}
