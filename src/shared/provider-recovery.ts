import { isBuiltinProviderId, providerDescriptor, type BuiltinProviderId } from './providers/descriptors';

/** Status only: no CLI output, login hints, account identifiers or credentials. */
export interface ProviderRecovery {
  version: 1;
  attemptId: string;
  providerId: BuiltinProviderId;
  state: 'login_required' | 'terminal_ready' | 'terminal_failed' | 'terminal_closed' | 'chat_ready';
  observedAt: number;
}
export function isProviderRecovery(value: unknown): value is ProviderRecovery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as ProviderRecovery;
  return Object.keys(v).every((k) => ['version', 'attemptId', 'providerId', 'state', 'observedAt'].includes(k))
    && v.version === 1 && typeof v.attemptId === 'string' && /^[a-f0-9-]{36}$/.test(v.attemptId)
    && isBuiltinProviderId(v.providerId) && ['login_required', 'terminal_ready', 'terminal_failed', 'terminal_closed', 'chat_ready'].includes(v.state)
    && Number.isSafeInteger(v.observedAt) && v.observedAt > 0;
}
export function providerRecoveryMessage(value: ProviderRecovery, host: string): string {
  const provider = providerDescriptor(value.providerId)!.cliLabel;
  const prefix = `${provider} on ${host}`;
  switch (value.state) {
    case 'login_required': return `${prefix} requires sign-in. Chat did not start. Use the provider’s own sign-in flow in a terminal; no recovery terminal is confirmed yet.`;
    case 'terminal_ready': return `${prefix} requires sign-in. The host opened a terminal; use the provider’s own login flow there. Chat has not started.`;
    case 'terminal_failed': return `${prefix} requires sign-in, and the host could not open the terminal. No sign-in or chat success was confirmed.`;
    case 'terminal_closed': return `${prefix}: the recovery terminal closed. Sign-in was not verified. Start chat again to check the provider.`;
    case 'chat_ready': return `${prefix}: a later chat start succeeded. This confirms that chat session started, not an account change.`;
  }
}

/** Preserve ordinary Dispatcher chat routing unless the host confirms a live recovery PTY. */
export function isRecoveryTerminal(agent: { status?: string; executionMode?: string; providerRecovery?: unknown }): boolean {
  return agent.status === 'running' && agent.executionMode === 'pty' && isProviderRecovery(agent.providerRecovery) && agent.providerRecovery.state === 'terminal_ready';
}
