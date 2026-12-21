/** Main-process observation only. Raw Annex payloads and approval inputs never escape here. */
import { appLog } from './log-service';
import { scrubInteractionText, scrubStructuredDetail, type PendingQuestionSummary, type PendingPermissionSummary } from './agent-runtime/pending-interaction-summary';

/** Additive snapshot contract. Version 1 promises publication of every subsequent state change. */
export const REMOTE_AGENT_OBSERVATION_VERSION = 1;
export interface RemoteAgentState {
  sleepReason?: 'idle' | 'user' | 'agent' | 'crashed' | 'exited' | null;
  exitCode?: number | null;
  running: boolean;
  runtime: 'chat' | 'pty' | 'headless' | null;
  turnState: 'idle' | 'running' | 'starting' | 'waiting_permission' | 'waiting_input' | 'error' | 'unknown';
  pendingQuestions: PendingQuestionSummary[];
  pendingPermissions: PendingPermissionSummary[];
}
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown, limit: number, structured = false): string => typeof value === 'string'
  ? (structured ? scrubStructuredDetail : scrubInteractionText)(value.slice(0, limit * 2 + 256)).slice(0, limit) : '';

/** Copy only the complete, bounded display schema. Absence is unknown, never an empty pending list. */
export function parseRemoteAgentState(value: unknown): RemoteAgentState | null {
  const row = object(value);
  if (!row || typeof row.running !== 'boolean' || ![null, 'chat', 'pty', 'headless'].includes(row.runtime as string | null)
    || !['idle', 'running', 'starting', 'waiting_permission', 'waiting_input', 'error', 'unknown'].includes(row.turnState as string)
    || !Array.isArray(row.pendingQuestions) || !Array.isArray(row.pendingPermissions)) return null;
  const pendingQuestions: PendingQuestionSummary[] = [];
  for (const value of row.pendingQuestions.slice(0, 8)) {
    const q = object(value);
    if (!q || !Array.isArray(q.questions)) return null;
    const questions: PendingQuestionSummary['questions'] = [];
    for (const value of q.questions.slice(0, 10)) {
      const item = object(value);
      if (!item || typeof item.prompt !== 'string') return null;
      questions.push({
        prompt: text(item.prompt, 1000), multiSelect: item.multiSelect === true, allowFreeText: item.allowFreeText === true,
        ...(typeof item.header === 'string' ? { header: text(item.header, 200) } : {}),
        ...(Array.isArray(item.options) ? { options: item.options.slice(0, 20).map(value => {
          const option = object(value);
          return { label: text(option?.label, 200), ...(typeof option?.description === 'string' ? { description: text(option.description, 400) } : {}) };
        }) } : {}),
        ...(typeof item.optionsTruncated === 'number' ? { optionsTruncated: item.optionsTruncated } : {}),
      });
    }
    pendingQuestions.push({ questions,
      ...(typeof q.routedTo === 'string' ? { routedTo: text(q.routedTo, 200) } : {}),
      ...(typeof q.questionsTruncated === 'number' ? { questionsTruncated: q.questionsTruncated } : {}),
      ...(q.truncated === true ? { truncated: true } : {}),
    });
  }
  const pendingPermissions: PendingPermissionSummary[] = [];
  for (const value of row.pendingPermissions.slice(0, 8)) {
    const p = object(value);
    if (!p || typeof p.title !== 'string') return null;
    pendingPermissions.push({ title: text(p.title, 300, true),
      ...(typeof p.toolName === 'string' ? { toolName: text(p.toolName, 200, true) } : {}),
      ...(typeof p.description === 'string' ? { description: text(p.description, 500, true) } : {}),
      ...(typeof p.reason === 'string' ? { reason: text(p.reason, 300, true) } : {}),
      ...(typeof p.detail === 'string' ? { detail: text(p.detail, 600, true) } : {}),
      ...(p.truncated === true ? { truncated: true } : {}),
    });
  }
  return {
    ...(row.sleepReason === null || ['idle', 'user', 'agent', 'crashed', 'exited'].includes(row.sleepReason as string) ? { sleepReason: row.sleepReason as RemoteAgentState['sleepReason'] } : {}),
    ...(row.exitCode === null || typeof row.exitCode === 'number' && Number.isSafeInteger(row.exitCode) ? { exitCode: row.exitCode as number | null } : {}),
    running: row.running, runtime: row.runtime as RemoteAgentState['runtime'], turnState: row.turnState as RemoteAgentState['turnState'], pendingQuestions, pendingPermissions };
}
function freezeState(state: RemoteAgentState): RemoteAgentState {
  // All children were copied above, so freezing cannot affect a transport payload.
  const freeze = (value: object): void => { for (const child of Object.values(value)) if (child && typeof child === 'object') freeze(child); Object.freeze(value); };
  freeze(state);
  return state;
}

export type RemoteAgentFeedKind = 'agent:observation' | 'hook:event' | 'agent:status' | 'agent:woken' | 'agent:completed' | 'permission:request' | 'snapshot' | 'connection';
export interface RemoteAgentFeedEvent {
  machineId: string;
  kind: RemoteAgentFeedKind;
  agentId: string | null;
  state?: RemoteAgentState;
}
const listeners = new Set<(event: RemoteAgentFeedEvent) => void>();
let reportedFailures = new WeakSet<(event: RemoteAgentFeedEvent) => void>();
export function subscribe(listener: (event: RemoteAgentFeedEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function publishRemoteAgentEvent(machineId: string, kind: RemoteAgentFeedKind, payload?: unknown): void {
  const row = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
  const id = row?.agentId ?? row?.id;
  const state = kind === 'agent:observation' ? parseRemoteAgentState(row?.state) : null;
  const event: RemoteAgentFeedEvent = Object.freeze({ machineId: machineId.toLowerCase(), kind, agentId: typeof id === 'string' ? id.slice(0, 200) : null, ...(state ? { state: freezeState(state) } : {}) });
  for (const listener of [...listeners]) {
    try { listener(event); } catch {
      // telemetry-exempt: subscriber error is logged once per listener and isolated so annex-client forwarding is never disrupted
      if (!reportedFailures.has(listener)) {
        reportedFailures.add(listener);
        appLog('core:annex-client', 'warn', 'Remote agent event subscriber failed');
      }
    }
  }
}
export function resetForTests(): void { listeners.clear(); reportedFailures = new WeakSet<(event: RemoteAgentFeedEvent) => void>(); }
