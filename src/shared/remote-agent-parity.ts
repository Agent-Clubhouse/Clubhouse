/**
 * Shared route paths and strict identifier validators for remote agent parity
 * (#4666): helper history/disposal, saved grants, session names and backup recovery.
 */
import type { HelperDeleteChoice } from './types';

const PARITY_ID_PATTERN = /^[A-Za-z0-9._-]{1,240}$/;
const HELPER_PROVIDER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Strict non-traversal identifier for project and agent route segments. */
export function isValidParityId(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && PARITY_ID_PATTERN.test(value);
}

/** Strict provider identifier for optional helper-access queries. */
export function isValidHelperProvider(value: unknown): value is string {
  return typeof value === 'string' && HELPER_PROVIDER_PATTERN.test(value);
}

export const GRANT_TOOLS_PATH = '/api/v1/app/grant-tools';
export const REMOVE_DISPOSED_MANY_PATH = '/api/v1/agents/remove-disposed';

/** Valid session id for session-name updates, matching agent-session-resume's validSelectedSessionId. */
export function isValidParitySessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
    && value !== '.' && value !== '..' && !/[\\/]/.test(value)
    && !Array.from(value).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
}

/** Valid friendly session name (null clears it, string up to 200 chars with no control chars). */
export function isValidFriendlySessionName(value: unknown): value is string | null {
  if (value === null) return true;
  return typeof value === 'string' && value.length <= 200
    && !Array.from(value).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
}

export function agentRemoveDisposedPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/remove-disposed`;
}

export function agentTurnOffOrchestrationPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/turn-off-orchestration`;
}

export function agentSessionNamePath(agentId: string, sessionId: string): string {
  return `/api/v1/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/name`;
}

export function agentGrantsResetPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/grants/reset`;
}

export function agentGrantsUndoPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/grants/undo`;
}

const GRANT_HISTORY_ENTRY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Strict identifier for a saved permission-change history entry. */
export function isValidGrantHistoryEntryId(value: unknown): value is string {
  return typeof value === 'string' && GRANT_HISTORY_ENTRY_ID_PATTERN.test(value);
}

export function agentBackupRestorePath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agent-backup/restore`;
}

export function agentHelpersPath(
  projectId: string,
  agentId: string,
  options?: { recursive?: boolean; includeDisposed?: boolean },
): string {
  const qs = new URLSearchParams();
  if (options?.recursive !== undefined) qs.set('recursive', String(options.recursive));
  if (options?.includeDisposed !== undefined) qs.set('includeDisposed', String(options.includeDisposed));
  const query = qs.toString();
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/helpers${query ? `?${query}` : ''}`;
}

export function agentDisposeChecksPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/dispose-checks`;
}

export function agentDeleteHelpersPreviewPath(projectId: string, agentId: string, choice: HelperDeleteChoice): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/delete-helpers-preview?choice=${encodeURIComponent(choice)}`;
}

export function agentHelperAccessPath(projectId: string, agentId: string, helperProvider?: string): string {
  const query = helperProvider !== undefined ? `?helperProvider=${encodeURIComponent(helperProvider)}` : '';
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/helper-access${query}`;
}

export function agentGrantsPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/grants`;
}

export function agentBackupPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agent-backup`;
}

export function agentCliConfigScopesPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/cli-config-scopes`;
}
