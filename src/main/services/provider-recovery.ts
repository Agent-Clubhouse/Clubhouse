import { randomUUID } from 'crypto';
import { isBuiltinProviderId } from '../../shared/providers/descriptors';
import type { ProviderRecovery } from '../../shared/provider-recovery';
const attempts = new Map<string, { id: string; provider: string; hadLogin: boolean; status?: ProviderRecovery }>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) {
    try { listener(); } catch { /* telemetry-exempt: optional status publication must not abort the host launch. */ }
  }
};
export function onProviderRecoveryChanged(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener); }
export function beginProviderAttempt(agentId: string, provider: string): string {
  const previous = attempts.get(agentId);
  const hadLogin = previous?.provider === provider && (previous.hadLogin || !!previous.status && previous.status.state !== 'chat_ready');
  const id = randomUUID(); attempts.set(agentId, { id, provider, hadLogin, ...(hadLogin && previous?.status && { status: { ...previous.status, attemptId: id, state: 'login_required' } }) });
  if (previous?.status || attempts.get(agentId)?.status) changed();
  return id;
}
export function getProviderRecovery(agentId: string): ProviderRecovery | undefined {
  const status = attempts.get(agentId)?.status; return status && { ...status };
}
export function noteProviderRecovery(agentId: string, attemptId: string, state: ProviderRecovery['state']): void {
  const attempt = attempts.get(agentId);
  if (!attempt || attempt.id !== attemptId || !isBuiltinProviderId(attempt.provider) || attempt.status?.state === state) return;
  if (state !== 'login_required' && !attempt.status && !(state === 'chat_ready' && attempt.hadLogin)) return;
  if (state === 'login_required') attempt.hadLogin = true;
  if (state === 'chat_ready') attempt.hadLogin = false;
  if (state.startsWith('terminal_') && attempt.status?.state === 'chat_ready') return;
  attempt.status = { version: 1, attemptId, providerId: attempt.provider, state, observedAt: Date.now() }; changed();
}

/** Retire old completion callbacks as soon as a new launch is admitted, before its asynchronous prelude. */
export function retireProviderAttempt(agentId: string): void {
  const attempt = attempts.get(agentId);
  if (!attempt) return;
  const hadStatus = !!attempt.status;
  attempt.id = randomUUID();
  attempt.status = attempt.hadLogin && attempt.status ? { ...attempt.status, attemptId: attempt.id, state: 'login_required' } : undefined;
  if (hadStatus || attempt.status) changed();
}

/** Clean starts need no retained recovery record once the attempt has settled. */
export function finishProviderAttempt(agentId: string, attemptId: string | undefined): void {
  const attempt = attempts.get(agentId);
  if (attempt && attempt.id === attemptId && !attempt.status) attempts.delete(agentId);
}
