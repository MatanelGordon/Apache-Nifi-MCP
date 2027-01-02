import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Everyone, signed-in users, users, guests, anonymous and the network, as Windows writes them in every language. */
const ANYBODY = /;(?:WD|AU|BU|BG|AN|NU|IU)\)/;

/**
 * Whether the other users of this computer are kept out of a folder. On Windows the mode says nothing, so
 * there its access list has to name none of the groups that everybody is in.
 */
export function isPrivate(folder: string): boolean {
	if (process.platform !== 'win32') return (statSync(folder).mode & 0o777) === 0o700;

	const scratch = mkdtempSync(path.join(tmpdir(), 'nifi-mcp-acl-'));

	try {
		const saved = path.join(scratch, 'acl.txt');

		execFileSync('icacls', [folder, '/save', saved], { stdio: 'ignore' });
		const list = readFileSync(saved, 'utf16le');

		if (!list.includes('D:')) throw new Error(`No access list: ${list}`);

		return !ANYBODY.test(list);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
