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
			vllm: { url: VLLM_URL, token: undefined, model: undefined, decisions: { maxTokens: 1024, body: {} }, extraHeaders: {}, extraBody: {} },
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
	it.each(['PORT', 'VLLM_TOKEN', 'VLLM_MODEL', 'AGENT_MAX_STEPS', 'AGENT_CONTEXT_TOKENS', 'MCP_AUTH_TOKEN', 'MCP_READ_ONLY', 'MCP_REQUIRE_PROFILES', 'MCP_ALLOW_PROFILES_WITHOUT_TOKEN', 'NIFI_PROFILES_FILE', 'MCP_REQUIRE_PLAN', 'MCP_PLAN_TTL_MINUTES', 'MCP_PLANS_PER_USER', 'MCP_CHANGE_SCOPE', 'MCP_DECISION_LAYER', 'MCP_DECISION_MAX_ROUNDS', 'MCP_DECISION_MAX_TOKENS', 'MCP_DECISION_REQUEST_BODY', 'VLLM_EXTRA_HEADERS', 'VLLM_EXTRA_BODY', 'MCP_TOKEN'])('take an empty %s as not set', name => {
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

describe('what the operator adds to requests to the model server', () => {
	const vllm = (env: NodeJS.ProcessEnv) => loadConfig({ VLLM_URL, ...env }).vllm;
	const headers = (value: unknown) => problem({ VLLM_URL, VLLM_EXTRA_HEADERS: typeof value === 'string' ? value : JSON.stringify(value) });
	const body = (value: unknown) => problem({ VLLM_URL, VLLM_EXTRA_BODY: typeof value === 'string' ? value : JSON.stringify(value) });
	const nested = (levels: number): unknown => levels === 0 ? 1 : { deeper: nested(levels - 1) };
	const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`x-${i}`, 'v']));

	it('is read as headers and fields', () => {
		const extraHeaders = { 'X-Tenant': 'team a', 'x-route': 'blue/1;q=2\tz', 'proxy-authorization': 'Basic ZHVtbXk=' };
		const extraBody = { chat_template_kwargs: { enable_thinking: false }, stop: ['###'], seed: 7, flag: true, none: null };

		expect(vllm({ VLLM_EXTRA_HEADERS: JSON.stringify(extraHeaders), VLLM_EXTRA_BODY: JSON.stringify(extraBody) })).toMatchObject({ extraHeaders, extraBody });
		expect(vllm({ VLLM_EXTRA_HEADERS: '{}', VLLM_EXTRA_BODY: '{}' })).toMatchObject({ extraHeaders: {}, extraBody: {} });
	});

	it.each(['x-tenant: a', '["x"]', '"x"', 'null', '5', '{"x":'])('refuses headers that are no JSON object (%s)', value => {
		expect(headers(value)).toBe('Invalid settings:\n  VLLM_EXTRA_HEADERS: must be a JSON object of header names and text values, such as {"x-tenant":"team-a"}');
	});

	it.each(['think: false', '[1]', '"think"', 'null', '5', '{"x":'])('refuses a body that is no JSON object (%s)', value => {
		expect(body(value)).toBe('Invalid settings:\n  VLLM_EXTRA_BODY: must be a JSON object, such as {"chat_template_kwargs":{"enable_thinking":false}}');
	});

	it.each(['Authorization', 'content-length', 'HOST', 'Content-Type', 'Content-Encoding', 'accept', 'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect'])('refuses the header %s, which the server manages', name => {
		const said = headers({ [name]: 'do-not-print' });

		expect(said).toBe(`Invalid settings:\n  VLLM_EXTRA_HEADERS: must not contain ${name.toLowerCase()}. The server sets it itself. For a bearer token set VLLM_TOKEN.`);
	});

	it.each([
		['a line break in a value', { 'x-a': 'do-not-print\r\nx-b: 1' }],
		['a line feed at the end of a value', { 'x-a': 'do-not-print\n' }],
		['a NUL in a value', { 'x-a': 'do-not-print\u0000' }],
		['a value that is not ASCII', { 'x-a': 'do-not-print é' }],
		['an empty value', { 'x-a': '' }],
		['a value with a space in front', { 'x-a': ' do-not-print' }],
		['a value with a space at the end', { 'x-a': 'do-not-print ' }],
		['a value that is too long', { 'x-a': 'do-not-print'.padEnd(4097, 'x') }],
		['a number', { 'x-a': 5 }],
		['an object', { 'x-a': { deeper: 'do-not-print' } }],
	])('refuses %s without printing it', (_, value) => {
		expect(headers({ 'x-first': 'fine', ...value })).toBe('Invalid settings:\n  VLLM_EXTRA_HEADERS: header 2: the value must be 1 to 4096 printable ASCII characters, with no line break and no space at either end');
	});

	it.each(['', 'x tenant', 'x-a:', 'x-a\r\nx-b', 'x-é', 'x'.repeat(129), '__proto__', 'constructor', 'prototype'])('refuses a header name that is none (%s) without printing it', name => {
		const said = headers(`{${JSON.stringify(name)}:"v"}`);

		expect(said).toBe('Invalid settings:\n  VLLM_EXTRA_HEADERS: header 1: the name must be 1 to 128 characters of those HTTP allows in a header name, and not __proto__, constructor or prototype');
	});

	it('takes a header name of 128 characters and a value of 4096', () => {
		expect(headers({ ['x'.repeat(128)]: 'v'.repeat(4096), 'x-one': 'v' })).toBe('no problem');
	});

	it('refuses one header under two spellings, and too many headers', () => {
		expect(headers({ 'x-a': '1', 'X-A': '2' })).toContain('header 2: the same name was already given. Upper and lower case do not count.');
		expect(headers(many(32))).toBe('no problem');
		expect(headers(many(33))).toContain('VLLM_EXTRA_HEADERS: must have at most 32 headers');
		expect(headers(`{"x-a":"v"}${' '.repeat(16_384)}`)).toContain('VLLM_EXTRA_HEADERS: must be at most 16384 characters');
	});

	it.each([
		'{"x-a":"do-not-print","x-a":"2"}',
		'{"x-a":"1","x-b":"2","x-a":"do-not-print"}',
		String.raw`{"x-a":"1","\u0078-a":"do-not-print"}`,
	])('refuses a header given twice with one spelling, of which JSON would drop one (%s)', value => {
		expect(headers(value)).toBe('Invalid settings:\n  VLLM_EXTRA_HEADERS: must not give a name twice. Only the last value would be sent.');
	});

	it.each([
		'{"user":"do-not-print","user":"2"}',
		'{"a":{"b":1,"c":{},"b":"do-not-print"}}',
		'{"a":[1,{"do-not-print":1,"do-not-print":2}]}',
		String.raw`{"a":"x\\","a":"do-not-print"}`,
		String.raw`{"a\"b":1,"a\u0022b":2}`,
	])('refuses a body with a key twice in one object, at any depth (%s)', value => {
		expect(body(value)).toBe('Invalid settings:\n  VLLM_EXTRA_BODY: must not give a key twice in one object. Only the last value would be sent.');
	});

	it.each([
		'{"a":{"x":1},"b":{"x":1},"x":[{"x":1},{"x":2}]}',
		String.raw`{"a":"\"a\":1,\"a\":{","b":"}","c":["a","a",":"]}`,
		'{ "a" : 1 , "b" : [ "a" , { } ] , "A" : 2 }',
	])('takes a body in which no object has a key twice (%s)', value => {
		expect(body(value)).toBe('no problem');
	});

	it.each([
		'{"seed":12345678901234567890}',
		'{"seed":9007199254740992}',
		'{"a":[{"tenant":-9007199254740993}]}',
		'{"a":1e300}',
	])('refuses a whole number that would be sent as another one, without printing it (%s)', value => {
		expect(body(value)).toBe('Invalid settings:\n  VLLM_EXTRA_BODY: has a whole number beyond 9007199254740991 either way, which may not be sent exactly. Give it as text, if the model server takes that.');
	});

	it('takes the largest whole numbers that stay exact, fractions and long digits as text', () => {
		expect(body('{"a":9007199254740991,"b":-9007199254740991,"c":0.1,"d":"12345678901234567890"}')).toBe('no problem');
	});

	it.each([...RESERVED_FIELDS, 'temperature', 'response_format'])('refuses the field %s, which the server sets itself', field => {
		expect(body({ seed: 1, [field]: 'do-not-print' })).toBe(`Invalid settings:\n  VLLM_EXTRA_BODY: must not contain ${field}. The server sets that itself`);
	});

	it.each([
		'{"__proto__":{"polluted":true}}',
		'{"constructor":1}',
		'{"a":{"prototype":1}}',
		'{"a":[{"b":{"__proto__":1}}]}',
		String.raw`{"a":{"\u005f_proto__":1}}`,
	])('refuses a key that could change the objects of the program (%s)', value => {
		expect(body(value)).toBe('Invalid settings:\n  VLLM_EXTRA_BODY: must not contain the key __proto__, constructor or prototype, at any depth');
		expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
	});

	it('bounds the depth and the size of the body, and takes only numbers that JSON can send', () => {
		expect(body(nested(16))).toBe('no problem');
		expect(body(nested(17))).toContain('VLLM_EXTRA_BODY: must not be nested more than 16 levels deep');
		expect(body(`{"a":${'['.repeat(30_000)}${']'.repeat(30_000)}}`)).toContain('more than 16 levels');
		expect(body({ a: 'x'.repeat(65_536 - 8) })).toBe('no problem');
		expect(body({ a: 'x'.repeat(65_536) })).toContain('VLLM_EXTRA_BODY: must be at most 65536 characters');
		expect(body('{"a":1e999}')).toContain('VLLM_EXTRA_BODY: has a number that is too large to send');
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
		['passwordEnv', 'DummyLiteralPw123456', 'the variable named in passwordEnv is missing or empty'],
		['passwordFile', 'Dummy-Literal!Pw 123', 'cannot read the file named in passwordFile'],
	])('do not quote a password written by mistake into %s', (field, literal, reason) => {
		const message = problem(settings({ profiles: { prod: { ...login, [field]: literal } } }));

		expect(message).toContain('NIFI_PROFILES_FILE profiles.prod');
		expect(message).toContain(reason);
		expect(message).not.toContain(literal);
	});

	it.each(['dummy-password-\uD800', '\uDC00-dummy-password', 'dummy-\uDC00\uD800-password'])('refuse a password with half of a character without quoting it (%#)', password => {
		const entry = { ...login, passwordEnv: 'SECRET' };

		for (const env of [settings({ profiles: { prod: { ...login, password } } }), { ...settings({ profiles: { prod: entry } }), SECRET: password }]) {
			const message = problem(env);

			expect(message).toContain('NIFI_PROFILES_FILE profiles.prod');
			expect(message).toContain('unpaired surrogate');
			expect(message).not.toContain('dummy');
		}
	});

	it('accept a password with characters made of a surrogate pair', () => {
		const password = 'dummy-password-\u{1F511}';

		expect(loadConfig(settings({ profiles: { prod: { ...login, password } } })).profiles.get('prod')?.login.password).toBe(password);
	});

	it.each([
		[{ passwordEnv: 'UNSET' }, 'the variable named in passwordEnv is missing or empty'],
		[{ passwordFile: 'missing.secret' }, 'profiles.prod.passwordFile: cannot read the file named in passwordFile (ENOENT)'],
		[{ passwrd: 'do-not-print' }, 'unknown field'],
		[{ passwordEnv: 'SECRET', password: 'do-not-print' }, 'exactly one'],
		[{ passwordFile: 'file', password: 'do-not-print' }, 'exactly one'],
		[{ passwordEnv: 'SECRET', passwordFile: 'file' }, 'exactly one'],
		[{ passwordEnv: 'SECRET', passwordFile: 'file', password: 'do-not-print' }, 'exactly one'],
		[{ passwordEnv: 'SECRET', password: '' }, 'exactly one'],
		[{ password: '' }, 'password is missing or empty'],
		[{ password: 7_310_731_073_107 }, 'profiles.prod.password: must be a string'],
		[{ password: ['do-not-print'] }, 'profiles.prod.password: must be a string'],
		[{ password: { value: 'do-not-print' } }, 'profiles.prod.password: must be a string'],
		[{ password: null }, 'profiles.prod.password: must be a string'],
		[{}, 'exactly one'],
		[{ url: 'do-not-print', passwordEnv: 'SECRET' }, 'http:// or https://'],
		[{ url: 'https://name:do-not-print@nifi', passwordEnv: 'SECRET' }, 'must not contain a login'],
	])('refuse a bad profile (%s) without printing its password', (fields, reason) => {
		const message = problem(settings({ profiles: { prod: { ...login, ...fields } } }));

		expect(message).toContain('NIFI_PROFILES_FILE profiles.prod');
		expect(message).toContain(reason);
		expect(message).not.toContain('do-not-print');
		expect(message).not.toContain('7310731073107');
	});

	it('take a password written in the profile without any variable, next to the other two sources', () => {
		const passwordFile = path.join(resources.tempDir(), 'password');

		writeFileSync(passwordFile, 'a secret from a file\n');
		const env = settings({ profiles: {
			inline: { ...login, password: ' an inline secret ' },
			variable: { ...login, passwordEnv: 'SECRET' },
			mounted: { ...login, passwordFile },
		} });
		const { profiles } = loadConfig({ ...env, SECRET: 'a secret from the environment' });

		expect([...profiles].map(([name, profile]) => [name, profile.login.password])).toEqual([
			['inline', ' an inline secret '],
			['variable', 'a secret from the environment'],
			['mounted', 'a secret from a file'],
		]);
	});

	it.each([
		['two lines', 'do-not-print\nsecond', 'one line'],
		['a final newline', 'do-not-print\n', 'one line'],
		['a carriage return', 'do-not-print\r', 'one line'],
		['only spaces', ' '.repeat(12), 'non-space'],
		['more than 5000 characters', 'do-not-print'.padEnd(5001, 'x'), '5000'],
		['11 characters', 'fake-secret', 'shorter than 12 characters'],
	])('reject an inline password with %s without printing it', (_, password, reason) => {
		const message = problem(settings({ profiles: { prod: { ...login, password } } }));

		expect(message).toContain('NIFI_PROFILES_FILE profiles.prod');
		expect(message).toContain(reason);
		expect(message).not.toContain('do-not-print');
		expect(message).not.toContain('fake-secret');
		expect(message).not.toContain('undefined');
	});

	it('count the minimum of a password in code points, not UTF-16 units', () => {
		const message = problem(settings({ profiles: { prod: { ...login, password: '\u{1F511}'.repeat(11) } } }));

		expect(message).toContain('shorter than 12 characters');
	});

	// The JSON parser quotes a cut-off piece of the file in its error, so even the start of the password must not appear.
	it.each([
		['without quotes', '"password":do-not-print', 'expected a JSON file'],
		['in single quotes', '"password":\'do-not-print\'', 'expected a JSON file'],
		['given twice', '"password":"do-not-print-old","password":"do-not-print-new"', 'duplicate'],
	])('refuse an inline password %s without quoting any of it', (_, field, reason) => {
		const message = problem(settings(`{"profiles":{"prod":{"url":"https://nifi","username":"user",${field}}}}`));

		expect(message).toContain(reason);
		expect(message).not.toContain('do-not');
	});

	it('accept an inline password of 12 and of 5000 characters', () => {
		for (const password of ['x'.repeat(12), 'x'.repeat(5000)]) {
			expect(loadConfig(settings({ profiles: { prod: { ...login, password } } })).profiles.get('prod')?.login.password).toBe(password);
		}
	});
});
