import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import type { ChatDriverId } from '../../../shared/chat/capabilities';
import { BUILTIN_PROVIDER_IDS, isExperimentalProvider, type BuiltinProviderId } from '../../../shared/providers/descriptors';
import { registerBuiltinChatDrivers } from '../agent-runtime/builtin-chat-drivers';
import { clearChatDrivers, resolveChatDriver } from '../agent-runtime/chat-drivers';
import { SCRIBE_FALLBACK_PROVIDER_IDS, scribeUsageDriverFor } from './scribe-provider-routing';

/** Each built-in CLI's own default chat driver. Typed over every built-in id, so a new CLI must be added here. */
const OWN_DRIVER: Record<BuiltinProviderId, ChatDriverId> = {
  'claude-code': 'claude_agent_sdk',
  'codex-cli': 'codex_app_server',
  'copilot-cli': 'copilot_sdk',
  'antigravity-cli': 'antigravity_acp',
};

describe('scribeUsageDriverFor (#5481)', () => {
  afterEach(() => clearChatDrivers());

  it.each(BUILTIN_PROVIDER_IDS.map((id) => [id]))('%s is counted with its own chat driver', (id) => {
    registerBuiltinChatDrivers({ antigravity: true, logDir: '/logs', clientVersion: '9.9.9' });
    const registered = resolveChatDriver(id);
    expect(registered?.provider).toBe(id);
    expect(scribeUsageDriverFor(id)).toBe(OWN_DRIVER[id]);
    expect(scribeUsageDriverFor(id)).toBe(registered?.id);
  });

  it('does not count Copilot or Antigravity runs with the Claude driver', () => {
    registerBuiltinChatDrivers({ antigravity: true, logDir: '/logs', clientVersion: '9.9.9' });
    expect(scribeUsageDriverFor('copilot-cli')).not.toBe('claude_agent_sdk');
    expect(scribeUsageDriverFor('antigravity-cli')).not.toBe('claude_agent_sdk');
  });

  it('labels a provider with no registered chat driver with the documented default', () => {
    registerBuiltinChatDrivers();
    // Antigravity registers only with its experimental provider.
    expect(scribeUsageDriverFor('antigravity-cli')).toBe('claude_agent_sdk');
    // 'github-copilot' is free text some synthesis paths normalize, never a CLI id.
    expect(scribeUsageDriverFor('github-copilot')).toBe('claude_agent_sdk');
    expect(scribeUsageDriverFor('unknown-cli')).toBe('claude_agent_sdk');
  });
});

describe('SCRIBE_FALLBACK_PROVIDER_IDS (#5481)', () => {
  it('holds only built-in CLI ids, each once', () => {
    for (const id of SCRIBE_FALLBACK_PROVIDER_IDS) expect(BUILTIN_PROVIDER_IDS as readonly string[]).toContain(id);
    expect(new Set(SCRIBE_FALLBACK_PROVIDER_IDS).size).toBe(SCRIBE_FALLBACK_PROVIDER_IDS.length);
  });

  it('tries Codex, then Claude, then the other stable built-ins, including copilot-cli', () => {
    expect(SCRIBE_FALLBACK_PROVIDER_IDS).toEqual(['codex-cli', 'claude-code', 'copilot-cli']);
    expect(SCRIBE_FALLBACK_PROVIDER_IDS).not.toContain('github-copilot');
  });

  it('leaves experimental providers to the user enabling them', () => {
    expect(SCRIBE_FALLBACK_PROVIDER_IDS.filter((id) => isExperimentalProvider(id))).toEqual([]);
  });
});
