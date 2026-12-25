import { afterEach, describe, expect, it, vi } from 'vitest';

const { codexCtorSpy, codexProbeSpy } = vi.hoisted(() => ({
  codexCtorSpy: vi.fn(),
  codexProbeSpy: vi.fn(),
}));

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../orchestrators/adapters/codex-chat-driver', () => ({
  CodexChatDriver: class MockCodexChatDriver {
    readonly id = 'codex_app_server' as const;
    readonly provider = 'codex-cli';
    constructor(public readonly deps: { onLog?: (l: string, m: string, meta?: Record<string, unknown>) => void }) {
      codexCtorSpy(deps);
    }
    probe = codexProbeSpy;
    start = vi.fn();
  },
}));

import { lazyChatDriver, registerBuiltinChatDrivers } from './builtin-chat-drivers';
import { appLog } from '../log-service';
import { clearChatDrivers, listChatDrivers, resolveChatDriver } from './chat-drivers';
import { MINIMAL_CHAT_CAPABILITIES, type ChatDriver, type ChatDriverId, type ChatDriverProbe } from '../../../shared/chat';

describe('registerBuiltinChatDrivers', () => {
  afterEach(() => {
    clearChatDrivers();
    vi.clearAllMocks();
  });

  it('registers one driver for each built-in CLI: the Agent SDK for claude-code', () => {
    registerBuiltinChatDrivers();
    expect(listChatDrivers().map((d) => `${d.provider}:${d.id}`)).toEqual([
      'claude-code:claude_agent_sdk',
      'codex-cli:codex_app_server',
      'copilot-cli:copilot_sdk',
    ]);
    expect(resolveChatDriver('claude-code')?.id).toBe('claude_agent_sdk');
  });

  it('lazily loads the Codex app-server driver for codex-cli, logging under core:chat:codex', async () => {
    registerBuiltinChatDrivers();
    const codex = resolveChatDriver('codex-cli');
    expect(codex?.id).toBe('codex_app_server');
    expect(resolveChatDriver('codex-cli', 'codex_app_server')).toBe(codex);
    // Registration alone does not construct the driver.
    expect(codexCtorSpy).not.toHaveBeenCalled();

    const probeResult: ChatDriverProbe = {
      handshakeOk: true,
      capabilities: MINIMAL_CHAT_CAPABILITIES,
    };
    codexProbeSpy.mockResolvedValue(probeResult);

    await expect(codex!.probe('/usr/bin/codex')).resolves.toEqual(probeResult);
    expect(codexCtorSpy).toHaveBeenCalledTimes(1);

    // The driver's logger is wired to appLog under its own namespace.
    const deps = codexCtorSpy.mock.calls[0][0] as { onLog: (l: 'warn', m: string, meta?: Record<string, unknown>) => void };
    deps.onLog('warn', 'Ignoring extraArgs', { dropped: ['--full-auto'] });
    deps.onLog('warn', 'no meta');
    expect(appLog).toHaveBeenCalledWith('core:chat:codex', 'warn', 'Ignoring extraArgs', { meta: { dropped: ['--full-auto'] } });
    expect(appLog).toHaveBeenCalledWith('core:chat:codex', 'warn', 'no meta', undefined);
  });

  it('registers only the SDK driver for Copilot; the removed ACP id resolves to nothing (#2868)', () => {
    registerBuiltinChatDrivers();
    expect(resolveChatDriver('copilot-cli')?.id).toBe('copilot_sdk');
    expect(resolveChatDriver('copilot-cli', 'copilot_sdk')?.id).toBe('copilot_sdk');
    expect(resolveChatDriver('copilot-cli', 'copilot_acp' as ChatDriverId)).toBeUndefined();
    expect(listChatDrivers().filter((d) => d.provider === 'copilot-cli')).toHaveLength(1);
  });

  it('registers no Antigravity driver unless asked, exactly as before', () => {
    registerBuiltinChatDrivers();
    registerBuiltinChatDrivers({ antigravity: false });
    expect(resolveChatDriver('antigravity-cli')).toBeUndefined();
    expect(listChatDrivers().some((d) => d.provider === 'antigravity-cli')).toBe(false);
  });

  it('registers the Antigravity ACP driver with its provider: chosen by default (#3797)', () => {
    const unregister = registerBuiltinChatDrivers({ antigravity: true, logDir: '/logs', clientVersion: '9.9.9' });
    const agy = resolveChatDriver('antigravity-cli');
    expect(agy?.id).toBe('antigravity_acp');
    // The existing providers' drivers are unchanged.
    expect(listChatDrivers().filter((d) => d.provider !== 'antigravity-cli').map((d) => d.id)).toEqual(['claude_agent_sdk', 'codex_app_server', 'copilot_sdk']);
    unregister();
    expect(resolveChatDriver('antigravity-cli')).toBeUndefined();
  });

  it('unregisters what it registered', () => {
    const unregister = registerBuiltinChatDrivers();
    unregister();
    expect(listChatDrivers()).toEqual([]);
  });
});

describe('lazyChatDriver', () => {
  it('loads once, caches across calls, and retries after a load failure', async () => {
    const probe = vi.fn(async () => ({ handshakeOk: true, capabilities: MINIMAL_CHAT_CAPABILITIES }));
    const start = vi.fn(async () => ({} as never));
    const impl: ChatDriver = { id: 'claude_agent_sdk', provider: 'claude-code', probe, start };
    let attempts = 0;
    const load = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('chunk load failed');
      return impl;
    });

    const driver = lazyChatDriver('claude_agent_sdk', 'claude-code', load);
    expect(load).not.toHaveBeenCalled();

    await expect(driver.probe('/bin/claude')).rejects.toThrow('chunk load failed');
    await expect(driver.probe('/bin/claude')).resolves.toMatchObject({ handshakeOk: true });
    await driver.start({} as never);

    expect(load).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
