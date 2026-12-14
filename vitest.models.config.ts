import { defineConfig } from 'vitest/config';
import { TEST_ALIAS } from './aliases.js';

/** Costs money, and models answer differently every time. So it only runs when somebody asks for it. */
export default defineConfig({
	resolve: { alias: TEST_ALIAS },
	test: {
		environment: 'node',
		include: ['test/models/**/*.test.ts'],
		// The request log of the server is in the way here. What a run has cost is not. Both can arrive in one piece.
		onConsoleLog: log => log.includes('Cost of'),
		testTimeout: 600_000,
		hookTimeout: 420_000,
		fileParallelism: false,
		sequence: { concurrent: false },
	},
});
