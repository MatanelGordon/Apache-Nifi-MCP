import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RESERVED_FIELDS } from '../../src/agent/decision-request.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { APP_VERSION, loadConfig, PROJECT_ROOT, SETTING_NAMES } from '../../src/config.js';

const VLLM_URL = 'http://vllm:8000/v1';
const TOKEN = 'a-test-token-of-length';
const problem = (env: NodeJS.ProcessEnv): string => {
	try {
		loadConfig(env);
	} catch (error) {
		return (error as Error).message;
	}

	return 'no problem';
};

describe('the settings', () => {
	it('have safe defaults: only this computer, no changes without the caller asking, next to the port of the analyzer', () => {
		expect(loadConfig({ VLLM_URL })).toMatchObject({
			port: 3001, host: '127.0.0.1', trustProxy: false,
			nifi: { verifyTls: false, caFile: undefined },
			vllm: { url: VLLM_URL, token: undefined, model: undefined, decisions: { maxTokens: 1024, body: {} } },
			agent: { maxSteps: 30, contextTokens: 16_384, timeoutMs: 600_000 },
			mcp: { authToken: undefined, readOnly: false, requireProfiles: false, allowProfilesWithoutToken: false, requirePlan: false, planTtlMs: 900_000, plansPerUser: 20, changeScope: 'named', decision: undefined },
		});
	});

	it('switch the decision layer on with three rounds, or as many as they say', () => {
		const decision = (env: NodeJS.ProcessEnv) => loadConfig({ VLLM_URL, ...env }).mcp.decision;

		expect(decision({ MCP_DECISION_LAYER: 'on' })).toEqual({ maxRounds: 3 });
		expect(decision({ MCP_DECISION_LAYER: 'on', MCP_DECISION_MAX_ROUNDS: '1' })).toEqual({ maxRounds: 1 });
		expect(decision({ MCP_DECISION_LAYER: 'on', MCP_DECISION_MAX_ROUNDS: '10' })).toEqual({ maxRounds: 10 });
		expect(decision({ MCP_DECISION_LAYER: 'off', MCP_DECISION_MAX_ROUNDS: '5' })).toBeUndefined();
	});

	it('say how the decision layer asks', () => {
		const decisions = (env: NodeJS.ProcessEnv) => loadConfig({ VLLM_URL, ...env }).vllm.decisions;

		expect(decisions({ MCP_DECISION_MAX_TOKENS: '16' }).maxTokens).toBe(16);
		expect(decisions({ MCP_DECISION_MAX_TOKENS: '8192' }).maxTokens).toBe(8192);

		for (const body of [{ think: false }, { chat_template_kwargs: { thinking: false } }, { reasoning: { effort: 'none' } }, {}]) {
			expect(decisions({ MCP_DECISION_REQUEST_BODY: JSON.stringify(body) }).body).toEqual(body);
		}
	});

	it('are those of the analyzer and its own', () => {
		expect(loadConfig({
			VLLM_URL, VLLM_TOKEN: 'vllm-key', VLLM_MODEL: 'Qwen/Qwen3-32B',
			AGENT_MAX_STEPS: '12', AGENT_CONTEXT_TOKENS: '8192', AGENT_TIMEOUT_SECONDS: '90.5',
			MCP_AUTH_TOKEN: TOKEN, MCP_READ_ONLY: '1', MCP_REQUIRE_PLAN: 'yes', MCP_PLAN_TTL_MINUTES: '2', MCP_PLANS_PER_USER: '100', MCP_CHANGE_SCOPE: 'any', PORT: '8088', HOST: '0.0.0.0', TRUST_PROXY: 'true',
		})).toMatchObject({
			port: 8088, host: '0.0.0.0', trustProxy: true,
			vllm: { url: VLLM_URL, token: 'vllm-key', model: 'Qwen/Qwen3-32B' },
			agent: { maxSteps: 12, contextTokens: 8192, timeoutMs: 90_500 },
			mcp: { authToken: TOKEN, readOnly: true, requirePlan: true, planTtlMs: 120_000, plansPerUser: 100, changeScope: 'any' },
		});
	});

	it.each([
		['https://nifi-mcp.example.com', 'https://nifi-mcp.example.com'],
		['https://nifi-mcp.example.com/', 'https://nifi-mcp.example.com'],
		['https://Example.com:443/tools/nifi//', 'https://example.com/tools/nifi'],
		['http://[::1]:8080', 'http://[::1]:8080'],
		// Whatever ends up in an answer stays one address on one line.
		['https://example.com/a b\n"<i>', 'https://example.com/a%20b%22%3Ci%3E'],
	])('take the public address %j', (given, publicUrl) => {
		expect(loadConfig({ VLLM_URL, MCP_PUBLIC_URL: given }).publicUrl).toBe(publicUrl);
	});

	it('have no public address unless it is set', () => {
		expect(loadConfig({ VLLM_URL }).publicUrl).toBeUndefined();
	});

	it('do not print the login in a refused public address', () => {
		expect(problem({ VLLM_URL, MCP_PUBLIC_URL: 'https://ada:do-not-print@nifi-mcp.example.com' })).not.toContain('do-not-print');
	});

	it('need the address of vLLM', () => {
		expect(problem({})).toBe('Invalid settings:\n  VLLM_URL: is required: the address of the OpenAI-compatible API of vLLM, such as http://vllm:8000/v1');
	});

	it.each([
		['VLLM_URL', 'vllm:8000', 'must be an http:// or https:// address'],
		['VLLM_URL', 'ftp://vllm/v1', 'must be an http:// or https:// address'],
		['VLLM_URL', 'http://user:secret@vllm:8000/v1', 'must not contain a login. Put the token into VLLM_TOKEN.'],
		['AGENT_MAX_STEPS', '0', ''],
		['AGENT_MAX_STEPS', '2.5', ''],
		['AGENT_CONTEXT_TOKENS', '0', ''],
		['AGENT_CONTEXT_TOKENS', '10', 'must be at least 4096'],
		['AGENT_CONTEXT_TOKENS', '4095', 'must be at least 4096'],
		['AGENT_CONTEXT_TOKENS', '2.5', ''],
		['AGENT_TIMEOUT_SECONDS', '-1', ''],
		['MCP_AUTH_TOKEN', 'short', 'must have at least 16 characters'],
		['MCP_READ_ONLY', 'ture', ''],
		['MCP_REQUIRE_PROFILES', 'sometimes', ''],
		['MCP_ALLOW_PROFILES_WITHOUT_TOKEN', 'sometimes', ''],
		['MCP_REQUIRE_PLAN', 'sometimes', ''],
		['MCP_PLAN_TTL_MINUTES', '0', ''],
		['MCP_PLAN_TTL_MINUTES', '1441', ''],
		['MCP_PLANS_PER_USER', '0', ''],
		['MCP_PLANS_PER_USER', '1.5', ''],
		['MCP_PLANS_PER_USER', 'many', ''],
		['MCP_PLANS_PER_USER', '101', 'must not exceed the limit of 100 plans per process'],
		['MCP_CHANGE_SCOPE', 'everything', String.raw`must be named \(the model changes only what the request names\) or any`],
		['MCP_DECISION_LAYER', 'maybe', ''],
		['MCP_DECISION_MAX_ROUNDS', '0', ''],
		['MCP_DECISION_MAX_ROUNDS', '11', ''],
		['MCP_DECISION_MAX_ROUNDS', '2.5', ''],
		['MCP_DECISION_MAX_TOKENS', '15', ''],
		['MCP_DECISION_MAX_TOKENS', '8193', ''],
		...['think: false', '[1]', '"think"', 'null', '5'].map(body => ['MCP_DECISION_REQUEST_BODY', body, 'must be a JSON object, such as']),
		...RESERVED_FIELDS.map(field => ['MCP_DECISION_REQUEST_BODY', `{"think":false,"${field}":true}`, `must not contain ${field}.`]),
		...['nifi-mcp.example.com', 'ftp://nifi-mcp.example.com', 'data:text/html,hello', 'file:///etc/passwd', '//evil.example', 'https://'].map(url => ['MCP_PUBLIC_URL', url, 'must be an http:// or https:// address, such as https://nifi-mcp.example.com']),
		['MCP_PUBLIC_URL', 'https://user:secret@nifi-mcp.example.com', 'must not contain a login'],
		['MCP_PUBLIC_URL', 'https://secret@nifi-mcp.example.com', 'must not contain a login'],
		...['?to=https://evil.example', '#top', '?', '#'].map(end => ['MCP_PUBLIC_URL', `https://nifi-mcp.example.com/${end}`, 'must not contain a query or a fragment']),
		['PORT', '70000', ''],
		['NIFI_VERIFY_TLS', 'maybe', ''],
	])('are refused with the name of the wrong one (%s=%s)', (name, value, message) => {
		expect(problem({ VLLM_URL, [name]: value })).toMatch(new RegExp(`^Invalid settings:\n  ${name}: ${message.replaceAll('.', String.raw`\.`)}`));
	});

	it('refuse the token of earlier versions, instead of leaving the server open', () => {
		const said = problem({ VLLM_URL, MCP_TOKEN: 'something-long-enough' });

		expect(said).toBe('Invalid settings:\n  MCP_TOKEN: is no longer used. Set MCP_AUTH_TOKEN instead.');
	});

	it('ignore legacy NiFi login settings when no profiles are configured', () => {
		expect(loadConfig({ VLLM_URL, NIFI_URL: 'not even an address', NIFI_USERNAME: 'admin', NIFI_PASSWORD: 'x' })).toEqual(loadConfig({ VLLM_URL }));
	});

	// Docker Compose passes a variable that is not set as empty text.
	it.each(['PORT', 'VLLM_TOKEN', 'VLLM_MODEL', 'AGENT_MAX_STEPS', 'AGENT_CONTEXT_TOKENS', 'MCP_AUTH_TOKEN', 'MCP_READ_ONLY', 'MCP_REQUIRE_PROFILES', 'MCP_ALLOW_PROFILES_WITHOUT_TOKEN', 'NIFI_PROFILES_FILE', 'MCP_REQUIRE_PLAN', 'MCP_PLAN_TTL_MINUTES', 'MCP_PLANS_PER_USER', 'MCP_PUBLIC_URL', 'MCP_CHANGE_SCOPE', 'MCP_DECISION_LAYER', 'MCP_DECISION_MAX_ROUNDS', 'MCP_DECISION_MAX_TOKENS', 'MCP_DECISION_REQUEST_BODY', 'MCP_TOKEN'])('take an empty %s as not set', name => {
		expect(loadConfig({ VLLM_URL, [name]: ' ' })).toEqual(loadConfig({ VLLM_URL }));
	});

	it('can all be set with Docker Compose, except those the image sets itself', () => {
		const compose = readFileSync(path.join(PROJECT_ROOT, 'docker-compose.yml'), 'utf8');
		const dockerfile = readFileSync(path.join(PROJECT_ROOT, 'Dockerfile'), 'utf8');
		const setByImage = ['PORT', 'HOST', 'DATA_DIR'];

		expect(setByImage.every(name => dockerfile.includes(` ${name}=`))).toBe(true);
		expect(SETTING_NAMES.filter(name => !setByImage.includes(name) && !compose.includes(`${name}: \${${name}:-`))).toEqual([]);
		expect(SETTING_NAMES).toEqual(expect.arrayContaining(['VLLM_URL', 'MCP_AUTH_TOKEN', 'MCP_READ_ONLY', 'MCP_ALLOW_PROFILES_WITHOUT_TOKEN']));
	});

	it('publish the port in Docker Compose to this computer only', () => {
		const compose = readFileSync(path.join(PROJECT_ROOT, 'docker-compose.yml'), 'utf8');

		// oxlint-disable-next-line eslint/no-template-curly-in-string -- This assertion checks the literal Docker Compose variable expression.
		expect(compose).toContain('- "127.0.0.1:${NIFI_MCP_PORT:-3001}:3001"');
	});

	it('name the published port of Docker Compose in the preview address, unless there is a public one', () => {
		const compose = readFileSync(path.join(PROJECT_ROOT, 'docker-compose.yml'), 'utf8');

		// oxlint-disable-next-line eslint/no-template-curly-in-string -- This assertion checks the literal Docker Compose variable expression.
		expect(compose).toContain('MCP_PUBLIC_URL: ${MCP_PUBLIC_URL:-http://127.0.0.1:${NIFI_MCP_PORT:-3001}}');
	});

	it('document the stricter tool input when profiles are configured', () => {
		const readme = readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');

		expect(readme).toMatch(/With profiles configured, .*unknown fields.*explicit login/);
	});

	it('document verified HTTPS and how to reload secrets in the Compose example', () => {
		const readme = readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
		const section = readme.split('## Named NiFi profiles')[1]?.split('## Settings')[0] ?? '';
		const json = section.split('```json')[1]?.split('```')[0] ?? '';
		const { profiles } = JSON.parse(json) as { profiles: Record<string, { url: string }> };

		expect(Object.keys(profiles).length).toBeGreaterThan(0);

		for (const { url } of Object.values(profiles)) expect(new URL(url).protocol).toBe('https:');

		expect(section).toContain('MCP_AUTH_TOKEN: ${MCP_AUTH_TOKEN:?');
		expect(section).toContain('NIFI_VERIFY_TLS: "true"');
		expect(section).toContain('docker compose up -d --force-recreate');
	});

	it('know this program, not the analyzer inside it', () => {
		expect(existsSync(path.join(PROJECT_ROOT, 'nifi-analyzer'))).toBe(true);
		expect(APP_VERSION).toBe(JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version);
	});
});

describe('NiFi profiles at startup', () => {
	const resources = useResources();
	const login = { url: 'https://nifi:8443', username: 'operator' };

	function settings(contents: unknown) {
		const NIFI_PROFILES_FILE = path.join(resources.tempDir(), 'profiles.json');

		writeFileSync(NIFI_PROFILES_FILE, typeof contents === 'string' ? contents : JSON.stringify(contents));

		return { VLLM_URL, NIFI_PROFILES_FILE };
	}

	it('read the named variable and the secret file once, keeping spaces in passwords', () => {
		const passwordFile = path.join(resources.tempDir(), 'password');

		writeFileSync(passwordFile, ' a fake secret \r\n');
		const env = settings({ profiles: {
			prod: { ...login, passwordEnv: 'PROD_PASSWORD', label: 'Production' },
			test: { ...login, passwordFile },
		} });
		const config = loadConfig({ ...env, PROD_PASSWORD: 'another secret', MCP_REQUIRE_PROFILES: 'yes' });

		writeFileSync(passwordFile, 'changed password');
		expect(config.mcp.requireProfiles).toBe(true);
		expect(config.profiles.get('prod')).toEqual({ label: 'Production', login: { ...login, password: 'another secret' } });
		expect(config.profiles.get('test')?.login.password).toBe(' a fake secret ');
	});

	it.each([
		['two lines', 'do-not-print\nsecond'],
		['a carriage return', 'do-not-print\r'],
		['two final line breaks', 'do-not-print\r\n\r\n'],
		['only spaces', ' '.repeat(12)],
		['more than 5000 characters', 'do-not-print'.padEnd(5001, 'x')],
	])('reject a password with %s from either source without printing it', (_, password) => {
		const passwordFile = path.join(resources.tempDir(), 'password');

		writeFileSync(passwordFile, password);

		for (const source of [{ passwordFile }, { passwordEnv: 'SECRET' }]) {
			const env = settings({ profiles: { prod: { ...login, ...source } } });
			const message = problem({ ...env, SECRET: password });

			expect(message).toContain('NIFI_PROFILES_FILE profiles.prod');
			expect(message).toContain(source.passwordFile ?? 'SECRET');
			expect(message).toContain('5000');
			expect(message).not.toContain('do-not-print');
		}
	});

	it('refuse 11 characters without quoting the password or its length, and accept 12', () => {
		const passwordFile = path.join(resources.tempDir(), 'password');
		const short = 'fake-secret';

		for (const source of [{ passwordFile }, { passwordEnv: 'SECRET' }]) {
			const env = settings({ profiles: { prod: { ...login, ...source } } });

			writeFileSync(passwordFile, `${short}\r\n`);
			const message = problem({ ...env, SECRET: short });

			expect(message).toContain('NIFI_PROFILES_FILE profiles.prod');
			expect(message).toContain('shorter than 12 characters');
			expect(message).not.toContain(short);
			expect(message).not.toContain('11');

			const password = `${short}!`;

			writeFileSync(passwordFile, `${password}\r\n`);
			expect(loadConfig({ ...env, SECRET: password }).profiles.get('prod')?.login.password).toBe(password);
		}
	});

	it('accept a 5000-character password with one final newline only in a file', () => {
		const passwordFile = path.join(resources.tempDir(), 'password');
		const password = 'x'.repeat(5000);

		writeFileSync(passwordFile, `${password}\n`);
		expect(loadConfig(settings({ profiles: { prod: { ...login, passwordFile } } })).profiles.get('prod')?.login.password).toBe(password);
		const env = settings({ profiles: { prod: { ...login, passwordEnv: 'SECRET' } } });

		expect(problem({ ...env, SECRET: `${password}\n` })).toContain('profiles.prod');
	});

	it('refuse to start without any profiles when they are required', () => {
		expect(problem({ VLLM_URL, MCP_REQUIRE_PROFILES: 'true' })).toMatch(/MCP_REQUIRE_PROFILES.*NIFI_PROFILES_FILE/);
		expect(problem(settings({ profiles: {} }))).toContain('at least one profile');
	});

	it.each(['__proto__', 'prod\u202Etest', 'dev\u2028prod', 'prod\u001B[0m'])('reject an unsafe profile name (%s) without printing it', name => {
		const entry = { ...login, passwordEnv: 'SECRET' };
		const message = problem({ ...settings({ profiles: { safe: entry, [name]: entry } }), SECRET: 'test-password' });

		expect(message).toContain('profile name');
		expect(message).not.toContain(name);
	});

	it.each(['a, b (x)', 'prod(test)', 'a'.repeat(65), '.hidden'])('explain the allowed profile names without quoting %s', name => {
		const entry = { ...login, passwordEnv: 'SECRET' };
		const message = problem({ ...settings({ profiles: { [name]: entry } }), SECRET: 'test-password' });

		expect(message).toContain('profile name');
		expect(message).toContain('1 to 64');
		expect(message).not.toContain(name);
	});

	it('accept a 64-character name and a 100-character label but refuse a longer label', () => {
		const name = 'Prod.1_-'.repeat(8);
		const label = 'x'.repeat(100);
		const env = (value: string) => ({ ...settings({ profiles: { [name]: { ...login, passwordEnv: 'SECRET', label: value } } }), SECRET: 'test-password' });

		expect(loadConfig(env(label)).profiles.get(name)?.label).toBe(label);
		expect(problem(env(`${label}x`))).toContain(`profiles.${name}.label`);
	});

	it('reject a label that inserts a new line in the tool description', () => {
		const env = settings({ profiles: { prod: { ...login, label: 'Orders\nOther instructions', passwordEnv: 'SECRET' } } });

		expect(problem({ ...env, SECRET: 'test-password' })).toContain('profiles.prod.label');
	});

	it.each([
		String.raw`{"profiles":{"prod":{},"pr\u006fd":{"url":"https://nifi","username":"user","passwordEnv":"SECRET"}}}`,
		'{"profiles":{"prod":{"url":"https://first","url":"https://second","username":"user","passwordEnv":"SECRET"}}}',
		'{"profiles":{},"profiles":{"prod":{"url":"https://nifi","username":"user","passwordEnv":"SECRET"}}}',
	])('refuse duplicate keys before resolving any passwords (%s)', json => {
		const message = problem(settings(json));

		expect(message).toContain('duplicate');
		expect(message).not.toContain('SECRET');
	});

	it('allow repeated fields in separate profiles and punctuation inside strings', () => {
		const entry = { ...login, passwordEnv: 'SECRET', label: 'Orders "url": { }' };
		const env = settings({ profiles: { primary: entry, backup: entry } });

		expect(loadConfig({ ...env, SECRET: 'test-password' }).profiles.size).toBe(2);
	});

	it('explain an unreadable or broken file without quoting its contents', () => {
		expect(problem({ VLLM_URL, NIFI_PROFILES_FILE: 'missing.json' })).toContain('NIFI_PROFILES_FILE: cannot read missing.json');
		const message = problem(settings('{"password": "do-not-print",}'));

		expect(message).toContain('NIFI_PROFILES_FILE: expected a JSON file');
		expect(message).not.toContain('do-not-print');
	});

	it.each([
		[{ passwordEnv: 'UNSET' }, 'UNSET is missing or empty'],
		[{ passwordFile: 'missing.secret' }, 'cannot read missing.secret'],
		[{ password: 'do-not-print' }, 'Never put a password here'],
		[{ passwordEnv: 'SECRET', password: 'do-not-print' }, 'Never put a password here'],
		[{ passwordEnv: 'SECRET', passwordFile: 'file' }, 'exactly one'],
		[{}, 'exactly one'],
		[{ url: 'do-not-print', passwordEnv: 'SECRET' }, 'http:// or https://'],
		[{ url: 'https://name:do-not-print@nifi', passwordEnv: 'SECRET' }, 'must not contain a login'],
	])('refuse a bad profile (%s) without printing its password', (fields, reason) => {
		const message = problem(settings({ profiles: { prod: { ...login, ...fields } } }));

		expect(message).toContain('NIFI_PROFILES_FILE profiles.prod');
		expect(message).toContain(reason);
		expect(message).not.toContain('do-not-print');
	});
});
