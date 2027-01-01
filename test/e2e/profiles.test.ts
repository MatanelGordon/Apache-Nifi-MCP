/** Read the existing flow on the two secured targets. Opening a stage would create a flow in NiFi. */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { TARGETS, waitUntilReady } from '../../nifi-analyzer/test/e2e/seed.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { startFakeVllm } from '../support/fake-vllm.js';
import { connectDirectly } from '../support/mcp.js';
import { lookUp } from '../support/nifi-call.js';

describe.each([TARGETS.v1, TARGETS.v2])('NiFi $name', target => {
	const resources = useResources();
	let version: string;

	beforeAll(async () => {
		const http = await waitUntilReady(target);

		version = (await http.get('/flow/about')).data.about.version;
	});

	it('reads an overview through a named profile and refuses a wrong password or an explicit login', async () => {
		const NIFI_PROFILES_FILE = path.join(resources.tempDir(), 'profiles.json');
		const login = { url: target.url, username: target.username };

		writeFileSync(NIFI_PROFILES_FILE, JSON.stringify({ profiles: {
			reader: { ...login, passwordEnv: 'READER_PASSWORD' },
			wrong: { ...login, passwordEnv: 'WRONG_PASSWORD' },
		} }));
		const wrongPassword = 'wrong-e2e-password';
		const overview = lookUp({ name: 'overview' });
		const vllm = await startFakeVllm(resources, { turns: [overview, overview] });
		const ai = await connectDirectly(resources, {
			VLLM_URL: vllm.url, NIFI_PROFILES_FILE, MCP_REQUIRE_PROFILES: 'true', MCP_READ_ONLY: 'true',
			READER_PASSWORD: target.password, WRONG_PASSWORD: wrongPassword,
		});

		const request = 'What is in the flow?';
		const answer = await ai.ask({ profile: 'reader', request });

		expect(answer.isError).toBe(false);
		expect(answer.text).toContain('Profile reader: Found:');
		expect(answer.text).toContain(`NiFi ${version} at ${target.url}, standalone`);
		expect(answer.text).toContain('Nothing was changed in NiFi.');
		expect(answer.text).not.toContain(target.password);

		const refused = await ai.ask({ profile: 'wrong', request });

		expect(refused.isError).toBe(true);
		expect(refused.text).toMatch(/^Profile wrong: Could not use NiFi \(HTTP 4\d\d\)\. Ask the operator to check the profile username and password\.\n\nNothing was changed in NiFi\.$/);
		expect(refused.text).not.toContain(wrongPassword);

		const explicit = { nifi: target.url, user: target.username, password: target.password };

		for (const input of [
			explicit,
			{ profile: 'reader', nifi: target.url },
			{ profile: 'reader', user: target.username },
			{ profile: 'reader', password: target.password },
		]) {
			const rejected = await ai.ask({ request, ...input });

			expect(rejected.isError).toBe(true);
			expect(rejected.text).toContain('leave out nifi, user and password');
			expect(rejected.text).not.toContain(target.password);
		}

		expect(vllm.requests).toHaveLength(2);

		for (const password of [target.password, wrongPassword]) expect(JSON.stringify(vllm.calls)).not.toContain(password);
	});
});
