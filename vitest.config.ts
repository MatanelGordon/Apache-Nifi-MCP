import { configDefaults, defineConfig } from 'vitest/config';
import { TEST_ALIAS } from './aliases.js';

export default defineConfig({
	resolve: { alias: TEST_ALIAS },
	test: {
		environment: 'node',
		include: ['test/**/*.test.ts', 'web/test/**/*.test.ts'],
		exclude: [...configDefaults.exclude, 'test/e2e/**', 'test/browser/**', 'test/models/**'],
		// The request log and the messages of expected failures only matter when a test breaks.
		silent: 'passed-only',
		// An analysis runs in a thread of its own, which takes a while to start on a busy machine.
		expect: { poll: { timeout: 10_000 } },
		coverage: {
			provider: 'v8',
			include: ['src/**/*.ts'],
			exclude: [
				// Types only, nothing to run.
				'src/shared/api.ts',
				// Programs of their own. Tests start them as child processes, where coverage does not reach.
				'src/server/index.ts',
				'src/mcp/stdio.ts',
			],
			thresholds: { lines: 80, functions: 80, statements: 80, branches: 75 },
		},
	},
});
