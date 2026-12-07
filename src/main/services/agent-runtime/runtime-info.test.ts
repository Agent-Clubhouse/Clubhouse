import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  live: false,
  inflight: false,
  ptyRunning: false,
  config: null as null | { orchestrator?: string; runtimeMode?: 'chat' | 'terminal' },
  configError: null as Error | null,
  /** Providers with a chat driver. */
  drivers: new Set<string>(['claude-code', 'github-copilot']),
  /** Mode resolveRuntimeMode gives when the agent has no override (the flag and provider settings). */
  providerMode: 'chat' as 'chat' | 'terminal',
  /** The Chat flag. */
  chatOn: true,
  /** The agent's runtime, for live session meta. */
  runtime: undefined as undefined | Record<string, unknown>,
}));

vi.mock('./index', () => ({ isChatAgent: () => state.live, getAgentRuntime: () => state.runtime }));
vi.mock('./chat-spawn', () => ({ hasChatStartInFlight: () => state.inflight }));
vi.mock('./chat-drivers', () => ({ resolveChatDriver: (p: string) => (state.drivers.has(p) ? { id: 'driver', provider: p } : undefined) }));
vi.mock('../pty-manager', () => ({ isRunning: () => state.ptyRunning }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-config', () => ({
  getDurableConfig: vi.fn(async () => {
    if (state.configError) throw state.configError;
    return state.config;
  }),
}));
vi.mock('../chat-runtime-settings', () => ({
  isChatEnabled: () => state.chatOn,
  resolveRuntimeMode: (_provider: string, override?: 'chat' | 'terminal') => ({ mode: override ?? state.providerMode }),
}));

import { getAgentRuntimeInfo } from './runtime-info';
import { MINIMAL_CHAT_CAPABILITIES, type ChatCapabilities, type ChatEvent } from '../../../shared/chat';
import { getDurableConfig } from '../agent-config';

const waking = { projectPath: '/work/proj', starting: true };

describe('getAgentRuntimeInfo (#2206)', () => {
  it('offers no Chat switch with Chat off, even with a driver, and still reports a live chat', async () => {
    state.chatOn = false;
    state.providerMode = 'terminal';
    try {
      expect((await getAgentRuntimeInfo('a1', 'claude-code', {})).chatAvailable).toBe(false);
      state.live = true;
      expect(await getAgentRuntimeInfo('a1', 'claude-code', {})).toMatchObject({ chat: true, live: true, chatAvailable: false });
    } finally {
      state.chatOn = true;
      state.live = false;
      state.providerMode = 'chat';
    }
  });

  beforeEach(() => {
    Object.assign(state, { runtime: undefined, live: false, inflight: false, ptyRunning: false, config: null, configError: null, providerMode: 'chat' });
    state.drivers = new Set(['claude-code', 'github-copilot']);
    vi.mocked(getDurableConfig).mockClear();
  });

  it('is chat and live while a chat runtime runs the agent', async () => {
    state.live = true;
    expect(await getAgentRuntimeInfo('a1', 'claude-code')).toEqual({ chat: true, live: true, chatAvailable: true });
  });

  it('is chat, not live, while a chat start is in flight, even for older callers', async () => {
    state.inflight = true;
    expect(await getAgentRuntimeInfo('a1', 'claude-code')).toEqual({ chat: true, live: false, chatAvailable: true });
  });

  it('answers chat for a waking agent whose durable config resolves to chat', async () => {
    state.config = { orchestrator: 'github-copilot', runtimeMode: 'chat' };
    expect(await getAgentRuntimeInfo('a1', 'github-copilot', waking)).toEqual({ chat: true, live: false, chatAvailable: true });
    expect(getDurableConfig).toHaveBeenCalledWith('/work/proj', 'a1', { forLaunch: true });
  });

  it('uses the provider default when the agent has no override', async () => {
    state.config = { orchestrator: 'claude-code' };
    expect((await getAgentRuntimeInfo('a1', 'claude-code', waking)).chat).toBe(true);
    state.providerMode = 'terminal';
    expect((await getAgentRuntimeInfo('a1', 'claude-code', waking)).chat).toBe(false);
  });

  it('answers terminal for a waking terminal-mode agent', async () => {
    state.config = { orchestrator: 'claude-code', runtimeMode: 'terminal' };
    expect(await getAgentRuntimeInfo('a1', 'claude-code', waking)).toEqual({ chat: false, live: false, chatAvailable: true });
  });

  it('answers terminal when the provider has no chat driver', async () => {
    state.config = { orchestrator: 'codex-cli', runtimeMode: 'chat' };
    expect(await getAgentRuntimeInfo('a1', 'codex-cli', waking)).toEqual({ chat: false, live: false, chatAvailable: false });
  });

  it('answers terminal once a terminal runs it, so a chat start that fell back shows the terminal', async () => {
    state.config = { orchestrator: 'claude-code', runtimeMode: 'chat' };
    state.ptyRunning = true;
    expect((await getAgentRuntimeInfo('a1', 'claude-code', waking)).chat).toBe(false);
    expect(getDurableConfig).not.toHaveBeenCalled();
  });

  it('only reads the config while the agent is starting', async () => {
    state.config = { orchestrator: 'claude-code', runtimeMode: 'chat' };
    expect((await getAgentRuntimeInfo('a1', 'claude-code', { projectPath: '/work/proj', starting: false })).chat).toBe(false);
    expect((await getAgentRuntimeInfo('a1', 'claude-code')).chat).toBe(false);
    expect((await getAgentRuntimeInfo('a1', 'claude-code', { starting: true })).chat).toBe(false);
    expect(getDurableConfig).not.toHaveBeenCalled();
  });

  it('answers terminal when the agent or its config is missing', async () => {
    expect((await getAgentRuntimeInfo('a1', 'claude-code', waking)).chat).toBe(false);
    state.configError = new Error('unreadable');
    expect((await getAgentRuntimeInfo('a1', 'claude-code', waking)).chat).toBe(false);
  });
});

describe('live session meta (#4550 regression: paste refused, level Unknown)', () => {
  beforeEach(() => {
    Object.assign(state, { runtime: undefined, live: false, inflight: false, ptyRunning: false, config: null, configError: null, providerMode: 'chat' });
  });

  const caps = { ...MINIMAL_CHAT_CAPABILITIES, images: true, liveLevels: ['plan', 'ask'] } as ChatCapabilities;
  const ev = (seq: number, type: string, data: unknown): ChatEvent => ({ v: 2, agentId: 'a1', sessionId: 's9', seq, ts: seq, type, data } as ChatEvent);

  it("carries a live chat's capabilities, level, pickers and commands for its session", async () => {
    state.live = true;
    state.runtime = {
      kind: 'chat',
      getSessionId: () => 's9',
      getCapabilities: () => caps,
      getSessionControlEvents: () => [
        ev(1, 'session_started', { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/w', resumed: true, level: 'ask', capabilities: caps }),
        ev(2, 'session_info', { models: [{ id: 'm1' }], efforts: ['low'], levelNames: { plan: 'Plan' } }),
        ev(3, 'mode_changed', { level: 'plan' }),
        ev(4, 'commands_available', { commands: [{ name: 'review' }] }),
      ],
    };
    const info = await getAgentRuntimeInfo('a1', 'claude-code', {});
    expect(info.session).toEqual({
      sessionId: 's9', capabilities: caps, level: 'plan', levelNames: { plan: 'Plan' },
      model: null, models: [{ id: 'm1' }], efforts: ['low'], commands: [{ name: 'review' }],
    });
  });

  it('carries no session for a chat that is only starting, or a terminal agent', async () => {
    state.inflight = true;
    state.runtime = { kind: 'chat', getSessionId: () => 's9', getCapabilities: () => caps };
    expect((await getAgentRuntimeInfo('a1', 'claude-code', {})).session).toBeUndefined();
    state.inflight = false;
    state.live = true;
    state.runtime = { kind: 'pty' };
    expect((await getAgentRuntimeInfo('a1', 'claude-code', {})).session).toBeUndefined();
  });
});
