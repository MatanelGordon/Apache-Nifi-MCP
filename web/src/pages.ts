import { linkToAddress, type Link } from '@analyzer/hooks/use-address.js';

/** The two pages. Any other address opens the changes, because that is where somebody waits. */
export type Page = 'changes' | 'connect';

const ADDRESSES: Readonly<Record<Page, string>> = { changes: '/', connect: '/connect-ai' };

export const pageAt = (pathname: string): Page => (pathname.replace(/\/+$/, '') === ADDRESSES.connect ? 'connect' : 'changes');
export const linkTo = (page: Page): Link => linkToAddress(ADDRESSES[page]);
