import { isBuiltinProviderId, providerDescriptor } from './providers/descriptors';
import { closedRecord, matching, oneOf, whole, type Checked } from './shapes';

/** Status only: no CLI output, login hints, account identifiers or credentials. */
export const isProviderRecovery = closedRecord({
  version: oneOf(1),
  attemptId: matching(/^[a-f0-9-]{36}$/),
  providerId: isBuiltinProviderId,
  state: oneOf('login_required', 'terminal_ready', 'terminal_failed', 'terminal_closed', 'chat_ready'),
  observedAt: whole(1),
});
export type ProviderRecovery = Checked<typeof isProviderRecovery>;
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
