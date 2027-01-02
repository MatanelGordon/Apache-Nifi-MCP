import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { NiFiLogin } from './mcp/connections.js';

const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 5000;

export interface Profile {
	readonly label: string | undefined;
	readonly login: NiFiLogin;
}

// The tool description separates names with commas and puts labels in parentheses.
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const profileLabel = z.string().regex(/^[^\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]+$/u,
	'use one line without control or invisible characters').trim().min(1).max(100);

const profile = z.strictObject({
	url: z.url({ protocol: /^https?$/, error: 'must be an http:// or https:// address' }).max(2000)
		.pipe(z.string().refine(value => {
			const url = new URL(value);

			return !url.username && !url.password;
		}, 'must not contain a login')),
	username: z.string().trim().min(1).max(500),
	// The errors of a password must never quote it.
	password: z.string({ error: 'must be a string' }).optional(),
	passwordEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must name an environment variable').optional(),
	passwordFile: z.string().trim().min(1).optional(),
	label: profileLabel.optional(),
}).refine(value => [value.password, value.passwordEnv, value.passwordFile].filter(source => source !== undefined).length === 1,
	'give exactly one of password, passwordEnv and passwordFile');

const file = z.strictObject({
	// Zod skips __proto__ when parsing a record. Check all keys before it can drop a profile.
	profiles: z.preprocess((value, context) => {
		if (value && typeof value === 'object') {
			const invalid = Object.keys(value).some(name => !PROFILE_NAME.test(name));

			if (invalid) {
				context.addIssue({ code: 'custom', message: 'use a profile name of 1 to 64 characters. Start with A-Z, a-z or 0-9. Dots, dashes and underscores may follow.' });

				return z.NEVER;
			}
		}

		return value;
	}, z.record(z.string(), profile)),
});

// `what` is how an error calls the file. A path from a profile can be a password put into the wrong field.
function read(path: string, setting: string, what = path): string {
	let code = '';

	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		if (error instanceof Error && 'code' in error) code = ` (${String(error.code)})`;
	}

	// Without the caught error as a cause: its message holds the path.
	throw new Error(`Invalid settings:\n  ${setting}: cannot read ${what}${code}`);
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
		const key: unknown = JSON.parse(quoted);

		if (typeof key !== 'string') continue;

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
				? 'unknown field. A password goes into password, passwordEnv or passwordFile.'
				: issue.message;

			return `  NIFI_PROFILES_FILE ${issue.path.join('.')}: ${message}`;
		});

		throw new Error(`Invalid settings:\n${problems.join('\n')}`);
	}

	const profiles = new Map<string, Profile>();

	for (const [name, { url, username, password: inline, passwordEnv, passwordFile, label }] of Object.entries(parsed.data.profiles)) {
		const setting = `NIFI_PROFILES_FILE profiles.${name}`;
		// What errors call a password that was found: the place it comes from, never its value.
		const source = passwordEnv ?? passwordFile ?? 'password';
		// A Docker secret often ends in a newline. Spaces can be part of the password.
		const password = inline ?? (passwordFile === undefined
			? (passwordEnv && Object.hasOwn(env, passwordEnv) ? env[passwordEnv] : undefined)
			: read(passwordFile, `${setting}.passwordFile`, 'the file named in passwordFile').replace(/\r?\n$/, ''));

		if (!password) {
			// Nothing was found, so the name can be a password put into the wrong field. Name the field only.
			const missing = passwordEnv === undefined ? undefined : 'the variable named in passwordEnv';
			const empty = passwordFile === undefined ? 'password' : 'the file named in passwordFile';

			throw new Error(`Invalid settings:\n  ${setting}: ${missing ?? empty} is missing or empty`);
		}

		if (!password.trim() || /[\r\n]/.test(password) || password.length > MAX_PASSWORD_LENGTH) {
			throw new Error(`Invalid settings:\n  ${setting}: ${source} must contain a password on one line, up to ${MAX_PASSWORD_LENGTH} characters, with at least one non-space character`);
		}

		// Half of a surrogate pair has no UTF-8 form, so every later call would fail.
		if (/\p{Cs}/u.test(password)) {
			throw new Error(`Invalid settings:\n  ${setting}: ${source} must not contain an unpaired surrogate`);
		}

		// Masking a short password could also hide ordinary words in NiFi results.
		// oxlint-disable-next-line typescript/no-misused-spread -- The minimum is measured in Unicode code points, as before, independent of grapheme clustering.
		if ([...password].length < MIN_PASSWORD_LENGTH) {
			throw new Error(`Invalid settings:\n  ${setting}: the password is shorter than ${MIN_PASSWORD_LENGTH} characters`);
		}

		profiles.set(name, { label, login: { url, username, password } });
	}

	if (profiles.size === 0) throw new Error('Invalid settings:\n  NIFI_PROFILES_FILE: give at least one profile');

	return profiles;
}
