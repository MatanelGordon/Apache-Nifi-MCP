import { findProjectRoot, flag, loadConfig as loadAnalyzerConfig, readSettings } from 'nifi-analyzer';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { DecisionSettings } from './agent/decision.js';
import { DEFAULT_DECISION_REQUEST, RESERVED_FIELDS, type DecisionRequestSettings } from './agent/decision-request.js';
import { CHANGE_SCOPES, type ChangeScope } from './agent/scope.js';
import { loadProfiles, type Profile } from './profiles.js';

export const PROJECT_ROOT = findProjectRoot(import.meta.dirname);
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The project's own package.json has a string version.
const manifest = JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')) as { readonly version: string };

export const APP_VERSION = manifest.version;

/** Next to the analyzer, which uses 3000. */
const DEFAULT_PORT = '3001';
/** Without MCP_AUTH_TOKEN anybody who reaches the port can use the server, so only this computer can by default. */
const DEFAULT_HOST = '127.0.0.1';
const MIN_TOKEN_LENGTH = 16;
export const MAX_PLANS = 100;
export const DEFAULT_PLANS_PER_USER = 20;
const MAX_STEPS = 200;
const MAX_TIMEOUT_SECONDS = 24 * 3600;

/** A setting of earlier versions. Ignoring it would leave a server open that was meant to be closed. */
const retired = (message: string) => z.never({ error: message }).optional();

/** Fields for the questions of the decision layer, as JSON. */
const requestBody = z.string().transform((text, context): Readonly<Record<string, unknown>> => {
	const refuse = (message: string): never => {
		context.addIssue({ code: 'custom', message });

		return z.NEVER;
	};
	const parsed = z.record(z.string(), z.unknown()).safeParse(parseJson(text));

	if (!parsed.success) return refuse('must be a JSON object, such as {"reasoning_effort":"low"}');

	const reserved = Object.keys(parsed.data).filter(field => RESERVED_FIELDS.includes(field));

	return reserved.length > 0 ? refuse(`must not contain ${reserved.join(', ')}. The server sets that itself, and MCP_DECISION_MAX_TOKENS the number of tokens`) : parsed.data;
});

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Where browsers reach this server, for the address of a preview page in an answer. Only the operator sets it:
 * a header of a request, which anyone can send, never counts. The server itself never opens it.
 */
const publicUrl = z.string().transform((text, context) => {
	const refuse = (message: string): never => {
		context.addIssue({ code: 'custom', message });

		return z.NEVER;
	};
	const url = URL.canParse(text) ? new URL(text) : undefined;

	if (!url || !/^https?:$/.test(url.protocol)) return refuse('must be an http:// or https:// address, such as https://nifi-mcp.example.com');

	if (url.username || url.password) return refuse('must not contain a login, because every AI client gets to see it');

	if (/[?#]/.test(text)) return refuse('must not contain a query or a fragment, because the path of the page is added at the end');

	// As the URL standard writes it: on one line, and without quotes, angle brackets or spaces.
	return url.href.replace(/\/+$/, '');
});

const current = z.object({
	VLLM_URL: z.url({
		protocol: /^https?$/,
		error: issue => issue.input === undefined
			? 'is required: the address of the OpenAI-compatible API of vLLM, such as http://vllm:8000/v1'
			: 'must be an http:// or https:// address, such as http://vllm:8000/v1',
	}).refine(url => !new URL(url).username && !new URL(url).password, 'must not contain a login. Put the token into VLLM_TOKEN.'),
	VLLM_TOKEN: z.string().trim().optional(),
	VLLM_MODEL: z.string().trim().optional(),
	AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(MAX_STEPS).default(30),
	// Leave room for the longest plain ASCII request. The loop checks the actual size in every language.
	AGENT_CONTEXT_TOKENS: z.coerce.number().int().min(4096, 'must be at least 4096 to fit the instructions, request and final question').default(16_384),
	AGENT_TIMEOUT_SECONDS: z.coerce.number().positive().max(MAX_TIMEOUT_SECONDS).default(600),
	MCP_AUTH_TOKEN: z.string().trim().min(MIN_TOKEN_LENGTH, `must have at least ${MIN_TOKEN_LENGTH} characters`).optional(),
	MCP_READ_ONLY: flag.default(false),
	MCP_REQUIRE_PROFILES: flag.default(false),
	MCP_ALLOW_PROFILES_WITHOUT_TOKEN: flag.default(false),
	NIFI_PROFILES_FILE: z.string().trim().optional(),
	MCP_REQUIRE_PLAN: flag.default(false),
	MCP_PLAN_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
	MCP_PLANS_PER_USER: z.coerce.number().int().min(1).max(MAX_PLANS, `must not exceed the limit of ${MAX_PLANS} plans per process`).default(DEFAULT_PLANS_PER_USER),
	MCP_PUBLIC_URL: publicUrl.optional(),
	MCP_CHANGE_SCOPE: z.enum(CHANGE_SCOPES, { error: 'must be named (the model changes only what the request names) or any' }).default('named'),
	MCP_DECISION_LAYER: flag.default(false),
	MCP_DECISION_MAX_ROUNDS: z.coerce.number().int().min(1).max(10).default(3),
	MCP_DECISION_MAX_TOKENS: z.coerce.number().int().min(16).max(8192).default(DEFAULT_DECISION_REQUEST.maxTokens),
	MCP_DECISION_REQUEST_BODY: requestBody.default(DEFAULT_DECISION_REQUEST.body),
});

const environment = current.extend({
	MCP_TOKEN: retired('is no longer used. Set MCP_AUTH_TOKEN instead.'),
});

/** Settings of the analyzer that this server uses too. */
const ANALYZER_SETTINGS = [
	'PORT', 'HOST', 'DATA_DIR', 'ANALYSIS_TTL_HOURS', 'MAX_PARALLEL_ANALYSES', 'NIFI_VERIFY_TLS', 'NIFI_CA_FILE', 'LOCALHOST_ADDRESS', 'TRUST_PROXY',
] as const;

/** Every setting there is, for Docker Compose and the documentation. */
export const SETTING_NAMES: readonly string[] = [...Object.keys(current.shape), ...ANALYZER_SETTINGS];

export interface McpConfig {
	readonly port: number;
	readonly host: string;
	/** Where browsers reach this server, without a slash at the end. Undefined when that is where it listens. */
	readonly publicUrl: string | undefined;
	readonly dataDir: string;
	readonly analysisTtlMs: number;
	readonly maxParallelAnalyses: number;
	/** Whether a proxy sits in front, whose X-Forwarded headers can be believed. */
	readonly trustProxy: boolean;
	readonly profiles: ReadonlyMap<string, Profile>;
	/** How to reach every NiFi, for profiles and for addresses given by the caller. */
	readonly nifi: { readonly verifyTls: boolean; readonly caFile: string | undefined; readonly localhostAddress: string | undefined };
	readonly vllm: {
		readonly url: string; readonly token: string | undefined; readonly model: string | undefined;
		/** How the decision layer asks, also for `pnpm eval:decision` with the layer off. */
		readonly decisions: DecisionRequestSettings;
	};
	readonly agent: { readonly maxSteps: number; readonly contextTokens: number; readonly timeoutMs: number };
	/** `changeScope`: whether a change must be named by the request (see `agent/scope.ts`). */
	readonly mcp: {
		readonly authToken: string | undefined;
		readonly readOnly: boolean;
		readonly requireProfiles: boolean;
		readonly allowProfilesWithoutToken: boolean;
		readonly changeScope: ChangeScope;
		readonly requirePlan: boolean;
		readonly planTtlMs: number;
		readonly plansPerUser: number;
		/** Undefined when MCP_DECISION_LAYER is off. */
		readonly decision: DecisionSettings | undefined;
	};
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
	const own = readSettings(environment, env);

	if (own.MCP_REQUIRE_PROFILES && !own.NIFI_PROFILES_FILE) {
		throw new Error('Invalid settings:\n  MCP_REQUIRE_PROFILES: set NIFI_PROFILES_FILE to say which profiles to use');
	}

	// Only the settings it shares with this server. The analyzer has others, such as NIFI_URL, that mean nothing here.
	const shared = Object.fromEntries(ANALYZER_SETTINGS.map(name => [name, env[name]]));
	const base = loadAnalyzerConfig({ ...shared, PORT: env.PORT?.trim() || DEFAULT_PORT, HOST: env.HOST?.trim() || DEFAULT_HOST });

	return {
		port: base.port,
		host: base.host,
		publicUrl: own.MCP_PUBLIC_URL,
		dataDir: base.dataDir,
		analysisTtlMs: base.analysisTtlMs,
		maxParallelAnalyses: base.maxParallelAnalyses,
		trustProxy: base.trustProxy,
		profiles: own.NIFI_PROFILES_FILE ? loadProfiles(own.NIFI_PROFILES_FILE, env) : new Map(),
		nifi: { verifyTls: base.nifi.verifyTls, caFile: base.nifi.caFile, localhostAddress: base.nifi.localhostAddress },
		vllm: { url: own.VLLM_URL, token: own.VLLM_TOKEN, model: own.VLLM_MODEL, decisions: { maxTokens: own.MCP_DECISION_MAX_TOKENS, body: own.MCP_DECISION_REQUEST_BODY } },
		agent: { maxSteps: own.AGENT_MAX_STEPS, contextTokens: own.AGENT_CONTEXT_TOKENS, timeoutMs: own.AGENT_TIMEOUT_SECONDS * 1000 },
		mcp: {
			authToken: own.MCP_AUTH_TOKEN,
			readOnly: own.MCP_READ_ONLY,
			requireProfiles: own.MCP_REQUIRE_PROFILES,
			allowProfilesWithoutToken: own.MCP_ALLOW_PROFILES_WITHOUT_TOKEN,
			changeScope: own.MCP_CHANGE_SCOPE,
			requirePlan: own.MCP_REQUIRE_PLAN,
			planTtlMs: own.MCP_PLAN_TTL_MINUTES * 60_000,
			plansPerUser: own.MCP_PLANS_PER_USER,
			decision: own.MCP_DECISION_LAYER ? { maxRounds: own.MCP_DECISION_MAX_ROUNDS } : undefined,
		},
	};
}

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
	const config = loadConfig(env);

	// Use the same rule on loopback. Inside Docker the server always listens on 0.0.0.0,
	// whatever port the host publishes, and a token costs little.
	if (config.profiles.size > 0 && !config.mcp.authToken && !config.mcp.allowProfilesWithoutToken) {
		throw new Error('Invalid settings:\n  MCP_AUTH_TOKEN: set MCP_AUTH_TOKEN to use NiFi profiles over HTTP. '
			+ 'Set MCP_ALLOW_PROFILES_WITHOUT_TOKEN=true only if anyone who can reach the port may use every profile.');
	}

	return config;
}
