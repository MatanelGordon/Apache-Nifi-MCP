import { defineConfig } from 'vitest/config';
import { TEST_ALIAS } from './aliases.js';

/**
 * Costs money, and models answer differently every time. So it only runs when somebody asks for it,
 * with MODELS_VLLM_URL. `pnpm test` leaves it out.
 */
export default defineConfig({
	resolve: { alias: TEST_ALIAS },
	test: {
		environment: 'node',
		include: ['test/models/**/*.test.ts'],
		// A run takes long, so every scenario is named as it ends. The default reporter would also hide why the file was skipped.
		reporters: ['verbose'],
		// The request log of the server is in the way here. What a run has cost is not, nor why it was skipped.
		// Each can arrive in one piece with others.
		onConsoleLog: log => log.includes('Cost of') || log.includes('The model test is skipped'),
		testTimeout: 600_000,
		hookTimeout: 420_000,
		fileParallelism: false,
		sequence: { concurrent: false },
	},
});
