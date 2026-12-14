import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_VERSION, loadConfig, PROJECT_ROOT } from '../../src/config.js';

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
	it('have safe defaults: changes are approved on the page, next to the port of the analyzer', () => {
		expect(loadConfig({})).toMatchObject({ port: 3001, nifi: { url: undefined, verifyTls: false }, mcp: { token: undefined, readOnly: false, approval: 'web' } });
	});

	it('are those of the analyzer and its own', () => {
		expect(loadConfig({
			PORT: '8088', NIFI_URL: 'https://nifi:8443', NIFI_USERNAME: 'admin', NIFI_PASSWORD: 'x', MCP_TOKEN: TOKEN, MCP_READ_ONLY: '1', MCP_APPROVAL: 'auto',
		})).toMatchObject({ port: 8088, nifi: { url: 'https://nifi:8443', username: 'admin' }, mcp: { token: TOKEN, readOnly: true, approval: 'auto' } });
	});

	it.each([['PORT', '70000'], ['NIFI_VERIFY_TLS', 'maybe'], ['MCP_READ_ONLY', 'ture'], ['MCP_APPROVAL', 'never'], ['MCP_TOKEN', 'short']])('are refused with the name of the wrong one (%s=%s)', (name, value) => {
		expect(problem({ [name]: value })).toMatch(new RegExp(`^Invalid settings:\n  ${name}: `));
	});

	it('do not accept a fixed key without a NiFi it could be for', () => {
		expect(problem({ MCP_TOKEN: TOKEN })).toContain('MCP_TOKEN: also needs NIFI_URL');
	});

	// Docker Compose passes a variable that is not set as empty text.
	it.each(['PORT', 'NIFI_URL', 'MCP_TOKEN', 'MCP_READ_ONLY', 'MCP_APPROVAL'])('take an empty %s as not set', name => {
		expect(loadConfig({ [name]: '' })).toEqual(loadConfig({}));
	});

	it('can all be set with Docker Compose', () => {
		const compose = readFileSync(path.join(PROJECT_ROOT, 'docker-compose.yml'), 'utf8');
		const documented = readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8').split('\n')
			// The image sets these itself, and the README has to say that they are for running without it.
			.filter(line => !line.includes('| Without Docker: '))
			.flatMap(line => /^\| (`[A-Z_`, ]+) \|/.exec(line)?.[1]?.replaceAll('`', '').split(', ') ?? []);
		expect(documented).toContain('MCP_READ_ONLY');
		expect(documented.filter(name => !compose.includes(`\${${name}:-`))).toEqual([]);
	});

	it('know this program, not the analyzer inside it', () => {
		expect(existsSync(path.join(PROJECT_ROOT, 'nifi-analyzer'))).toBe(true);
		expect(APP_VERSION).toBe(JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version);
	});
});
