/** The contract between the server and the web page. Types only: nothing here runs. */
import type { SessionInfo } from 'nifi-analyzer';

export type { SessionInfo };

export interface AppInfo {
	readonly version: string;
	readonly defaultUrl: string | null;
	readonly verifyTlsByDefault: boolean;
	/** Where changes are approved: only on this page (`web`), or also in the AI client (`auto`). */
	readonly approval: 'web' | 'auto';
}

export type ChangeState = 'waiting' | 'rejected' | 'expired' | 'running' | 'done' | 'failed';

export interface ChangeStepInfo {
	/** One sentence in plain words, such as: Stop processor "Slow enrich" in NiFi Flow / Deliver. */
	readonly summary: string;
	readonly warnings: readonly string[];
	readonly state: 'waiting' | 'running' | 'done' | 'failed' | 'skipped';
	readonly result: string | null;
}

export interface ChangeRequest {
	readonly id: string;
	readonly state: ChangeState;
	readonly reason: string | null;
	/** Name the AI client gave itself. */
	readonly requestedBy: string;
	readonly steps: readonly ChangeStepInfo[];
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly decidedAt: number | null;
	readonly decidedVia: 'web' | 'client' | null;
	readonly finishedAt: number | null;
	readonly error: string | null;
}

export interface McpTokenInfo { readonly active: boolean; readonly createdAt: number | null; readonly lastUsedAt: number | null; readonly readOnly: boolean }
export interface NewMcpToken { readonly token: string }
