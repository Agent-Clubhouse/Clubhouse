import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CHAT_DRIVER_PREFERENCE_CASES, RUNTIME_PREFERENCE_CASES } from '../dispatcher/__fixtures__/runtime-preference-cases';

const state = vi.hoisted(() => ({
  live: false,
  inflight: false,
  ptyRunning: false,
  config: null as null | { id?: string; orchestrator?: string; runtimeMode?: 'chat' | 'terminal'; managed?: object; providerTransition?: object; worktreePath?: string; parentAgentId?: string; sandbox?: 'workspace-write' | 'danger-full-access'; approvalPolicy?: 'on-request' | 'never' },
  /** The project's "Agents run on". */
  projectOrchestrator: undefined as string | undefined,
  configError: null as Error | null,
  /** Providers with a chat driver. */
  drivers: new Set<string>(['claude-code', 'github-copilot']),
  /** The driver each lookup asked for. */
  lookups: [] as Array<[string, ChatDriverId | undefined]>,
  /** Each CLI's saved mode, for an agent with no override. */
  providerMode: 'chat' as 'chat' | 'terminal',
  /** The whole saved Chat / CLI setting, instead of `providerMode`. */
  providerRuntime: undefined as ChatRuntimeSettings | undefined,
  settingsReads: 0,
  /** The Chat flag. */
  chatOn: true,
  /** The agent's runtime, for live session meta. */
  runtime: undefined as undefined | Record<string, unknown>,
}));

vi.mock('./index', async (importOriginal) => ({
  ...await importOriginal<typeof import('./index')>(),
  isChatAgent: () => state.live,
  getAgentRuntime: () => state.runtime,
}));
vi.mock('./chat-spawn', async (importOriginal) => ({
  ...await importOriginal<typeof import('./chat-spawn')>(),
  hasChatStartInFlight: () => state.inflight,
}));
vi.mock('./chat-drivers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./chat-drivers')>(),
  resolveChatDriver: (p: string, preferred?: ChatDriverId): { id: string; provider: string } | undefined => {
    state.lookups.push([p, preferred]);
    return state.drivers.has(p) ? { id: 'driver', provider: p } : undefined;
  },
}));
vi.mock('../pty-manager', async (importOriginal) => ({
  ...await importOriginal<typeof import('../pty-manager')>(),
  isRunning: () => state.ptyRunning,
}));
vi.mock('../log-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('../log-service')>(),
  appLog: vi.fn(),
}));
vi.mock('../agent-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-config')>(),
  getDurableConfig: vi.fn(async () => {
    if (state.configError) throw state.configError;
    return state.config;
  }),
  updateDurableConfig: vi.fn(),
}));
vi.mock('../agent-registry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-registry')>(),
  readProjectOrchestrator: vi.fn(async () => state.projectOrchestrator),
}));
vi.mock('../chat-runtime-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../chat-runtime-settings')>(),
  isChatEnabled: () => state.chatOn,
  getSettings: () => {
    state.settingsReads++;
    return state.providerRuntime ?? Object.fromEntries(
      ['claude-code', 'github-copilot', 'codex-cli'].map((p) => [p, { mode: state.providerMode }]),
    );
  },
  saveSettings: vi.fn(),
}));
vi.mock('../free-agent-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../free-agent-settings')>(),
  getPermissionMode: () => 'skip-all' as const,
  saveSettings: vi.fn(),
}));

import { getAgentRuntimeInfo } from './runtime-info';
import { MINIMAL_CHAT_CAPABILITIES, type ChatCapabilities, type ChatDriverId, type ChatEvent, type ChatRuntimeSettings } from '../../../shared/chat';
import { getDurableConfig, updateDurableConfig } from '../agent-config';
import { readProjectOrchestrator } from '../agent-registry';
import { saveSettings as saveChatRuntimeSettings } from '../chat-runtime-settings';
import { saveSettings as saveAccessSettings } from '../free-agent-settings';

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

describe('next start from the launch plan (#5462)', () => {
  beforeEach(() => {
    Object.assign(state, {
      runtime: undefined, live: false, inflight: false, ptyRunning: false, config: null, configError: null,
      projectOrchestrator: undefined, providerMode: 'chat', chatOn: true,
    });
    state.drivers = new Set(['claude-code', 'github-copilot']);
    vi.mocked(getDurableConfig).mockClear();
    vi.mocked(readProjectOrchestrator).mockClear();
  });

  const chat = async (provider?: string): Promise<boolean> => (await getAgentRuntimeInfo('a1', provider, waking)).chat;

  it("uses the project's CLI for an agent with none saved", async () => {
    state.config = {};
    state.projectOrchestrator = 'codex-cli';
    expect(await chat('claude-code')).toBe(false);
    state.projectOrchestrator = 'github-copilot';
    state.drivers = new Set(['github-copilot']);
    expect(await chat()).toBe(true);
    expect(readProjectOrchestrator).toHaveBeenCalledWith('/work/proj');
  });

  it("keeps the saved CLI over the project's, without reading the project's", async () => {
    state.config = { orchestrator: 'claude-code' };
    state.projectOrchestrator = 'codex-cli';
    expect(await chat()).toBe(true);
    expect(readProjectOrchestrator).not.toHaveBeenCalled();
  });

  it('answers terminal for a managed provider transition, which no preview admits', async () => {
    const saved = { id: 'a1', orchestrator: 'codex-cli', managed: {}, worktreePath: '/work/wt' };
    state.drivers = new Set(['codex-cli']);
    state.config = saved;
    expect(await chat()).toBe(true);
    const providerTransition = { version: 2, delivery: 'read_only_managed', agentId: 'a1', provider: 'codex-cli' };
    for (const runtimeMode of ['chat', 'terminal'] as const) {
      state.config = { ...saved, runtimeMode, providerTransition };
      expect(await chat()).toBe(false);
    }
  });

  it('answers terminal with a terminal override, Chat off, or no chat driver', async () => {
    state.config = { orchestrator: 'claude-code', runtimeMode: 'terminal' };
    expect(await chat()).toBe(false);
    state.config = { orchestrator: 'claude-code', runtimeMode: 'chat' };
    state.chatOn = false;
    expect(await chat()).toBe(false);
    state.chatOn = true;
    state.drivers = new Set();
    expect(await chat()).toBe(false);
  });

  it("answers chat for a sleeping Codex helper with its own policy, without its parent's ceiling", async () => {
    state.drivers = new Set(['codex-cli', 'claude-code']);
    state.config = { orchestrator: 'codex-cli', parentAgentId: 'p', sandbox: 'workspace-write', approvalPolicy: 'on-request' };
    expect(await chat()).toBe(true);
    state.config = { orchestrator: 'codex-cli', parentAgentId: 'p', sandbox: 'danger-full-access', approvalPolicy: 'never' };
    expect(await chat()).toBe(true);
    // Another CLI has no mapping for these policies, so its start is still refused.
    state.config = { orchestrator: 'claude-code', parentAgentId: 'p', sandbox: 'workspace-write' };
    expect(await chat()).toBe(false);
  });

  it('writes no agent record or setting while reading', async () => {
    state.config = {};
    state.projectOrchestrator = 'claude-code';
    expect(await chat()).toBe(true);
    expect(getDurableConfig).toHaveBeenCalledWith('/work/proj', 'a1', { forLaunch: true });
    expect(readProjectOrchestrator).toHaveBeenCalledWith('/work/proj');
    vi.mocked(readProjectOrchestrator).mockClear();
    state.config = { orchestrator: 'claude-code' };
    expect(await chat()).toBe(true);
    expect(readProjectOrchestrator).not.toHaveBeenCalled();
    expect(updateDurableConfig).not.toHaveBeenCalled();
    expect(saveChatRuntimeSettings).not.toHaveBeenCalled();
    expect(saveAccessSettings).not.toHaveBeenCalled();
  });
});

describe('chat driver preference from the launch plan (#5462)', () => {
  beforeEach(() => {
    Object.assign(state, {
      runtime: undefined, live: false, inflight: false, ptyRunning: false, config: null, configError: null, projectOrchestrator: undefined,
    });
    return () => { Object.assign(state, { chatOn: true, providerRuntime: undefined, drivers: new Set(['claude-code', 'github-copilot']) }); };
  });

  it.each([...RUNTIME_PREFERENCE_CASES, ...CHAT_DRIVER_PREFERENCE_CASES])('$name', async ({ provider, runtimeMode, chatEnabled, providerRuntime, mode, driver }) => {
    Object.assign(state, { chatOn: chatEnabled, providerRuntime, drivers: new Set([provider]), lookups: [], settingsReads: 0 });
    state.config = { orchestrator: provider, ...(runtimeMode && { runtimeMode }) };
    expect(await getAgentRuntimeInfo('a1', provider, waking)).toEqual({ chat: mode === 'chat', live: false, chatAvailable: chatEnabled });
    // Once for the switch, which isn't looked up with Chat off, and once for the next start.
    expect(state.lookups).toEqual(chatEnabled ? [[provider, driver], [provider, driver]] : [[provider, undefined]]);
    expect(state.settingsReads).toBe(chatEnabled ? 2 : 0);
  });

  it("looks up the project's CLI and its driver for an agent with none saved", async () => {
    Object.assign(state, {
      config: {}, projectOrchestrator: 'codex-cli', drivers: new Set(['codex-cli']), lookups: [],
      providerRuntime: { 'claude-code': { mode: 'terminal', driver: 'claude_stream_json' }, 'codex-cli': { mode: 'chat', driver: 'codex_app_server' } },
    });
    expect((await getAgentRuntimeInfo('a1', undefined, waking)).chat).toBe(true);
    expect(state.lookups).toEqual([['claude-code', 'claude_stream_json'], ['codex-cli', 'codex_app_server']]);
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
