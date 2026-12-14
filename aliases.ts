import { fileURLToPath } from 'node:url';

const inAnalyzer = (path: string): string => fileURLToPath(new URL(`nifi-analyzer/${path}`, import.meta.url));

/** Components, styles and sign-in of the analyzer's page. `web/tsconfig.json` says the same to TypeScript. */
export const WEB_ALIAS = { '@analyzer': inAnalyzer('web/src') };

/** Tests run against the source of the analyzer, so that a change there shows without a build. */
export const TEST_ALIAS = { ...WEB_ALIAS, 'nifi-analyzer': inAnalyzer('src/index.ts') };
