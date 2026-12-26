import { describe, expect, it } from 'vitest';
import { isProviderRecovery, isRecoveryTerminal, providerRecoveryMessage, type ProviderRecovery } from './provider-recovery';

const ready: ProviderRecovery = {
  version: 1, attemptId: 'abcdef01-2345-6789-abcd-ef0123456789',
  providerId: 'copilot-cli', state: 'terminal_ready', observedAt: 1,
};
const agent = { status: 'running', executionMode: 'pty', providerRecovery: ready };

describe('isProviderRecovery', () => {
  it('accepts built-in providers, including at the clock boundaries', () => {
    for (const providerId of ['claude-code', 'copilot-cli', 'codex-cli', 'antigravity-cli']) {
      expect(isProviderRecovery({ ...ready, providerId })).toBe(true);
      expect(isProviderRecovery({ ...ready, providerId, observedAt: Number.MAX_SAFE_INTEGER })).toBe(true);
    }
  });

  it('accepts a 36-character hex attempt ID without UUID separators', () => {
    expect(isProviderRecovery({ ...ready, attemptId: 'a'.repeat(36) })).toBe(true);
  });

  it('requires a closed record containing every status field', () => {
    for (const key of Object.keys(ready)) {
      const partial = Object.fromEntries(Object.entries(ready).filter(([field]) => field !== key));
      expect(isProviderRecovery(partial)).toBe(false);
    }
    for (const value of [null, [ready], 'terminal_ready', { ...ready, output: 'extra' }]) {
      expect(isProviderRecovery(value)).toBe(false);
    }
  });

  it.each([
    ['version', 2], ['version', '1'],
    ['attemptId', ready.attemptId.toUpperCase()], ['attemptId', 'a'.repeat(35)], ['attemptId', 'a'.repeat(37)],
    ['attemptId', ready.attemptId.replace('a', 'g')], ['attemptId', ready.attemptId.replace('-', '_')],
    ['providerId', 'unknown'], ['providerId', 'constructor'], ['providerId', 1],
    ['state', 'ready'], ['observedAt', 0], ['observedAt', -1], ['observedAt', 1.5], ['observedAt', '1'],
    ['observedAt', Number.MAX_SAFE_INTEGER + 1],
  ] as const)('rejects %s = %s even when all other fields are valid', (field, value) => {
    expect(isProviderRecovery({ ...ready, [field]: value })).toBe(false);
  });
});

describe('provider recovery states', () => {
  const messages = {
    login_required: 'Copilot CLI on laptop requires sign-in. Chat did not start. Use the provider’s own sign-in flow in a terminal; no recovery terminal is confirmed yet.',
    terminal_ready: 'Copilot CLI on laptop requires sign-in. The host opened a terminal; use the provider’s own login flow there. Chat has not started.',
    terminal_failed: 'Copilot CLI on laptop requires sign-in, and the host could not open the terminal. No sign-in or chat success was confirmed.',
    terminal_closed: 'Copilot CLI on laptop: the recovery terminal closed. Sign-in was not verified. Start chat again to check the provider.',
    chat_ready: 'Copilot CLI on laptop: a later chat start succeeded. This confirms that chat session started, not an account change.',
  } satisfies Record<ProviderRecovery['state'], string>;

  it.each(Object.keys(messages) as ProviderRecovery['state'][])('describes and routes %s', state => {
    const providerRecovery = { ...ready, state };
    expect(isProviderRecovery(providerRecovery)).toBe(true);
    expect(providerRecoveryMessage(providerRecovery, 'laptop')).toBe(messages[state]);
    expect(isRecoveryTerminal({ ...agent, providerRecovery })).toBe(state === 'terminal_ready');
  });

  it('uses the reported provider and host', () => {
    expect(providerRecoveryMessage({ ...ready, providerId: 'codex-cli' }, 'build host')).toBe(
      'Codex on build host requires sign-in. The host opened a terminal; use the provider’s own login flow there. Chat has not started.',
    );
  });

  it('requires a running PTY and a validated recovery record', () => {
    expect(isRecoveryTerminal({ ...agent, status: 'sleeping' })).toBe(false);
    expect(isRecoveryTerminal({ ...agent, status: undefined })).toBe(false);
    expect(isRecoveryTerminal({ ...agent, executionMode: undefined })).toBe(false);
    expect(isRecoveryTerminal({ ...agent, executionMode: 'chat' })).toBe(false);
    expect(isRecoveryTerminal({ ...agent, providerRecovery: { ...ready, version: 2 } })).toBe(false);
    expect(isRecoveryTerminal({ ...agent, providerRecovery: undefined })).toBe(false);
    expect(isRecoveryTerminal({ ...agent, providerRecovery: null })).toBe(false);
    expect(isRecoveryTerminal({})).toBe(false);
  });
});
