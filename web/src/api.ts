import { request } from '@analyzer/request.js';
import type { AppInfo, ChangeRequest, McpTokenInfo, NewMcpToken } from '../../src/shared/api.js';

export const api = {
	app: () => request<AppInfo>('/api/app'),

	changes: (signal?: AbortSignal) => request<ChangeRequest[]>('/api/changes', { signal }),
	decide: (changeId: string, decision: 'approve' | 'reject') =>
		request<ChangeRequest>(`/api/changes/${encodeURIComponent(changeId)}`, { method: 'POST', body: { decision } }),

	token: (signal?: AbortSignal) => request<McpTokenInfo>('/api/mcp-token', { signal }),
	createToken: () => request<NewMcpToken>('/api/mcp-token', { method: 'POST' }),
	revokeToken: () => request<null>('/api/mcp-token', { method: 'DELETE' }),
} as const;
