import { defineConfig } from 'vitest/config';
import { TEST_ALIAS } from './aliases.js';

/** Runs against the containers of `nifi-analyzer/test/e2e/docker-compose.yml`, which have to be up already. */
export default defineConfig({
	resolve: { alias: TEST_ALIAS },
	test: {
		environment: 'node',
		include: ['test/e2e/**/*.test.ts'],
		silent: 'passed-only',
		// A NiFi that has just started is slow, and a cluster shares one queue for changes.
		testTimeout: 180_000,
		hookTimeout: 420_000,
		fileParallelism: false,
		sequence: { concurrent: false },
	},
});
