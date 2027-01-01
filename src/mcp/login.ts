import { z } from 'zod';
import type { McpConfig } from '../config.js';
import { MAX_PASSWORD_LENGTH } from '../profiles.js';
import type { NiFiLogin } from './connections.js';

const address = z.url({ protocol: /^https?$/, error: 'must be the address of NiFi, starting with https:// or http://' }).max(2000)
	.describe('Address of NiFi as in the browser, such as https://nifi.example.com:8443/nifi');
const user = z.string().max(500).describe('NiFi username. Empty for a NiFi without login.');
const password = z.string().max(MAX_PASSWORD_LENGTH).describe('Password of that user. Empty for a NiFi without login.');
const profile = (error = 'Give a profile name.') => z.string({ error }).trim().min(1, error).describe('Name of a NiFi profile on this server.');

const mixed = z.strictObject({
	profile: profile().optional(),
	nifi: address.optional(),
	user: user.optional(),
	password: password.optional(),
});

export type LoginInput = z.output<typeof mixed>;

const PROFILE_ONLY = 'Give a profile name and leave out nifi, user and password.';

/** Keep the original schema without profiles. With profiles, even an empty password counts as one the caller sent. */
export function loginInput(config: McpConfig) {
	// Keep unadvertised fields until loginFor can reject a stale profile after a restart.
	if (config.profiles.size === 0) return z.looseObject({ nifi: address, user: user.default(''), password: password.default('') });

	if (config.mcp.requireProfiles) {
		// An ordinary object would silently drop a login that the caller sent with the profile.
		const hint = `Give a profile name. Choose one of: ${[...config.profiles.keys()].join(', ')}.`;

		return z.strictObject({ profile: profile(hint) }, { error: PROFILE_ONLY });
	}

	return mixed;
}

export function loginDescription({ profiles, mcp }: McpConfig): string {
	if (profiles.size === 0) return 'Give the NiFi address and login with every call.';

	const names = [...profiles].map(([name, { label }]) => label ? `${name} (${label})` : name);
	const alternative = mcp.requireProfiles ? '' : ' Without a profile, give nifi and its login.';

	return `Available profiles: ${names.join(', ')}. ${PROFILE_ONLY}${alternative}`;
}

/** Resolve the whole login at once. A caller must never be able to send a profile's password to another address. */
export function loginFor({ profiles, mcp }: McpConfig, input: LoginInput): NiFiLogin | string {
	if (input.profile !== undefined) {
		if (profiles.size === 0) return 'This server has no NiFi profiles. Leave out profile and give the NiFi address and login.';

		if (input.nifi !== undefined || input.user !== undefined || input.password !== undefined) return PROFILE_ONLY;

		return profiles.get(input.profile)?.login ?? `Unknown NiFi profile. Choose one of: ${[...profiles.keys()].join(', ')}.`;
	}

	if (mcp.requireProfiles) return PROFILE_ONLY;

	if (!input.nifi) return 'Give a profile name or the address of NiFi in nifi.';

	return { url: input.nifi, username: input.user ?? '', password: input.password ?? '' };
}
