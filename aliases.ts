import { fileURLToPath } from 'node:url';

/** Tests run against the source of the analyzer, so that a change there shows without a build. */
export const TEST_ALIAS = { 'nifi-analyzer': fileURLToPath(new URL('nifi-analyzer/src/index.ts', import.meta.url)) };
