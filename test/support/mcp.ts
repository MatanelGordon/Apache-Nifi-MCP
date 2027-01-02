import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { loadConfig, type McpConfig } from '../../src/config.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { createServices, type Services } from '../../src/mcp/services.js';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';

export interface Answer { readonly text: string; readonly isError: boolean }

export interface Ai {
	readonly client: Client;
	/** Calls the `nifi` tool and returns what the AI client reads. */
	ask(input: Readonly<Record<string, unknown>>, options?: RequestOptions): Promise<Answer>;
}

/** An AI client with the protocol's own SDK. */
export async function connectWith(resources: Resources, transport: Transport): Promise<Ai> {
	const client = new Client({ name: 'test client', version: '1.0.0' });

	await client.connect(transport);
	resources.defer(() => client.close());

	return {
		client,
		async ask(input, options) {
			const result = await client.callTool({ name: 'nifi', arguments: { ...input } }, undefined, options);
			const content = result.content as readonly { readonly type: string; readonly text?: string }[];

			return { text: content.map(part => part.text ?? '').join('\n'), isError: result.isError === true };
		},
	};
}

/** Settings as in production, with the analyses in a folder that is removed after the test. */
export function testConfig(resources: Resources, env: Readonly<Record<string, string>>): McpConfig {
	return loadConfig({ DATA_DIR: resources.tempDir(), ...env });
}

/** Without HTTP in between. */
export async function connectDirectly(resources: Resources, env: Readonly<Record<string, string>>): Promise<Ai & { readonly services: Services }> {
	const services = createServices(testConfig(resources, env), { servesPreviewPages: true });

	resources.defer(services.close);
	const [near, far] = InMemoryTransport.createLinkedPair();

	await createMcpServer(services).connect(near);

	return { ...await connectWith(resources, far), services };
}

/** Over HTTP, as a real AI client connects. */
export function connectTo(resources: Resources, url: string, options: { readonly token?: string; readonly fetch?: typeof fetch } = {}): Promise<Ai> {
	const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
		...(options.token && { requestInit: { headers: { Authorization: `Bearer ${options.token}` } } }),
		...(options.fetch && { fetch: options.fetch }),
	});

	return connectWith(resources, transport);
}
