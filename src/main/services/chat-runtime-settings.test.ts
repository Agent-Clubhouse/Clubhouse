import { describe, it, expect, vi, beforeEach } from 'vitest';

const flags = vi.hoisted(() => ({ value: {} as Record<string, boolean> }));
vi.mock('./experimental-settings', () => ({
  getSettings: () => flags.value,
  isGraduatedFeatureOn: (key: string) => (flags.value as Record<string, boolean>)[key] !== false,
}));
const preview = vi.hoisted(() => ({ value: true }));
vi.mock('./preview-eligible', () => ({ isPreviewEligible: () => preview.value }));
const stored = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('./settings-store', () => ({
  peekStoredSettingsSync: () => 'missing',
  createSettingsStore: () => ({ get: () => stored.value, save: async (v: Record<string, unknown>) => { stored.value = v; } }),
}));

import { cleanRuntimeSettings, isChatEnabled } from './chat-runtime-settings';
import { resolveLaunchRuntimePreference } from './agent-runtime/launch-runtime-preference';

beforeEach(() => { flags.value = {}; stored.value = {}; preview.value = true; });

describe('chat runtime settings', () => {
  it('uses the terminal for everything, overrides included, while the flag is saved off', () => {
    flags.value = { chat: false };
    stored.value = { 'claude-code': { mode: 'chat' } };
    expect(isChatEnabled()).toBe(false);
    expect(resolveLaunchRuntimePreference('claude-code', 'chat')).toEqual({ mode: 'terminal' });
  });

  it.each([[true], [false]])('is the same in every build (preview-eligible: %s)', (eligible) => {
    preview.value = eligible;
    expect(isChatEnabled()).toBe(true);
    expect(resolveLaunchRuntimePreference('codex-cli')).toEqual({ mode: 'chat' });
    flags.value = { chat: false };
    expect(isChatEnabled()).toBe(false);
    expect(resolveLaunchRuntimePreference('codex-cli')).toEqual({ mode: 'terminal' });
  });

  it('defaults providers to chat with the flag missing or saved on', () => {
    expect(resolveLaunchRuntimePreference('codex-cli')).toEqual({ mode: 'chat' });
    flags.value = { chat: true };
    expect(resolveLaunchRuntimePreference('codex-cli')).toEqual({ mode: 'chat' });
  });

  it('lets a saved agent override and provider choice win over the default', () => {
    stored.value = { 'claude-code': { mode: 'terminal' } };
    expect(resolveLaunchRuntimePreference('claude-code')).toEqual({ mode: 'terminal' });
    expect(resolveLaunchRuntimePreference('claude-code', 'chat')).toEqual({ mode: 'chat' });
    stored.value = {};
    expect(resolveLaunchRuntimePreference('claude-code', 'terminal')).toEqual({ mode: 'terminal' });
  });

  it('honours the provider setting, its driver and a per-agent override', () => {
    flags.value = { chat: true };
    stored.value = { 'claude-code': { mode: 'terminal', driver: 'claude_agent_sdk' } };
    expect(resolveLaunchRuntimePreference('claude-code')).toEqual({ mode: 'terminal', driver: 'claude_agent_sdk' });
    expect(resolveLaunchRuntimePreference('claude-code', 'chat')).toEqual({ mode: 'chat', driver: 'claude_agent_sdk' });
  });

  it('counts a saved choice of the removed stream-json driver as none, and leaves it on disk (#5498)', () => {
    flags.value = { chat: true };
    for (const mode of ['chat', 'terminal'] as const) {
      stored.value = { 'claude-code': { mode, driver: 'claude_stream_json' } };
      const original = structuredClone(stored.value);
      expect(resolveLaunchRuntimePreference('claude-code')).toEqual({ mode });
      expect(stored.value).toEqual(original);
      expect(cleanRuntimeSettings(stored.value)).toEqual(original);
    }
  });

  describe('Copilot always gets the SDK driver (#2868)', () => {
    it.each([true, false])('whatever an older build saved, in preview=%s', (eligible) => {
      preview.value = eligible;
      for (const oldFlags of [{}, { copilotSdk: false }, { copilotSdk: true }, { copilotLegacyAcp: true }, { copilotLegacyAcp: true, copilotSdk: false }]) {
        for (const driver of [undefined, 'copilot_acp', 'copilot_sdk']) {
          flags.value = oldFlags;
          stored.value = { 'copilot-cli': { mode: 'chat', driver } };
          const original = structuredClone(stored.value);
          expect(resolveLaunchRuntimePreference('copilot-cli')).toEqual({ mode: 'chat', driver: 'copilot_sdk' });
          // The saved preference stays on disk for a downgrade.
          expect(stored.value).toEqual(original);
        }
      }
    });

    it('keeps unrelated preferences and the per-agent mode', () => {
      stored.value = { 'copilot-cli': { mode: 'terminal', driver: 'copilot_acp' }, 'claude-code': { mode: 'chat', driver: 'claude_agent_sdk' } };
      flags.value = { copilotLegacyAcp: true };
      expect(resolveLaunchRuntimePreference('copilot-cli', 'chat')).toEqual({ mode: 'chat', driver: 'copilot_sdk' });
      expect(resolveLaunchRuntimePreference('copilot-cli').mode).toBe('terminal');
      expect(resolveLaunchRuntimePreference('claude-code')).toEqual({ mode: 'chat', driver: 'claude_agent_sdk' });
    });

    it('honors Chat off', () => {
      flags.value = { chat: false };
      expect(resolveLaunchRuntimePreference('copilot-cli')).toEqual({ mode: 'terminal' });
    });
  });
});
