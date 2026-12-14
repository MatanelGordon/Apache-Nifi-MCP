import { describe, expect, it } from 'vitest';
import { pageAt } from '../src/pages.js';

describe('an address', () => {
	it.each([['/', 'changes'], ['/changes', 'changes'], ['/connect-ai', 'connect'], ['/connect-ai/', 'connect'], ['/nonsense', 'changes']])('%s opens %s', (address, page) => {
		expect(pageAt(address)).toBe(page);
	});
});
