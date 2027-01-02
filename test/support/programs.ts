/**
 * Starts the programs of this server as their own processes, on Windows too. The analyzer has the same for
 * its own programs, but gives Node the path of the loader instead of its URL, which Windows refuses.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import path from 'node:path';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { PROJECT_ROOT } from '../../src/config.js';

/** For `node --import`. `C:\…` would be read as a URL with the scheme `c:`. */
export const TSX_LOADER = import.meta.resolve('tsx');
const STOP_ON_MESSAGE = new URL('stop-on-message.ts', import.meta.url).href;
const HAS_SIGNALS = process.platform !== 'win32';

export interface Program {
	readonly stdin: Writable;
	/** What it has written so far. */
	output(): string;
	errors(): string;
	readonly exit: Promise<number | null>;
	/**
	 * Asks it to stop with SIGTERM. Windows has no signals: there `kill` ends a process at once, and the
	 * program never hears of it. So there the same handler is called from inside the program.
	 */
	stop(): void;
}

type Child = ChildProcess & { readonly stdin: Writable; readonly stdout: Readable; readonly stderr: Readable };

/** Starts a source file of this project as its own process, with only the given settings. */
export function startProgram(resources: Resources, file: string, env: Readonly<Record<string, string>>): Program {
	const child = spawn(process.execPath, ['--import', TSX_LOADER, ...HAS_SIGNALS ? [] : ['--import', STOP_ON_MESSAGE], path.join(PROJECT_ROOT, file)], {
		cwd: resources.tempDir(),
		env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
		stdio: HAS_SIGNALS ? 'pipe' : ['pipe', 'pipe', 'pipe', 'ipc'],
	}) as Child;
	let [output, errors] = ['', ''];

	child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
	child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
	const exit = new Promise<number | null>(resolve => { child.once('close', resolve); });

	resources.defer(async () => {
		child.kill('SIGKILL');
		await exit;
	});

	return {
		stdin: child.stdin, output: () => output, errors: () => errors, exit,
		stop() {
			if (HAS_SIGNALS) child.kill('SIGTERM');
			else child.send('stop');
		},
	};
}
