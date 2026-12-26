import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatDriver, ChatDriverId } from '../../../shared/chat';
import { clearChatDrivers, listChatDrivers, registerChatDriver, resolveChatDriver } from './chat-drivers';

function driver(id: ChatDriverId, provider: string): ChatDriver {
  return { id, provider, probe: vi.fn(), start: vi.fn() };
}

afterEach(clearChatDrivers);

describe('chat driver registration', () => {
  it('replaces in place and disposes only the current registration for that ID', () => {
    const original = driver('claude_agent_sdk', 'claude-code');
    const fallback = driver('claude_stream_json', original.provider);
    const replacement = driver(original.id, original.provider);
    const disposeOriginal = registerChatDriver(original);
    registerChatDriver(fallback);
    const disposeReplacement = registerChatDriver(replacement);
    expect(resolveChatDriver(original.provider)).toBe(replacement);
    disposeOriginal();
    expect(resolveChatDriver(original.provider)).toBe(replacement);
    disposeReplacement();
    disposeReplacement();
    expect(listChatDrivers()).toEqual([fallback]);
    expect(resolveChatDriver(original.provider)).toBe(fallback);
  });

  it('lists a fresh snapshot and clears all registrations', () => {
    const first = driver('codex_app_server', 'codex-cli');
    const second = driver('copilot_sdk', 'copilot-cli');
    registerChatDriver(first);
    registerChatDriver(second);
    const snapshot = listChatDrivers();
    expect(snapshot).toEqual([first, second]);
    expect(snapshot[0]).toBe(first);
    expect(listChatDrivers()).not.toBe(snapshot);
    clearChatDrivers();
    expect(listChatDrivers()).toEqual([]);
    expect(snapshot).toEqual([first, second]);
  });
});

describe('chat driver resolution', () => {
  it('requires the fixed Copilot driver by default but allows an explicit same-provider override', () => {
    const alternate = driver('claude_stream_json', 'copilot-cli');
    const fixed = driver('copilot_sdk', 'copilot-cli');
    registerChatDriver(alternate);
    expect(resolveChatDriver('copilot-cli')).toBeUndefined();
    registerChatDriver(fixed);
    expect(resolveChatDriver('copilot-cli')).toBe(fixed);
    expect(resolveChatDriver('copilot-cli', alternate.id)).toBe(alternate);
  });

  it('does not fall back to the fixed driver when an explicit choice is missing or belongs elsewhere', () => {
    registerChatDriver(driver('copilot_sdk', 'copilot-cli'));
    registerChatDriver(driver('codex_app_server', 'codex-cli'));
    expect(resolveChatDriver('copilot-cli', 'codex_app_server')).toBeUndefined();
    expect(resolveChatDriver('copilot-cli', 'claude_agent_sdk')).toBeUndefined();
  });

  it('checks the provider even when the selected ID is the fixed one', () => {
    registerChatDriver(driver('copilot_sdk', 'codex-cli'));
    expect(resolveChatDriver('copilot-cli')).toBeUndefined();
  });

  it('prefers a matching driver and otherwise falls back in provider registration order', () => {
    const other = driver('codex_app_server', 'codex-cli');
    const first = driver('claude_agent_sdk', 'claude-code');
    const second = driver('claude_stream_json', 'claude-code');
    registerChatDriver(other);
    registerChatDriver(first);
    registerChatDriver(second);
    expect(resolveChatDriver('claude-code', second.id)).toBe(second);
    expect(resolveChatDriver('claude-code', other.id)).toBe(first);
    expect(resolveChatDriver('claude-code', 'antigravity_acp')).toBe(first);
    expect(resolveChatDriver('claude-code')).toBe(first);
    expect(resolveChatDriver('unregistered')).toBeUndefined();
  });
});
