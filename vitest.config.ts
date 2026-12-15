import { configDefaults, defineConfig } from 'vitest/config';
import { TEST_ALIAS } from './aliases.js';

export default defineConfig({
	resolve: { alias: TEST_ALIAS },
	test: {
		environment: 'node',
		include: ['test/**/*.test.ts'],
		exclude: [...configDefaults.exclude, 'test/e2e/**', 'test/models/**'],
		// The messages of expected failures only matter when a test breaks.
		silent: 'passed-only',
		// An analysis runs in a thread of its own, which takes a while to start on a busy machine.
		expect: { poll: { timeout: 10_000 } },
		coverage: {
			provider: 'v8',
			include: ['src/**/*.ts'],
			exclude: [
				// Programs of their own. Tests start them as child processes, where coverage does not reach.
				'src/server/index.ts',
				'src/mcp/stdio.ts',
			],
			thresholds: { lines: 90, functions: 90, statements: 90, branches: 90 },
		},
	},
});
