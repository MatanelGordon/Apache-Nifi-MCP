import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { NiFiError } from 'nifi-analyzer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { LOGIN } from '../../nifi-analyzer/test/support/client.js';
import { answerCall } from '../../src/mcp/nifi-tool.js';
import { startFakeVllm, toolsOffered } from '../support/fake-vllm.js';
import { connectDirectly } from '../support/mcp.js';
import { lookUp } from '../support/nifi-call.js';

const resources = useResources();
const request = 'What is in the flow?';
const input = { profile: 'prod', request };

afterEach(() => {
	vi.restoreAllMocks();
});

async function setUp(requireProfiles = false, readOnly = false, password: string = LOGIN.password, inline = false) {
	const nifi = await resources.nifi({ login: { ...LOGIN, password } });
	const vllm = await startFakeVllm(resources);
	const NIFI_PROFILES_FILE = path.join(resources.tempDir(), 'profiles.json');
	const login = { url: nifi.url, username: LOGIN.username };

	writeFileSync(NIFI_PROFILES_FILE, JSON.stringify({ profiles: {
		prod: { ...login, ...(inline ? { password } : { passwordEnv: 'PROD_PASSWORD' }), label: 'Order processing' },
		other: { ...login, passwordEnv: 'OTHER_PASSWORD' },
	} }));
	const ai = await connectDirectly(resources, {
		VLLM_URL: vllm.url, NIFI_PROFILES_FILE, MCP_REQUIRE_PROFILES: String(requireProfiles), MCP_READ_ONLY: String(readOnly),
		...(!inline && { PROD_PASSWORD: password }), OTHER_PASSWORD: 'another+password',
	});

	return { nifi, vllm, ai };
}

describe('a NiFi profile', () => {
	it.each([false, true])('advertises only the names and labels to the AI client (required: %s)', async required => {
		const { ai, nifi } = await setUp(required);
		const { tools: [tool] } = await ai.client.listTools();

		expect(tool?.description).toContain('prod (Order processing), other');
		expect(tool?.description).not.toContain('login with every call');

		for (const secret of [nifi.url, LOGIN.username, LOGIN.password, 'PROD_PASSWORD', 'OTHER_PASSWORD', 'another+password']) {
			expect(JSON.stringify(tool)).not.toContain(secret);
		}

		expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(required
			? ['profile', 'request', 'allow_changes', 'dry_run', 'confirm_plan_id']
			: ['profile', 'nifi', 'user', 'password', 'request', 'allow_changes', 'dry_run', 'confirm_plan_id']);
		expect(tool?.inputSchema.required).toEqual(required ? ['profile', 'request'] : ['request']);
	});

	it('uses the saved login, names the profile in progress and the answer, and keeps the login out of vLLM', async () => {
		const { ai, vllm } = await setUp(true);

		vllm.script(lookUp({ name: 'overview' }), lookUp({ name: 'overview' }));
		const messages: string[] = [];
		const answer = await ai.ask(input, { onprogress: progress => { messages.push(progress.message ?? ''); } });

		expect(answer.isError).toBe(false);
		expect(answer.text).toMatch(/^Profile prod: Found: .*NiFi 1\.28\.0/s);
		expect(messages).toEqual(['Profile prod: Step 1: overview']);
		expect(vllm.requests[0]?.messages[1]?.content).toBe(request);
		expect(JSON.stringify(vllm.calls)).not.toContain(LOGIN.password);
	});

	it('never shows a password written in the profile to the AI client or to vLLM', async () => {
		const { ai, vllm, nifi } = await setUp(true, false, LOGIN.password, true);
		const { tools: [tool] } = await ai.client.listTools();

		nifi.fail({ path: /^\/flow\/status$/, status: 403, body: `Repeated ${LOGIN.password}` });
		vllm.script(lookUp({ name: 'overview' }), lookUp({ name: 'overview' }), { text: `Repeated ${LOGIN.password}` });
		const answer = await ai.ask(input);

		expect(nifi.logins).toBe(1);
		expect(answer.text).toContain('Repeated ***');
		expect(JSON.stringify([tool, answer, vllm.calls])).not.toContain(LOGIN.password);
	});

	it('shares the cached connection with the same explicit login, and signs in anew with another password', async () => {
		const { ai, nifi } = await setUp();

		expect((await ai.ask(input)).isError).toBe(false);
		expect((await ai.ask({ nifi: nifi.url, user: LOGIN.username, password: LOGIN.password, request })).isError).toBe(false);
		const failed = await ai.ask({ profile: 'other', request });

		expect(failed.isError).toBe(true);
		expect(failed.text).toContain('Profile other: Could not use NiFi');
		expect(failed.text).not.toContain('another+password');
		expect(nifi.requests.filter(entry => entry.path === '/access/token')).toHaveLength(2);
	});

	it('shares a pending profile sign-in across concurrent calls', async () => {
		const { ai, nifi } = await setUp(true);

		nifi.fail({ path: /^\/access\/token$/, delayMs: 30 });
		const answers = await Promise.all([ai.ask(input), ai.ask(input)]);

		expect(answers.map(answer => answer.isError)).toEqual([false, false]);
		expect(nifi.logins).toBe(1);
	});

	it.each([false, true])('refuses a change the model was not offered (read-only: %s)', async readOnly => {
		const { ai, nifi, vllm } = await setUp(true, readOnly);
		const create = lookUp({ name: 'create_group', arguments: { name: 'Archive' } });

		vllm.script(create, create);
		const answer = await ai.ask({ ...input, request: 'Create a group Archive', allow_changes: readOnly });

		expect(toolsOffered(vllm.requests[0])).not.toContain('create_group');
		expect(answer.text).toContain('there is no tool called “create_group”');
		expect(nifi.changes).toEqual([]);
	});

	it('does not count the profile name as a target of a change', async () => {
		const { ai, vllm } = await setUp();
		const create = lookUp({ name: 'create_group', arguments: { name: 'prod' } });

		vllm.script(create, create, create, create);
		const refused = await ai.ask({ ...input, request: 'Create a group', allow_changes: true });

		expect(refused.text).toContain('the request does not name');
		expect(refused.text).toContain('Nothing was changed in NiFi.');
		const allowed = await ai.ask({ ...input, request: 'Create a group prod', allow_changes: true });

		expect(allowed.text).toContain('Changes made in NiFi:\n- Created process group “prod”');
	});

	it('lists the names for an unknown profile and asks for a destination when neither is given', async () => {
		const { ai, nifi } = await setUp();

		expect(await ai.ask({ profile: 'constructor', request })).toEqual({ isError: true, text: expect.stringContaining('prod, other') });
		expect(await ai.ask({ request })).toEqual({ isError: true, text: expect.stringContaining('profile name or the address') });
		expect(nifi.requests).toEqual([]);
	});

	it.each([false, true])('refuses any part of an explicit login alongside a profile (required: %s)', async required => {
		const { ai, nifi, vllm } = await setUp(required);

		for (const extra of [{ nifi: nifi.url }, { user: '' }, { password: '' }, { password: 'should-not-appear' }]) {
			const answer = await ai.ask({ ...input, ...extra });

			expect(answer.isError).toBe(true);
			expect(answer.text).toContain('leave out nifi, user and password');
			expect(answer.text).not.toContain('should-not-appear');
		}

		expect(nifi.requests).toEqual([]);
		expect(vllm.calls).toEqual([]);
	});

	it('refuses unknown fields even for an explicit login when profiles are configured', async () => {
		const { ai, nifi } = await setUp();
		const answer = await ai.ask({ nifi: nifi.url, user: LOGIN.username, password: LOGIN.password, request, junk: true });

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain('junk');
		expect(nifi.requests).toEqual([]);
	});

	it('names the choices when a required profile is missing or blank', async () => {
		const { ai, nifi, vllm } = await setUp(true);

		for (const args of [{ request }, { request, profile: '  ' }]) {
			const answer = await ai.ask(args);

			expect(answer.isError).toBe(true);
			expect(answer.text).toContain('Give a profile name. Choose one of: prod, other.');
		}

		expect(nifi.requests).toEqual([]);
		expect(vllm.calls).toEqual([]);
	});

	it('refuses the old form of a call when a profile is required', async () => {
		const { ai, nifi } = await setUp(true);
		const answer = await ai.ask({ nifi: nifi.url, user: LOGIN.username, password: LOGIN.password, request });

		expect(answer.isError).toBe(true);
		expect(answer.text).toContain('Give a profile name. Choose one of: prod, other.');
		expect(answer.text).toContain('leave out nifi, user and password');
		expect(answer.text).not.toContain(LOGIN.password);
		expect(nifi.requests).toEqual([]);
	});

	it('does not start signing in for a cancelled call', async () => {
		const { ai, vllm } = await setUp();
		const open = vi.spyOn(ai.services.connections, 'open').mockImplementation(() => new Promise(() => {}));
		const answer = await answerCall(ai.services, { ...input, allow_changes: true }, {
			signal: AbortSignal.abort(), requestId: 1,
			sendNotification: async () => {},
			sendRequest: async () => { throw new Error('Unexpected request'); },
		});

		expect(answer.isError).toBe(true);
		expect(answer.content[0]).toMatchObject({ text: expect.stringContaining('Profile prod: The request was cancelled.') });
		expect(open).not.toHaveBeenCalled();
		expect(vllm.calls).toEqual([]);
	});

	it('protects a failed analysis when the same user reads it with a new password', async () => {
		const { ai, nifi, vllm } = await setUp();

		await ai.ask(input);
		// The cached client still works, but the analysis thread has to sign in again.
		nifi.fail({ path: /^\/access\/token$/, status: 403, body: `Repeated ${LOGIN.password}`, times: 1 });
		const analyze = lookUp({ name: 'analyze' });
		const read = lookUp({ name: 'analysis_result' });

		vllm.script(analyze, analyze, read, read, read, read);
		expect((await ai.ask(input)).text).toContain('The analysis failed');
		nifi.changePassword('another+password');

		for (const login of [{ profile: 'other' }, { nifi: nifi.url, user: LOGIN.username, password: 'another+password' }]) {
			const answer = await ai.ask({ ...login, request });

			expect(answer.text).toContain('The analysis failed');
			expect(answer.text).not.toContain(LOGIN.password);
		}

		expect(JSON.stringify(vllm.calls)).not.toContain(LOGIN.password);
	});

	it('keeps even a clipped sign-in form out of a profile error', async () => {
		const { ai, nifi, vllm } = await setUp();

		nifi.fail({ path: /^\/access\/token$/, status: 403, body: `${'x'.repeat(960)} username=admin&password=${LOGIN.password}` });
		const failed = await ai.ask(input);

		expect(failed.isError).toBe(true);
		expect(failed.text).not.toContain('test-only');
		expect(failed.text).toContain('HTTP 403');
		expect(vllm.calls).toEqual([]);
	});

	it('masks a clipped sign-in form during token renewal', async () => {
		const { ai, nifi, vllm } = await setUp();

		expect((await ai.ask(input)).isError).toBe(false);
		nifi.expireTokens();
		nifi.fail({ path: /^\/access\/token$/, status: 403, body: `${'x'.repeat(960)} username=admin&password=${LOGIN.password}` });
		const find = lookUp({ name: 'find', arguments: { text: 'Orders' } });

		vllm.script(find, find);
		const answer = await ai.ask(input);

		expect(nifi.count('POST', /^\/access\/token$/)).toBe(2);
		expect(answer.text).toContain('password=***');
		expect(answer.text).not.toContain('test-only');
		expect(JSON.stringify(vllm.calls)).not.toContain('test-only');
	});

	it('masks an error from NiFi before the internal model sees it', async () => {
		const { ai, nifi, vllm } = await setUp();

		nifi.fail({ path: /^\/flow\/status$/, status: 403, body: `Repeated ${LOGIN.password}` });
		vllm.script(lookUp({ name: 'overview' }), lookUp({ name: 'overview' }));
		expect((await ai.ask(input)).text).toContain('Repeated ***');
		expect(JSON.stringify(vllm.calls)).not.toContain(LOGIN.password);
	});

	it('masks JSON, URL and form spellings of a password in tool results, replies and errors', async () => {
		const password = String.raw`pa"ss\word with spaces`;
		const { ai, nifi, vllm } = await setUp(true, false, password);
		const echoed = [JSON.stringify({ password }), encodeURIComponent(password), new URLSearchParams({ value: password }).toString(), password].join(' ');
		const masked = '{"password":"***"} *** value=*** ***';

		nifi.fail({ path: /^\/flow\/status$/, status: 403, body: echoed });
		vllm.script(lookUp({ name: 'overview' }), lookUp({ name: 'overview' }), { text: echoed });
		expect((await ai.ask(input)).text).toContain(masked);
		expect(vllm.requests[1]?.messages.at(-1)?.content).toContain(masked);
		expect((await ai.ask(input)).text).toContain(masked);
		vi.spyOn(ai.services.connections, 'open').mockRejectedValueOnce(new NiFiError('server', echoed));
		expect((await ai.ask(input)).text).toContain(masked);
	});

	it('logs the masked stack and cause of sign-in and model failures', async () => {
		const { ai } = await setUp();
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const cause = new Error(`inner ${LOGIN.password}`);
		const error = Object.assign(new TypeError(`outer ${LOGIN.password}`, { cause }), { headers: 'private headers' });

		vi.spyOn(ai.services.connections, 'open').mockRejectedValueOnce(error);
		vi.spyOn(ai.services.llm, 'chat').mockRejectedValueOnce(error);

		for (const message of ['Signing in to NiFi failed:', 'The nifi tool failed:']) {
			const answer = await ai.ask(input);

			expect(answer.isError).toBe(true);
			expect(answer.text).not.toContain('outer');
			expect(logged).toHaveBeenLastCalledWith(message, expect.stringMatching(/TypeError: outer \*{3}.*at .*Error: inner \*{3}/s));
			const details = logged.mock.calls.at(-1)?.[1];

			expect(details).not.toContain(LOGIN.password);
			expect(details).not.toContain('private headers');
		}
	});

	it('masks a password even if a reply, a sign-in error or a bug repeats it', async () => {
		const { ai, vllm } = await setUp();
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const echoed = `Repeated ${LOGIN.password}`;

		vllm.script({ text: echoed });
		expect((await ai.ask(input)).text).toContain('Repeated ***');
		const open = vi.spyOn(ai.services.connections, 'open');

		open.mockRejectedValueOnce(new NiFiError('server', echoed));
		const failed = await ai.ask(input);

		expect(failed.text).toContain('Repeated ***');
		expect(failed.text).not.toContain(LOGIN.password);
		open.mockRejectedValueOnce(new Error(echoed));
		expect((await ai.ask(input)).text).not.toContain(LOGIN.password);
		open.mockRejectedValueOnce(new NiFiError('server', 'password=another%2Bpassword'));
		expect((await ai.ask({ profile: 'other', request })).text).toContain('password=***');
		expect(logged).toHaveBeenCalledWith('Signing in to NiFi failed:', expect.stringContaining('Error: Repeated ***'));
	});
});
