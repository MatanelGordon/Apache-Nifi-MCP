import { accessSync, constants, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { removeExpiredUndo, type UndoFolder } from '../layout/undo.js';

/** Where programs keep what has to outlive them but is no document of the user. */
function stateFolder(env: NodeJS.ProcessEnv): string {
	const isWindows = process.platform === 'win32';
	const given = (isWindows ? env.LOCALAPPDATA : env.XDG_STATE_HOME)?.trim();

	// The XDG specification says to ignore a relative path.
	if (given && path.isAbsolute(given)) return given;

	return isWindows ? path.join(homedir(), 'AppData', 'Local') : path.join(homedir(), '.local', 'state');
}

/**
 * For a program whose data folder goes when it ends: a folder of this user that stays, so that a layout can
 * be undone after a restart. Made when it is first needed. Where nothing can be written, such as in a
 * read-only container, it is the data folder after all, and `isLasting` lets the answers say so.
 * Records of earlier runs that are too old go right away.
 */
export function lastingUndoFolder(dataDir: string, env: NodeJS.ProcessEnv = process.env): () => UndoFolder {
	const dir = path.join(stateFolder(env), 'nifi-mcp');
	let found: UndoFolder | undefined;

	removeExpiredUndo(dir);

	const find = (): UndoFolder => {
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			accessSync(dir, constants.W_OK);

			return { dir, isLasting: true };
		} catch {
			return { dir: dataDir, isLasting: false };
		}
	};

	// The same one until the program ends, or an undo could look in another folder than the apply wrote to.
	return () => {
		found ??= find();

		return found;
	};
}
