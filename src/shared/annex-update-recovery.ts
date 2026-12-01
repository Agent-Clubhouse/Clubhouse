import type { AppUpdateMode, AppUpdateStatus } from './app-update';

export const UPDATE_RECOVERY_PATH = '/api/v1/annex/update-recovery';
export type UpdateRecoveryAction = { kind: 'check' | 'request' }
  | { kind: 'answer'; requestId: string; choice: 'allow_once' | 'decline'; updateMode?: AppUpdateMode };
export interface UpdateRecovery {
  version: 1;
  epoch: string;
  machine: { fingerprint: string; name: string };
  snapshotVersions: { min: number; max: number };
  update: AppUpdateStatus;
  approval: { requestId: string; version: string; workingAgents: Array<{ agentId: string; name: string }>; expiresAt: string; answers: string[] } | null;
}
export function isUpdateRecoveryAction(value: unknown): value is UpdateRecoveryAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  if (a.kind === 'check' || a.kind === 'request') return Object.keys(a).length === 1;
  return a.kind === 'answer' && Object.keys(a).every((key) => ['kind', 'requestId', 'choice', 'updateMode'].includes(key))
    && typeof a.requestId === 'string' && a.requestId.length > 0 && a.requestId.length <= 128
    && (a.choice === 'decline' ? a.updateMode === undefined : a.choice === 'allow_once' && (a.updateMode === 'now' || a.updateMode === 'when_idle'));
}
