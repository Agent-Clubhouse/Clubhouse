import type { AppUpdateMode, AppUpdateStatus } from './app-update';

export const UPDATE_RECOVERY_MAX_WORKING_AGENTS = 50;
export const UPDATE_RECOVERY_PATH = '/api/v1/annex/update-recovery';
export type UpdateRecoveryAction = { kind: 'check' | 'request' }
  | { kind: 'answer'; requestId: string; choice: 'allow_once' | 'decline'; updateMode?: AppUpdateMode };
export interface UpdateRecovery {
  version: 1;
  epoch: string;
  machine: { fingerprint: string; name: string };
  snapshotVersions: { min: number; max: number };
  update: AppUpdateStatus;
  approval: { requestId: string; version: string; workingAgents: Array<{ agentId: string; name: string }>; workingAgentCount?: number; expiresAt: string; answers: string[] } | null;
}
export function isUpdateRecoveryAction(value: unknown): value is UpdateRecoveryAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  if (a.kind === 'check' || a.kind === 'request') return Object.keys(a).length === 1;
  return a.kind === 'answer' && Object.keys(a).every((key) => ['kind', 'requestId', 'choice', 'updateMode'].includes(key))
    && typeof a.requestId === 'string' && a.requestId.length > 0 && a.requestId.length <= 128
    && (a.choice === 'decline' ? a.updateMode === undefined : a.choice === 'allow_once' && (a.updateMode === 'now' || a.updateMode === 'when_idle'));
}

/** Keep this presentation within the recovery response budget, including long agent names. */
export function summarizeUpdateRecoveryAgents(agents: Array<{ agentId: string; name: string }>) {
  return {
    workingAgentCount: agents.length,
    workingAgents: agents.slice(0, UPDATE_RECOVERY_MAX_WORKING_AGENTS).map((agent) => ({
      agentId: agent.agentId.slice(0, 128), name: agent.name.slice(0, 160),
    })),
  };
}

/** Validate every field consumed by the recovery UI before crossing into the renderer. */
export function isUpdateRecovery(value: unknown): value is UpdateRecovery {
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const text = (v: unknown): v is string => typeof v === 'string';
  const nullableText = (v: unknown) => v === null || text(v);
  const integer = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  if (!record(value) || value.version !== 1 || !text(value.epoch) || !value.epoch
    || !record(value.machine) || !text(value.machine.fingerprint) || !value.machine.fingerprint || !text(value.machine.name)
    || !record(value.snapshotVersions) || !integer(value.snapshotVersions.min) || value.snapshotVersions.min < 1
    || !integer(value.snapshotVersions.max) || value.snapshotVersions.max < value.snapshotVersions.min) return false;
  const update = value.update;
  if (!record(update) || !['none', 'available', 'downloading', 'ready', 'unsupported'].includes(update.state as string)
    || !text(update.currentVersion) || !nullableText(update.availableVersion) || !nullableText(update.reason)
    || typeof update.downloadProgress !== 'number' || !Number.isFinite(update.downloadProgress)
    || update.downloadProgress < 0 || update.downloadProgress > 100) return false;
  if (update.request !== null) {
    const request = update.request;
    if (!record(request) || !text(request.requestId) || !text(request.version)
      || !['pending_approval', 'waiting_for_idle', 'restarting', 'failed', 'cancelled'].includes(request.state as string)
      || !nullableText(request.expiresAt) || !nullableText(request.error)) return false;
  }
  const approval = value.approval;
  return approval === null || (record(approval) && text(approval.requestId) && !!approval.requestId
    && text(approval.version) && text(approval.expiresAt)
    && Array.isArray(approval.answers) && approval.answers.every(text)
    && Array.isArray(approval.workingAgents)
    && approval.workingAgents.every((agent) => record(agent) && text(agent.agentId) && text(agent.name))
    && (approval.workingAgentCount === undefined || (integer(approval.workingAgentCount) && approval.workingAgentCount >= approval.workingAgents.length)));
}
