import { defineConfig } from 'vitest/config';
import { TEST_ALIAS } from './aliases.js';

/** Drives the built page in a real browser, against the fake NiFi. Run `pnpm test:browser`, which builds first. */
export default defineConfig({
	resolve: { alias: TEST_ALIAS },
	test: {
		environment: 'node',
		include: ['test/browser/**/*.test.ts'],
		silent: 'passed-only',
		testTimeout: 60_000,
		hookTimeout: 60_000,
		fileParallelism: false,
	},
});
