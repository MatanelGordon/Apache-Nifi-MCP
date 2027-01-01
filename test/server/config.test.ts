import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RESERVED_FIELDS } from '../../src/agent/decision-request.js';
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
			agent: { maxSteps: 30, timeoutMs: 600_000 },
			mcp: { authToken: undefined, readOnly: false, changeScope: 'named', decision: undefined },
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
			VLLM_URL, VLLM_TOKEN: 'vllm-key', VLLM_MODEL: 'Qwen/Qwen3-32B', AGENT_MAX_STEPS: '12', AGENT_TIMEOUT_SECONDS: '90.5',
			MCP_AUTH_TOKEN: TOKEN, MCP_READ_ONLY: '1', MCP_CHANGE_SCOPE: 'any', PORT: '8088', HOST: '0.0.0.0', TRUST_PROXY: 'true',
		})).toMatchObject({
			port: 8088, host: '0.0.0.0', trustProxy: true,
			vllm: { url: VLLM_URL, token: 'vllm-key', model: 'Qwen/Qwen3-32B' },
			agent: { maxSteps: 12, timeoutMs: 90_500 },
			mcp: { authToken: TOKEN, readOnly: true, changeScope: 'any' },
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
		['AGENT_TIMEOUT_SECONDS', '-1', ''],
		['MCP_AUTH_TOKEN', 'short', 'must have at least 16 characters'],
		['MCP_READ_ONLY', 'ture', ''],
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

	it('ignore the address and login of NiFi of earlier versions, which now come with every call', () => {
		expect(loadConfig({ VLLM_URL, NIFI_URL: 'not even an address', NIFI_USERNAME: 'admin', NIFI_PASSWORD: 'x' })).toEqual(loadConfig({ VLLM_URL }));
	});

	// Docker Compose passes a variable that is not set as empty text.
	it.each(['PORT', 'VLLM_TOKEN', 'VLLM_MODEL', 'AGENT_MAX_STEPS', 'MCP_AUTH_TOKEN', 'MCP_READ_ONLY', 'MCP_CHANGE_SCOPE', 'MCP_DECISION_LAYER', 'MCP_DECISION_MAX_ROUNDS', 'MCP_DECISION_MAX_TOKENS', 'MCP_DECISION_REQUEST_BODY', 'MCP_TOKEN'])('take an empty %s as not set', name => {
		expect(loadConfig({ VLLM_URL, [name]: ' ' })).toEqual(loadConfig({ VLLM_URL }));
	});

	it('can all be set with Docker Compose, except those the image sets itself', () => {
		const compose = readFileSync(path.join(PROJECT_ROOT, 'docker-compose.yml'), 'utf8');
		const dockerfile = readFileSync(path.join(PROJECT_ROOT, 'Dockerfile'), 'utf8');
		const setByImage = ['PORT', 'HOST', 'DATA_DIR'];

		expect(setByImage.every(name => dockerfile.includes(` ${name}=`))).toBe(true);
		expect(SETTING_NAMES.filter(name => !setByImage.includes(name) && !compose.includes(`${name}: \${${name}:-`))).toEqual([]);
		expect(SETTING_NAMES).toEqual(expect.arrayContaining(['VLLM_URL', 'MCP_AUTH_TOKEN', 'MCP_READ_ONLY']));
	});

	it('publish the port in Docker Compose to this computer only', () => {
		const compose = readFileSync(path.join(PROJECT_ROOT, 'docker-compose.yml'), 'utf8');

		// oxlint-disable-next-line eslint/no-template-curly-in-string -- This assertion checks the literal Docker Compose variable expression.
		expect(compose).toContain('- "127.0.0.1:${NIFI_MCP_PORT:-3001}:3001"');
	});

	it('know this program, not the analyzer inside it', () => {
		expect(existsSync(path.join(PROJECT_ROOT, 'nifi-analyzer'))).toBe(true);
		expect(APP_VERSION).toBe(JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version);
	});
});
