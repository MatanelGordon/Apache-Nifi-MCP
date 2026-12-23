import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { NiFiLogin } from './mcp/connections.js';

export interface Profile {
	readonly label: string | undefined;
	readonly login: NiFiLogin;
}

// Names and labels are printed in instructions and answers that a person may rely on.
const publicText = z.string().min(1).regex(/^[^\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]+$/u,
	'use one line without control or invisible characters');

const profile = z.strictObject({
	url: z.url({ protocol: /^https?$/, error: 'must be an http:// or https:// address' }).max(2000)
		.pipe(z.string().refine(value => {
			const url = new URL(value);
			return !url.username && !url.password;
		}, 'must not contain a login')),
	username: z.string().trim().min(1).max(500),
	passwordEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must name an environment variable').optional(),
	passwordFile: z.string().trim().min(1).optional(),
	label: publicText.trim().min(1).optional(),
}).refine(value => (value.passwordEnv === undefined) !== (value.passwordFile === undefined),
	'give exactly one of passwordEnv and passwordFile');

const file = z.strictObject({
	// Zod skips __proto__ when parsing a record. Check all keys before it can drop a profile.
	profiles: z.preprocess((value, context) => {
		if (value && typeof value === 'object') {
			const invalid = Object.keys(value).some(name => name === '__proto__' || name !== name.trim() || !publicText.safeParse(name).success);
			if (invalid) {
				context.addIssue({ code: 'custom', message: 'use a visible profile name without surrounding spaces, control characters or the reserved name __proto__' });
				return z.NEVER;
			}
		}
		return value;
	}, z.record(z.string(), profile)),
});

function read(path: string, setting: string): string {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		throw new Error(`Invalid settings:\n  ${setting}: cannot read ${path}`);
	}
}

// JSON.parse keeps only the last URL or profile of the same name. Once the syntax is known
// to be valid, look at object boundaries and whole strings so punctuation in labels is harmless.
function rejectDuplicates(contents: string): void {
	const objects: Set<string>[] = [];
	for (const [token, quoted, colon] of contents.matchAll(/[{}]|("(?:[^"\\]|\\.)*")(\s*:)?/g)) {
		if (token === '{') objects.push(new Set());
		if (token === '}') objects.pop();
		if (!quoted || !colon) continue;
		const keys = objects.at(-1);
		const key = JSON.parse(quoted) as string;
		if (keys?.has(key)) throw new Error('Invalid settings:\n  NIFI_PROFILES_FILE: duplicate profile name or field. Give each name only once.');
		keys?.add(key);
	}
}

/** Read once at start. Neither a JSON syntax error nor a validation error may quote the file. */
export function loadProfiles(path: string, env: NodeJS.ProcessEnv): ReadonlyMap<string, Profile> {
	const contents = read(path, 'NIFI_PROFILES_FILE');
	let json: unknown;
	try {
		json = JSON.parse(contents);
	} catch {
		throw new Error('Invalid settings:\n  NIFI_PROFILES_FILE: expected a JSON file');
	}
	rejectDuplicates(contents);
	const parsed = file.safeParse(json);
	if (!parsed.success) {
		const problems = parsed.error.issues.map(issue => {
			const message = issue.code === 'unrecognized_keys'
				? 'unknown field. Never put a password here. Use passwordEnv or passwordFile.'
				: issue.message;
			return `  NIFI_PROFILES_FILE ${issue.path.join('.')}: ${message}`;
		});
		throw new Error(`Invalid settings:\n${problems.join('\n')}`);
	}
	const profiles = new Map<string, Profile>();
	for (const [name, { url, username, passwordEnv, passwordFile, label }] of Object.entries(parsed.data.profiles)) {
		const setting = `NIFI_PROFILES_FILE profiles.${name}`;
		// A Docker secret often ends in a newline. Spaces can be part of the password.
		const password = passwordFile !== undefined
			? read(passwordFile, `${setting}.passwordFile`).replace(/\r?\n$/, '')
			: passwordEnv && Object.hasOwn(env, passwordEnv) ? env[passwordEnv] : undefined;
		if (!password) throw new Error(`Invalid settings:\n  ${setting}: ${passwordEnv ?? passwordFile} is missing or empty`);
		profiles.set(name, { label, login: { url, username, password } });
	}
	if (!profiles.size) throw new Error('Invalid settings:\n  NIFI_PROFILES_FILE: give at least one profile');
	return profiles;
}
