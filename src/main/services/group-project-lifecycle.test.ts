import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mockIsStopping = vi.hoisted(() => vi.fn((_id?: unknown) => false));
vi.mock('./group-project-host', async () =>
  (await import('./__tests__/group-project-host-passthrough')).passthroughHostModule());
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/tmp/test-clubhouse',
  },
}));

const store = new Map<string, string>();
vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  access: vi.fn(async (p: string) => {
    if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  readFile: vi.fn(async (p: string) => {
    const data = store.get(p);
    if (!data) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return data;
  }),
  writeFile: vi.fn(async (p: string, content: string) => {
    store.set(p, content);
  }),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));
vi.mock('./settings-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('./settings-store')>(),
  replaceFile: vi.fn(async (file: string, body: string) => {
    const fsp = await import('fs/promises');
    await fsp.writeFile(file, body, 'utf-8');
  }),
}));

const mockPtyWrite = vi.fn();
const mockIsRunning = vi.fn().mockReturnValue(false);
vi.mock('./clubhouse-mcp/mcp-call-gate', async (original) => ({ ...await original<typeof import('./clubhouse-mcp/mcp-call-gate')>(), mcpCallAccess: () => 'open' }));

vi.mock('./pty-manager', () => ({
  write: (...args: unknown[]) => mockPtyWrite(...args),
  isRunning: (...args: unknown[]) => mockIsRunning(...args),
  isStopping: (...args: unknown[]) => mockIsStopping(...args),
}));

const mockGetAgentOrchestrator = vi.fn<(id: string) => string | undefined>(() => undefined);
vi.mock('./agent-registry', () => {
  const registrations = new Map<string, unknown>();
  return {
    agentRegistry: {
      get: (id: string) => registrations.get(id),
      register: (id: string, reg: unknown) => registrations.set(id, reg),
      untrack: (id: string) => registrations.delete(id),
    },
    getAgentOrchestrator: (...args: unknown[]) => mockGetAgentOrchestrator(args[0] as string),
  };
});

const mockGetProvider = vi.fn(() => undefined);
vi.mock('../orchestrators/registry', () => ({
  getProvider: (...args: unknown[]) => mockGetProvider(args[0]),
}));

import { bindingManager } from './clubhouse-mcp/binding-manager';
import { getBulletinBoard, _resetAllBoardsForTesting } from './group-project-bulletin';
import { groupProjectRegistry } from './group-project-registry';
import { agentRegistry } from './agent-registry';
import { applyPersistedBinding, _resetPersistedBindingSourcesForTesting } from './persisted-bindings';
import {
  initGroupProjectLifecycle,
  injectPtyMessage,
  _resetLifecycleForTesting,
  _recentLeavesForTesting,
} from './group-project-lifecycle';

describe('GroupProjectLifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store.clear();
    mockPtyWrite.mockClear();
    mockIsRunning.mockReturnValue(false);
    mockGetAgentOrchestrator.mockReturnValue(undefined);
    mockGetProvider.mockReturnValue(undefined);
    bindingManager._resetForTesting();
    _resetAllBoardsForTesting();
    _resetLifecycleForTesting();
    _resetPersistedBindingSourcesForTesting();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('does not write a group-project message into a plain shell running under the agent\'s id', async () => {
    const { registerShellSessionLookup } = await import('./pty-shell-sessions');
    mockIsRunning.mockReturnValue(true);
    registerShellSessionLookup((id) => id === 'agent-1');
    try {
      mockPtyWrite.mockClear();
      injectPtyMessage('agent-1', 'Read a new post');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockPtyWrite).not.toHaveBeenCalled();
    } finally {
      registerShellSessionLookup(() => false);
      mockIsRunning.mockReturnValue(false);
    }
  });

  it('does not write a group-project message into a terminal that is shutting down', () => {
    mockIsStopping.mockReturnValue(true);
    try {
      injectPtyMessage('agent-1', 'Read a new post');
      expect(mockPtyWrite).not.toHaveBeenCalled();
    } finally {
      mockIsStopping.mockReturnValue(false);
    }
  });

  it('does not type a group-project message, or press Enter after it, while the CLI shows its own prompt', async () => {
    const { terminalPromptState } = await import('./terminal-prompt-state');
    try {
      terminalPromptState.hookTimedOut('agent-1');
      injectPtyMessage('agent-1', 'Read a new post');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockPtyWrite).not.toHaveBeenCalled();

      terminalPromptState.clear('agent-1');
      injectPtyMessage('agent-1', 'Read a new post');
      terminalPromptState.hookTimedOut('agent-1');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockPtyWrite.mock.calls.map((call) => call[1])).toEqual([expect.stringContaining('Read a new post')]);
    } finally { terminalPromptState.clear('agent-1'); }
  });

  it('posts join event when agent binds to group project', async () => {
    initGroupProjectLifecycle();

    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    // Drain the mocked lifecycle work without waiting on wall time.
    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_123');
    const messages = await board.getTopicMessages('system');
    expect(messages).toHaveLength(1);
    expect(messages[0].sender).toBe('system');
    expect(messages[0].body).toContain('robin');
    expect(messages[0].body).toContain('joined');
    // Should include project identifier (falls back to ID when project not in registry)
    expect(messages[0].body).toContain('gp_123');
  });

  it('posts leave event when agent unbinds from group project', async () => {
    initGroupProjectLifecycle();

    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    await vi.advanceTimersByTimeAsync(50);

    bindingManager.unbind('agent-1', 'gp_123');

    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_123');
    const messages = await board.getTopicMessages('system');
    expect(messages).toHaveLength(2);
    expect(messages[1].body).toContain('robin');
    expect(messages[1].body).toContain('left');
    // Should include project identifier
    expect(messages[1].body).toContain('gp_123');
  });

  it('is idempotent — does not double-post on repeated calls', async () => {
    initGroupProjectLifecycle();
    initGroupProjectLifecycle(); // second call should be no-op

    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_123');
    const messages = await board.getTopicMessages('system');
    expect(messages).toHaveLength(1);
  });

  it('does not inject welcome message into agent PTY on join', async () => {
    initGroupProjectLifecycle();

    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    await vi.advanceTimersByTimeAsync(250);

    // Should NOT inject any welcome message into the PTY
    const calls = mockPtyWrite.mock.calls;
    const welcomeCall = calls.find(
      (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('Group Project notification'),
    );
    expect(welcomeCall).toBeUndefined();
  });


  it('uses orchestrator-specific paste timing for PTY injection', async () => {

    // Simulate a Copilot CLI agent with 800ms paste timing
    mockGetAgentOrchestrator.mockReturnValue('copilot-cli');
    mockGetProvider.mockReturnValue({
      getPasteSubmitTiming: () => ({ initialDelayMs: 800, retryDelayMs: 600, finalCheckDelayMs: 400 }),
    });

    injectPtyMessage('agent-ghcp', 'Read the new board post');
    expect(mockPtyWrite).toHaveBeenCalledWith('agent-ghcp', expect.stringContaining('Read the new board post'));
    mockPtyWrite.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    const earlyEnter = mockPtyWrite.mock.calls.find(
      (c: unknown[]) => c[1] === '\r',
    );
    expect(earlyEnter).toBeUndefined();

    await vi.advanceTimersByTimeAsync(700);
    const lateEnter = mockPtyWrite.mock.calls.find(
      (c: unknown[]) => c[1] === '\r',
    );
    expect(lateEnter).toBeDefined();
  });

  it('includes project name in join bulletin message when project exists', async () => {
    const project = await groupProjectRegistry.create('Alpha Squad');

    initGroupProjectLifecycle();

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    await vi.advanceTimersByTimeAsync(250);

    // No welcome PTY message should be injected
    const calls = mockPtyWrite.mock.calls;
    const welcomeCall = calls.find(
      (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('Group Project notification'),
    );
    expect(welcomeCall).toBeUndefined();

    // Join bulletin message should include project name
    const board = getBulletinBoard(project.id);
    const messages = await board.getTopicMessages('system');
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toContain('Alpha Squad');
  });






  it('suppresses spurious rejoin when agent is not running', async () => {
    initGroupProjectLifecycle();

    // Agent joins
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    // Agent leaves
    bindingManager.unbind('agent-1', 'gp_123');
    await vi.advanceTimersByTimeAsync(50);

    // Spurious re-bind (e.g., from canvas wire restore) — agent is NOT running
    mockIsRunning.mockReturnValue(false);
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_123');
    const messages = await board.getTopicMessages('system');
    // Should have: joined, left — but NOT a second join
    expect(messages).toHaveLength(2);
    expect(messages[0].body).toContain('joined');
    expect(messages[1].body).toContain('left');

    // The stale binding should have been retracted
    const bindings = bindingManager.getBindingsForAgent('agent-1');
    const gpBindings = bindings.filter(b => b.targetId === 'gp_123');
    expect(gpBindings).toHaveLength(0);
  });

  it('allows rejoin when agent is verified running', async () => {
    initGroupProjectLifecycle();

    // Agent joins
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    // Agent leaves
    bindingManager.unbind('agent-1', 'gp_123');
    await vi.advanceTimersByTimeAsync(50);

    // Re-bind — agent IS running (legitimate reconnect)
    mockIsRunning.mockReturnValue(true);
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_123');
    const messages = await board.getTopicMessages('system');
    // Should have: joined, left, joined (legitimate)
    expect(messages).toHaveLength(3);
    expect(messages[2].body).toContain('joined');
  });

  it('allows rejoin when agent has a registered runtime (headless)', async () => {
    initGroupProjectLifecycle();

    // Agent joins
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    // Agent leaves
    bindingManager.unbind('agent-1', 'gp_123');
    await vi.advanceTimersByTimeAsync(50);

    // Re-bind — agent is in registry (headless mode, no PTY)
    mockIsRunning.mockReturnValue(false);
    agentRegistry.register('agent-1', {
      projectPath: '/test',
      orchestrator: 'claude-code',
      runtime: 'headless',
    });

    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_123');
    const messages = await board.getTopicMessages('system');
    // Should have: joined, left, joined (agent is registered)
    expect(messages).toHaveLength(3);
    expect(messages[2].body).toContain('joined');

    agentRegistry.untrack('agent-1');
  });

  it('allows rejoin after debounce window expires', async () => {
    initGroupProjectLifecycle();

    // Agent joins
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    // Agent leaves
    bindingManager.unbind('agent-1', 'gp_123');
    await vi.advanceTimersByTimeAsync(50);

    // Simulate debounce window having expired by backdating the leave timestamp
    _recentLeavesForTesting.set('agent-1:gp_123', Date.now() - 60_000);

    // Re-bind — agent is NOT running, but debounce window expired
    mockIsRunning.mockReturnValue(false);
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_123');
    const messages = await board.getTopicMessages('system');
    // Should have: joined, left, joined (debounce window expired)
    expect(messages).toHaveLength(3);
    expect(messages[2].body).toContain('joined');
  });

  it('records leave timestamp for debouncing', async () => {
    initGroupProjectLifecycle();

    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    await vi.advanceTimersByTimeAsync(50);

    bindingManager.unbind('agent-1', 'gp_123');
    await vi.advanceTimersByTimeAsync(50);

    expect(_recentLeavesForTesting.has('agent-1:gp_123')).toBe(true);
    const ts = _recentLeavesForTesting.get('agent-1:gp_123')!;
    expect(Date.now() - ts).toBeLessThan(5000);
  });

  it('auto-creates a protected inbox channel when an agent joins', async () => {
    initGroupProjectLifecycle();

    bindingManager.bind('agent-1', {
      targetId: 'gp_inbox',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'Robin',
    });

    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_inbox');
    const digest = await board.getDigest();
    const inbox = digest.find(d => d.topic === 'inbox-robin');
    expect(inbox).toBeDefined();
    expect(inbox!.isProtected).toBe(true);
  });

  it('retrofits general/control channels when an agent joins a pre-existing project', async () => {
    initGroupProjectLifecycle();

    // Simulate a project that was created before the channel redesign — no
    // ensureProjectChannels has run because we're binding directly to a raw id.
    bindingManager.bind('agent-1', {
      targetId: 'gp_legacy',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    await vi.advanceTimersByTimeAsync(50);

    const board = getBulletinBoard('gp_legacy');
    const digest = await board.getDigest();
    const topics = digest.map(d => d.topic);
    expect(topics).toContain('general');
    expect(topics).toContain('control');
  });


  describe('bindings restored at startup (#1544)', () => {
    const restore = (agentId: string, projectId: string, agentName: string) =>
      applyPersistedBinding({ agentId, targetId: projectId, targetKind: 'group-project', label: 'GP', agentName });


    it('still announces a member the user draws afterwards', async () => {
      initGroupProjectLifecycle();
      restore('agent-1', 'gp_r', 'robin');
      bindingManager.bind('agent-2', { targetId: 'gp_r', targetKind: 'group-project', label: 'GP', agentName: 'finch' });
      await vi.advanceTimersByTimeAsync(50);

      const messages = await getBulletinBoard('gp_r').getTopicMessages('system');
      expect(messages.map((m) => m.body)).toEqual([expect.stringContaining('finch joined')]);
    });

    it('announces a restored member that leaves and is drawn again', async () => {
      initGroupProjectLifecycle();
      restore('agent-1', 'gp_r', 'robin');
      await vi.advanceTimersByTimeAsync(50);
      bindingManager.unbind('agent-1', 'gp_r');
      _recentLeavesForTesting.clear();
      await vi.advanceTimersByTimeAsync(50);
      bindingManager.bind('agent-1', { targetId: 'gp_r', targetKind: 'group-project', label: 'GP', agentName: 'robin' });
      await vi.advanceTimersByTimeAsync(50);

      const bodies = (await getBulletinBoard('gp_r').getTopicMessages('system')).map((m) => m.body);
      expect(bodies.filter((b) => b.includes('joined'))).toHaveLength(1);
    });
  });
});

vi.mock('./agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-runtime')>();
  return { ...actual, getAgentRuntime: vi.fn(actual.getAgentRuntime) };
});
import { getAgentRuntime } from './agent-runtime';
import { AgentStoppingError } from './agent-runtime/agent-stopping';

it.each(['sent', 'asleep', 'stopping', 'error'] as const)('chat lifecycle injection: %s', async (mode) => {
  const { appLog } = await import('./log-service');
  vi.mocked(appLog).mockClear();
  const sendMessage = vi.fn(async () => {
    if (mode === 'stopping') throw new AgentStoppingError('chat');
    if (mode === 'error') throw new Error('ordinary failure');
    return { delivery: 'prompt' as const };
  });
  vi.mocked(getAgentRuntime).mockReturnValueOnce({ agentId: 'chat', kind: 'chat', isRunning: () => mode !== 'asleep', getState: () => 'idle', sendMessage } as never);
  injectPtyMessage('chat', 'hello');
  // Drain delivery, its outcome handler, and the existing warning boundary.
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (mode === 'sent') {
    expect(sendMessage).toHaveBeenCalledWith('hello', { source: 'group_project' });
    expect(appLog).not.toHaveBeenCalled();
  } else {
    if (mode === 'asleep') expect(sendMessage).not.toHaveBeenCalled();
    const error = mode === 'asleep' ? 'Agent chat is not running' : mode === 'stopping' ? new AgentStoppingError('chat').message : 'ordinary failure';
    expect(appLog).toHaveBeenCalledWith('core:group-project', 'warn', 'Chat injection failed', { meta: { agentId: 'chat', error } });
  }
});
