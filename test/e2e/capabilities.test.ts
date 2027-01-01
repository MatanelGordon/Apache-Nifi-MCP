/**
 * Every capability of the model's tools against real NiFi: 1.28, 2.2 and a 1.28 cluster. Each
 * target gets a process group of its own and leaves nothing behind. The tools are called directly,
 * and what they say is checked with raw REST calls to NiFi and NiFi Registry; one whole call of
 * the `nifi` tool goes through the MCP endpoint with a scripted model.
 *
 *   docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' up -d
 *   pnpm test:e2e
 *
 * The tests of one target build on each other in this order: what `building` imports, `versions`
 * changes, and `cluster` comes last, when NiFi has taken readings of the new processors.
 */
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { TARGETS, type Target } from '../../nifi-analyzer/test/e2e/seed.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { analysisTests } from './analysis.js';
import { buildingTests } from './building.js';
import { clusterTests } from './cluster.js';
import { creatingTests } from './creating.js';
import { parameterTests } from './parameters.js';
import { processorSettingsTests } from './processor-settings.js';
import { readingTests } from './reading.js';
import { findLeftovers, openStage, type Stage } from './stage.js';
import { stateTests } from './state.js';
import { versionTests } from './versions.js';
import { wholeCallTests } from './whole-call.js';

describe.each(Object.values(TARGETS) as readonly Target[])('NiFi $name', target => {
	let current: Stage | undefined;

	// Registered before the resources, so that it runs after their clean-up.
	afterAll(async () => {
		if (current) expect(await findLeftovers(current)).toEqual([]);
	});
	const resources = useResources('all');
	const stage = (): Stage => {
		if (!current) throw new Error(`The stage of ${target.name} was not set up.`);

		return current;
	};

	beforeAll(async () => {
		current = await openStage(resources, target);
	});

	describe('reading', () => readingTests(stage));
	describe('processor settings', () => processorSettingsTests(stage));
	describe('set_state', () => stateTests(stage));
	describe('building', () => buildingTests(stage));
	describe('creating and moving', () => creatingTests(stage, resources));
	describe('versions', () => versionTests(stage));
	describe('parameters', () => parameterTests(stage));
	describe('analysis', () => analysisTests(stage));
	describe('one whole call', () => wholeCallTests(stage));
	describe('cluster', () => clusterTests(stage));
});
