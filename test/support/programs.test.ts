import { expect, it } from 'vitest';
import { TSX_LOADER } from './programs.js';

it('gives Node the loader as a URL, because Windows takes the drive of a path for a scheme', () => {
	expect(TSX_LOADER).toMatch(/^file:\/\/\/.*\/tsx\/dist\/loader\.mjs$/);
});
