import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted mocks (vi.mock factories are hoisted above imports) ────────────

const {
  mockLoadProjects,
  mockLoadNotificationSettings,
  mockLoadTheme,
  mockLoadOrchestratorSettings,
  mockCheckOrchestratorAvailability,
  mockOrchestratorAvailability,
  mockLoadLoggingSettings,
  mockLoadHeadlessSettings,
  mockLoadBadgeSettings,
  mockLoadSessionSettings,
  mockLoadUpdateSettings,
  mockCheckWhatsNew,
  mockCleanupRemovedOnboarding,
  mockInitBadgeSideEffects,
  mockInitializePluginSystem,
  mockStartWelcomeTour,
  mockRendererLog,
  mockMarkRendererReady,
  mockProcessResumeQueue,
  mockProjects,
} = vi.hoisted(() => ({
  mockProjects: [] as { id: string; path: string }[],
  mockLoadProjects: vi.fn().mockResolvedValue(undefined),
  mockLoadNotificationSettings: vi.fn().mockResolvedValue(undefined),
  mockLoadTheme: vi.fn().mockResolvedValue(undefined),
  mockLoadOrchestratorSettings: vi.fn().mockResolvedValue(undefined),
  mockCheckOrchestratorAvailability: vi.fn().mockResolvedValue(undefined),
  mockOrchestratorAvailability: {} as Record<string, { available: boolean; error?: string }>,
  mockLoadLoggingSettings: vi.fn().mockResolvedValue(undefined),
  mockLoadHeadlessSettings: vi.fn().mockResolvedValue(undefined),
  mockLoadBadgeSettings: vi.fn().mockResolvedValue(undefined),
  mockLoadSessionSettings: vi.fn().mockResolvedValue(undefined),
  mockLoadUpdateSettings: vi.fn().mockResolvedValue(undefined),
  mockCheckWhatsNew: vi.fn(),
  mockCleanupRemovedOnboarding: vi.fn(() => false),
  mockInitBadgeSideEffects: vi.fn(),
  mockInitializePluginSystem: vi.fn().mockResolvedValue(undefined),
  mockStartWelcomeTour: vi.fn().mockResolvedValue(false),
  mockRendererLog: vi.fn(),
  mockMarkRendererReady: vi.fn(),
  mockProcessResumeQueue: vi.fn(),
}));

vi.mock('./telemetry', async (importOriginal) => ({
  ...await importOriginal<typeof import('./telemetry')>(),
  markRendererReady: mockMarkRendererReady,
}));

vi.mock('./services/resume-queue', () => ({
  processResumeQueue: mockProcessResumeQueue,
}));

vi.mock('./stores/projectStore', () => ({
  useProjectStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ loadProjects: mockLoadProjects, projects: mockProjects })),
  }),
}));

vi.mock('./stores/notificationStore', () => ({
  useNotificationStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ loadSettings: mockLoadNotificationSettings })),
  }),
}));

vi.mock('./stores/themeStore', () => ({
  useThemeStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ loadTheme: mockLoadTheme })),
  }),
}));

vi.mock('./stores/orchestratorStore', () => ({
  useOrchestratorStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({
      loadSettings: mockLoadOrchestratorSettings,
      checkAllAvailability: mockCheckOrchestratorAvailability,
      availability: mockOrchestratorAvailability,
    })),
  }),
}));

vi.mock('./stores/loggingStore', () => ({
  useLoggingStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ loadSettings: mockLoadLoggingSettings })),
  }),
}));

vi.mock('./stores/headlessStore', () => ({
  useHeadlessStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ loadSettings: mockLoadHeadlessSettings })),
  }),
}));

vi.mock('./stores/badgeSettingsStore', () => ({
  useBadgeSettingsStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ loadSettings: mockLoadBadgeSettings })),
  }),
}));

vi.mock('./stores/sessionSettingsStore', () => ({
  useSessionSettingsStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({ loadSettings: mockLoadSessionSettings })),
  }),
}));

vi.mock('./stores/badgeStore', () => ({
  initBadgeSideEffects: mockInitBadgeSideEffects,
}));

vi.mock('./stores/updateStore', () => ({
  useUpdateStore: Object.assign(vi.fn(), {
    getState: vi.fn(() => ({
      loadSettings: mockLoadUpdateSettings,
      checkWhatsNew: mockCheckWhatsNew,
    })),
  }),
  initUpdateListener: vi.fn(() => vi.fn()),
}));

vi.mock('./stores/pluginUpdateStore', () => ({
  initPluginUpdateListener: vi.fn(() => vi.fn()),
}));

// mockReset clears a mock's resolved value between tests, so an unset one means "not opened".
vi.mock('./features/welcome-tour/welcomeTourStore', () => ({
  startWelcomeTourIfDue: () => mockStartWelcomeTour() ?? Promise.resolve(false),
}));

vi.mock('./removed-onboarding-cleanup', () => ({
  cleanupRemovedOnboardingState: mockCleanupRemovedOnboarding,
}));

vi.mock('./plugins/plugin-loader', () => ({
  initializePluginSystem: mockInitializePluginSystem,
}));

vi.mock('./plugins/renderer-logger', () => ({
  rendererLog: mockRendererLog,
}));

import { initApp } from './app-initializer';
import { initUpdateListener } from './stores/updateStore';
import { initPluginUpdateListener } from './stores/pluginUpdateStore';
import { useToastStore } from './stores/toastStore';
import { useOrchestratorStore } from './stores/orchestratorStore';
import { useAgentStore } from './stores/agentStore';

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('initApp', () => {
  let cleanup: () => void;

  beforeEach(async () => {
    vi.useFakeTimers();
    mockCleanupRemovedOnboarding.mockClear();
    for (const key of Object.keys(mockOrchestratorAvailability)) {
      delete mockOrchestratorAvailability[key];
    }
    mockCheckOrchestratorAvailability.mockImplementation(async () => {
      mockOrchestratorAvailability['claude-code'] = { available: false, error: 'CLI not found' };
    });
    mockInitializePluginSystem.mockResolvedValue(undefined);
    (initUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (initPluginUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (window.clubhouse.app.getPendingResumes as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    cleanup = await initApp();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('should load all settings', () => {
    expect(mockLoadProjects).toHaveBeenCalled();
    expect(mockLoadNotificationSettings).toHaveBeenCalled();
    expect(mockLoadTheme).toHaveBeenCalled();
    expect(mockLoadOrchestratorSettings).toHaveBeenCalled();
    expect(mockCheckOrchestratorAvailability).toHaveBeenCalled();
    expect(mockOrchestratorAvailability).toEqual({
      'claude-code': { available: false, error: 'CLI not found' },
    });
    expect(mockLoadLoggingSettings).toHaveBeenCalled();
    expect(mockLoadHeadlessSettings).toHaveBeenCalled();
    expect(mockLoadBadgeSettings).toHaveBeenCalled();
    expect(mockLoadSessionSettings).toHaveBeenCalled();
    expect(mockLoadUpdateSettings).toHaveBeenCalled();
  });

  it('should initialize badge side effects after settings load', () => {
    expect(mockInitBadgeSideEffects).toHaveBeenCalled();
  });

  it('should initialize plugin system after settings', () => {
    expect(mockInitializePluginSystem).toHaveBeenCalled();
  });

  it('should start update and plugin-update listeners', () => {
    expect(initUpdateListener).toHaveBeenCalled();
    expect(initPluginUpdateListener).toHaveBeenCalled();
  });

  it('should subscribe to theme changes from main process', () => {
    expect(window.clubhouse.app.onThemeChanged).toHaveBeenCalled();
  });

  it('should check What\'s New after 1s delay, when the welcome tour doesn\'t open', async () => {
    mockStartWelcomeTour.mockResolvedValueOnce(false);
    expect(mockCheckWhatsNew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockStartWelcomeTour).toHaveBeenCalledTimes(1);
    expect(mockCheckWhatsNew).toHaveBeenCalled();
  });

  it('leaves What\'s New for a later launch when the welcome tour opens (#2814)', async () => {
    mockStartWelcomeTour.mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockStartWelcomeTour).toHaveBeenCalledTimes(1);
    expect(mockCheckWhatsNew).not.toHaveBeenCalled();
  });

  it('deletes the removed onboarding modal\'s saved state once per startup', () => {
    expect(mockCleanupRemovedOnboarding).toHaveBeenCalledTimes(1);
  });

  it('should return a cleanup function', () => {
    expect(typeof cleanup).toBe('function');
  });
});

describe('initApp – ordering', () => {
  function createDeferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => { resolve = res; });
    return { promise, resolve };
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  }

  it('should await loadProjects, loadTheme, and all loadSettings before plugin system, and plugin system before badge side effects', async () => {
    vi.useFakeTimers();
    let teardown: (() => void) | undefined;
    try {
      const callOrder: string[] = [];
      const projectsDeferred = createDeferred();
      const themeDeferred = createDeferred();
      const settingsDeferred = createDeferred();
      const pluginDeferred = createDeferred();

      mockLoadProjects.mockImplementation(async () => {
        callOrder.push('loadProjects:start');
        await projectsDeferred.promise;
        callOrder.push('loadProjects:done');
      });
      mockLoadTheme.mockImplementation(async () => {
        callOrder.push('loadTheme:start');
        await themeDeferred.promise;
        callOrder.push('loadTheme:done');
      });
      const settingsLoaders = [
        ['notification', mockLoadNotificationSettings],
        ['orchestrator', mockLoadOrchestratorSettings],
        ['logging', mockLoadLoggingSettings],
        ['headless', mockLoadHeadlessSettings],
        ['badge', mockLoadBadgeSettings],
        ['session', mockLoadSessionSettings],
        ['update', mockLoadUpdateSettings],
      ] as const;
      for (const [name, loader] of settingsLoaders) {
        loader.mockImplementation(async () => {
          callOrder.push(`loadSettings:${name}:start`);
          await settingsDeferred.promise;
          callOrder.push(`loadSettings:${name}:done`);
        });
      }
      mockInitializePluginSystem.mockImplementation(async () => {
        callOrder.push('pluginSystem:start');
        await pluginDeferred.promise;
        callOrder.push('pluginSystem:done');
      });
      mockInitBadgeSideEffects.mockImplementation(() => {
        callOrder.push('badgeSideEffects');
      });

      (initUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
      (initPluginUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
      (window.clubhouse.app.getPendingResumes as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const initPromise = initApp();
      await flushMicrotasks();

      // Settings haven't resolved yet — plugin system and badge side effects must NOT run
      expect(callOrder).toContain('loadProjects:start');
      expect(callOrder).toContain('loadTheme:start');
      expect(callOrder).toContain('loadSettings:update:start');
      expect(callOrder).not.toContain('pluginSystem:start');
      expect(callOrder).not.toContain('badgeSideEffects');

      // Resolving only loadProjects is not enough while loadTheme and loadSettings are pending
      projectsDeferred.resolve();
      await flushMicrotasks();
      expect(callOrder).not.toContain('pluginSystem:start');

      // Resolving loadTheme is still not enough while loadSettings are pending
      themeDeferred.resolve();
      await flushMicrotasks();
      expect(callOrder).not.toContain('pluginSystem:start');

      // Resolving remaining settings starts plugin init, but badge side effects still wait
      settingsDeferred.resolve();
      await flushMicrotasks();
      expect(callOrder).toContain('pluginSystem:start');
      expect(callOrder).not.toContain('badgeSideEffects');

      // Resolving plugin init lets badge side effects run and initApp finish
      pluginDeferred.resolve();
      teardown = await initPromise;

      const pluginStartIdx = callOrder.indexOf('pluginSystem:start');
      const pluginDoneIdx = callOrder.indexOf('pluginSystem:done');
      const badgeIdx = callOrder.indexOf('badgeSideEffects');

      expect(callOrder.indexOf('loadProjects:done')).toBeLessThan(pluginStartIdx);
      expect(callOrder.indexOf('loadTheme:done')).toBeLessThan(pluginStartIdx);
      for (const [name] of settingsLoaders) {
        expect(callOrder.indexOf(`loadSettings:${name}:done`)).toBeLessThan(pluginStartIdx);
      }
      expect(pluginDoneIdx).toBeLessThan(badgeIdx);
    } finally {
      teardown?.();
      vi.useRealTimers();
    }
  });
});

describe('initApp – plugin init failure recovery and listener ownership', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.setState({ toasts: [] });
    (initUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (initPluginUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (window.clubhouse.app.getPendingResumes as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  });

  afterEach(() => {
    useToastStore.setState({ toasts: [] });
    vi.useRealTimers();
  });

  it('catches initializePluginSystem failure, logs and shows an error toast, and still completes startup', async () => {
    mockInitializePluginSystem.mockRejectedValueOnce(new Error('plugin load failed'));

    const teardown = await initApp();
    try {
      expect(mockRendererLog).toHaveBeenCalledWith(
        'core:plugins',
        'error',
        'Failed to initialize plugin system',
        expect.objectContaining({
          meta: expect.objectContaining({ error: 'plugin load failed' }),
        }),
      );
      expect(useToastStore.getState().toasts).toContainEqual(
        expect.objectContaining({
          message: 'Failed to initialize plugin system. Some features may be unavailable.',
          type: 'error',
        }),
      );
      // Startup continues past plugin failure
      expect(mockInitBadgeSideEffects).toHaveBeenCalledTimes(1);
      expect(initUpdateListener).toHaveBeenCalledTimes(1);
      expect(initPluginUpdateListener).toHaveBeenCalledTimes(1);
      expect(mockCleanupRemovedOnboarding).toHaveBeenCalledTimes(1);
    } finally {
      teardown();
    }
  });

  it('does not log a plugin init error or show a toast when initializePluginSystem succeeds', async () => {
    mockInitializePluginSystem.mockResolvedValueOnce(undefined);

    const teardown = await initApp();
    try {
      expect(mockRendererLog).not.toHaveBeenCalledWith(
        'core:plugins',
        'error',
        'Failed to initialize plugin system',
        expect.anything(),
      );
      expect(useToastStore.getState().toasts).toEqual([]);
    } finally {
      teardown();
    }
  });

  it('starts update and plugin-update listeners without subscribing to annex status (#4505)', async () => {
    const unsubUpdate = vi.fn();
    const unsubPluginUpdate = vi.fn();
    (initUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(unsubUpdate);
    (initPluginUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(unsubPluginUpdate);
    const onAnnexStatusSpy = vi.spyOn(window.clubhouse.annex, 'onStatusChanged');

    const teardown = await initApp();
    try {
      expect(initUpdateListener).toHaveBeenCalledTimes(1);
      expect(initPluginUpdateListener).toHaveBeenCalledTimes(1);
      // Annex status listener is owned exclusively by initAppEventBridge (#4505)
      expect(onAnnexStatusSpy).not.toHaveBeenCalled();
    } finally {
      teardown();
    }

    expect(unsubUpdate).toHaveBeenCalledTimes(1);
    expect(unsubPluginUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('initApp – theme changes during startup', () => {
  it.each(['initial read', 'plugin startup', 'reconciliation'] as const)('applies the latest theme when it changes during %s', async (when) => {
    vi.useFakeTimers();
    let savedTheme = 'nord';
    let appliedTheme = '';
    let finishInitialRead!: () => void;
    const initialRead = new Promise<void>((resolve) => { finishInitialRead = resolve; });
    const listeners = new Set<() => void>();
    const changeTheme = (id: string) => {
      savedTheme = id;
      for (const listener of listeners) listener();
    };
    vi.mocked(window.clubhouse.app.onThemeChanged).mockImplementation((listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });
    let reads = 0;
    mockLoadTheme.mockImplementation(async () => {
      expect(listeners.size).toBe(1);
      const selected = savedTheme;
      reads += 1;
      if (reads === 1 && when === 'initial read') await initialRead;
      if (reads === 1 && when === 'reconciliation') changeTheme('dracula');
      if (reads === 2 && when === 'reconciliation') changeTheme('custom:latest');
      appliedTheme = selected;
    });
    mockInitializePluginSystem.mockImplementation(async () => {
      if (when === 'plugin startup') changeTheme('dracula');
    });
    vi.mocked(window.clubhouse.app.getPendingResumes).mockResolvedValue(null);
    const initializing = initApp();
    if (when === 'initial read') {
      changeTheme('dracula');
      finishInitialRead();
    }
    const cleanup = await initializing;
    try {
      expect(appliedTheme).toBe(when === 'reconciliation' ? 'custom:latest' : 'dracula');
      expect(reads).toBe(when === 'reconciliation' ? 3 : 2);
    } finally {
      cleanup();
      expect(listeners.size).toBe(0);
      vi.useRealTimers();
    }
  });
});

describe('initApp – CLI availability checks (#5444)', () => {
  let cleanups: (() => void)[] = [];

  function slowCheck() {
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => { finish = resolve; });
    mockCheckOrchestratorAvailability.mockImplementation(() => promise);
    return finish;
  }

  async function start(): Promise<() => void> {
    const done = vi.fn();
    void initApp().then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
    const cleanup = done.mock.calls[0][0] as () => void;
    cleanups.push(cleanup);
    return cleanup;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    cleanups = [];
    mockMarkRendererReady.mockClear();
    mockProcessResumeQueue.mockClear();
    mockCheckOrchestratorAvailability.mockClear();
    mockStartWelcomeTour.mockClear();
    mockStartWelcomeTour.mockResolvedValue(false);
    mockCheckWhatsNew.mockClear();
    mockInitializePluginSystem.mockClear();
    (initUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (initPluginUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    vi.mocked(window.clubhouse.app.getPendingResumes).mockClear();
    vi.mocked(window.clubhouse.app.getPendingResumes).mockResolvedValue({ sessions: [{ agentId: 'a1' }] });
  });

  afterEach(() => {
    for (const cleanup of cleanups) cleanup();
    vi.useRealTimers();
  });

  it('starts plugins and reports ready while a check never resolves', async () => {
    slowCheck();
    await start();
    expect(mockCheckOrchestratorAvailability).toHaveBeenCalledTimes(1);
    expect(mockInitializePluginSystem).toHaveBeenCalledTimes(1);
    expect(mockMarkRendererReady).toHaveBeenCalledTimes(1);
  });

  it('holds session resume, the welcome tour and What\'s New until the checks are in', async () => {
    const finish = slowCheck();
    await start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(window.clubhouse.app.getPendingResumes).not.toHaveBeenCalled();
    expect(mockProcessResumeQueue).not.toHaveBeenCalled();
    expect(mockStartWelcomeTour).not.toHaveBeenCalled();
    expect(mockCheckWhatsNew).not.toHaveBeenCalled();

    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockProcessResumeQueue).toHaveBeenCalledWith({ sessions: [{ agentId: 'a1' }] });
    expect(mockStartWelcomeTour).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockStartWelcomeTour).toHaveBeenCalledTimes(1);
    expect(mockCheckWhatsNew).toHaveBeenCalledTimes(1);
  });

  it('does not open the welcome tour when the checks finish after cleanup', async () => {
    const finish = slowCheck();
    const cleanup = await start();
    cleanup();
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockStartWelcomeTour).not.toHaveBeenCalled();
  });

  it('logs a failed check and still resumes sessions', async () => {
    mockCheckOrchestratorAvailability.mockRejectedValue(new Error('no bridge'));
    await start();
    expect(mockRendererLog).toHaveBeenCalledWith('core:orchestrator', 'warn', 'CLI availability checks failed', { meta: { error: 'no bridge' } });
    expect(mockProcessResumeQueue).toHaveBeenCalledTimes(1);
  });

  it('leaves no CLI marked while checking, and every CLI at its real value afterwards', async () => {
    const actual = await vi.importActual<typeof import('./stores/orchestratorStore')>('./stores/orchestratorStore');
    actual.useOrchestratorStore.setState({ allOrchestrators: [], availability: {} });
    vi.mocked(useOrchestratorStore.getState).mockImplementation(actual.useOrchestratorStore.getState);
    window.clubhouse.app.getOrchestratorSettings = vi.fn().mockResolvedValue({ enabled: ['claude-code'] });
    window.clubhouse.agent.getOrchestrators = vi.fn().mockResolvedValue([{ id: 'claude-code' }, { id: 'codex-cli' }, { id: 'copilot-cli' }]);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    window.clubhouse.agent.checkOrchestrator = vi.fn(async (_path?: string, id?: string) => {
      await gate;
      if (id === 'copilot-cli') throw new Error('ipc failed');
      return id === 'claude-code' ? { available: true } : { available: false, error: 'Codex not found' };
    });

    await start();
    expect(window.clubhouse.agent.checkOrchestrator).toHaveBeenCalledTimes(3);
    expect(actual.useOrchestratorStore.getState().availability).toEqual({});

    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(actual.useOrchestratorStore.getState().availability).toEqual({
      'claude-code': { available: true },
      'codex-cli': { available: false, error: 'Codex not found' },
      'copilot-cli': { available: false, error: 'Check failed' },
    });
  });
});

describe('initApp – project agents are in before plugins start (#5444)', () => {
  let cleanups: (() => void)[] = [];
  // The real agent store remembers each project's first load, so ids are never reused.
  let projectId = '';
  let count = 0;
  const config = () => ({ id: `${projectId}-agent`, name: 'Ada', color: 'indigo', icon: 'ada.png', createdAt: '2026-01-01' });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  /** What plugins would see the moment they start. */
  let seen: { status?: string; icon?: string }[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    cleanups = [];
    seen = [];
    projectId = `proj-5444-${++count}`;
    mockProjects.splice(0, mockProjects.length, { id: projectId, path: `/repo/${projectId}` });
    mockInitializePluginSystem.mockClear();
    mockMarkRendererReady.mockClear();
    // The CLI checks are still running unless a test finishes them.
    mockCheckOrchestratorAvailability.mockImplementation(() => new Promise<void>(() => {}));
    mockInitializePluginSystem.mockImplementation(async () => {
      const { agents, agentIcons } = useAgentStore.getState();
      seen = Object.values(agents)
        .filter((a) => a.projectId === projectId)
        .map((a) => ({ status: a.status, icon: agentIcons[a.id] }));
    });
    (initUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (initPluginUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    vi.mocked(window.clubhouse.app.getPendingResumes).mockResolvedValue(null);
    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([config()]);
    window.clubhouse.agent.getRunningStatuses = vi.fn().mockResolvedValue([`${projectId}-agent`]);
    window.clubhouse.agent.readIcon = vi.fn().mockResolvedValue('data:image/png;base64,QQ==');
    window.clubhouse.agent.getBackupInfo = vi.fn().mockResolvedValue(null);
  });

  afterEach(() => {
    for (const cleanup of cleanups) cleanup();
    mockProjects.length = 0;
    vi.useRealTimers();
  });

  function start() {
    const done = vi.fn();
    void initApp().then((cleanup) => { cleanups.push(cleanup); done(); });
    return done;
  }

  it('does not start plugins until a slow agent list is in the store', async () => {
    const list = deferred<unknown[]>();
    window.clubhouse.agent.listDurable = vi.fn(() => list.promise) as never;
    const done = start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(mockInitializePluginSystem).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();

    list.resolve([config()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockInitializePluginSystem).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ status: 'running', icon: 'data:image/png;base64,QQ==' }]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('joins a load the app already started rather than reading the list twice', async () => {
    const running = deferred<string[]>();
    window.clubhouse.agent.getRunningStatuses = vi.fn(() => running.promise);
    // App.tsx's own load, on the project list arriving.
    void useAgentStore.getState().loadDurableAgents(projectId, `/repo/${projectId}`);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockInitializePluginSystem).not.toHaveBeenCalled();
    running.resolve([`${projectId}-agent`]);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ status: 'running', icon: 'data:image/png;base64,QQ==' }]);
    expect(window.clubhouse.agent.listDurable).toHaveBeenCalledTimes(1);
  });

  it('does not wait for the backup recovery check, which adds no agent', async () => {
    window.clubhouse.agent.getBackupInfo = vi.fn(() => new Promise<never>(() => {}));
    const done = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
  });

  it('starts plugins when a project\'s agents cannot be read', async () => {
    window.clubhouse.agent.listDurable = vi.fn().mockRejectedValue(new Error('unreadable'));
    const done = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockInitializePluginSystem).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('starts plugins on a hung agent list as soon as the CLI checks are in', async () => {
    window.clubhouse.agent.listDurable = vi.fn(() => new Promise<never>(() => {}));
    mockCheckOrchestratorAvailability.mockResolvedValue(undefined);
    const done = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockInitializePluginSystem).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockRendererLog).not.toHaveBeenCalledWith('core:agents', 'warn', 'Starting plugins before every agent list loaded');
  });

  it('releases the wait when slower CLI checks finish before the agent list', async () => {
    window.clubhouse.agent.listDurable = vi.fn(() => new Promise<never>(() => {}));
    const checks = deferred<void>();
    mockCheckOrchestratorAvailability.mockImplementation(() => checks.promise);
    const done = start();
    await vi.advanceTimersByTimeAsync(700);
    expect(mockInitializePluginSystem).not.toHaveBeenCalled();
    checks.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('gives up after 10 s when both the agent list and the CLI checks hang', async () => {
    window.clubhouse.agent.listDurable = vi.fn(() => new Promise<never>(() => {}));
    const done = start();
    await vi.advanceTimersByTimeAsync(9999);
    expect(mockInitializePluginSystem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(1);
    expect(mockRendererLog).toHaveBeenCalledWith('core:agents', 'warn', 'Starting plugins before every agent list loaded');
  });
});

describe('initApp when the project list can\u2019t be read (#4474)', () => {
  it('finishes start-up and says the projects are still on disk', async () => {
    vi.useFakeTimers();
    useToastStore.setState({ toasts: [] });
    mockLoadProjects.mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    mockInitializePluginSystem.mockResolvedValue(undefined);
    mockMarkRendererReady.mockClear();
    mockInitBadgeSideEffects.mockClear();
    (initUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (initPluginUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (window.clubhouse.app.getPendingResumes as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    try {
      const cleanup = await initApp();
      expect(mockInitializePluginSystem).toHaveBeenCalled();
      expect(mockInitBadgeSideEffects).toHaveBeenCalled();
      expect(mockMarkRendererReady).toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({ type: 'error', message: expect.stringContaining('still on disk'), action: expect.objectContaining({ label: 'Try again' }) }),
      ]);
      cleanup();
    } finally {
      mockLoadProjects.mockResolvedValue(undefined);
      useToastStore.setState({ toasts: [] });
      vi.useRealTimers();
    }
  });
});

describe('initApp when a settings read fails (#4464)', () => {
  const SECRET = 'Unexpected token in "do-not-log-this" is not valid JSON';
  let teardown: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.setState({ toasts: [] });
    (initUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    (initPluginUpdateListener as ReturnType<typeof vi.fn>).mockReturnValue(vi.fn());
    vi.mocked(window.clubhouse.app.getPendingResumes).mockResolvedValue({ sessions: [{ agentId: 'a1' }] });
  });

  afterEach(() => {
    teardown?.();
    teardown = undefined;
    useToastStore.setState({ toasts: [] });
    vi.useRealTimers();
  });

  it.each([
    ['notification settings', mockLoadNotificationSettings],
    ['the theme', mockLoadTheme],
    ['CLI settings', mockLoadOrchestratorSettings],
    ['logging settings', mockLoadLoggingSettings],
    ['agent mode settings', mockLoadHeadlessSettings],
    ['badge settings', mockLoadBadgeSettings],
    ['session settings', mockLoadSessionSettings],
    ['update settings', mockLoadUpdateSettings],
  ])('finishes start-up and names %s in one toast', async (setting, load) => {
    load.mockRejectedValueOnce(new Error(SECRET));

    teardown = await initApp();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockInitializePluginSystem).toHaveBeenCalledTimes(1);
    expect(mockInitBadgeSideEffects).toHaveBeenCalledTimes(1);
    expect(initUpdateListener).toHaveBeenCalledTimes(1);
    expect(initPluginUpdateListener).toHaveBeenCalledTimes(1);
    expect(mockProcessResumeQueue).toHaveBeenCalledTimes(1);
    expect(mockMarkRendererReady).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'error', message: `Couldn’t load ${setting}. Restart Clubhouse to try again.` }),
    ]);
    const logged = mockRendererLog.mock.calls.filter(([ns]) => ns === 'core:startup');
    expect(logged).toEqual([
      ['core:startup', 'error', 'Could not load settings at start-up', { meta: { setting } }],
    ]);
  });

  it('waits for the other reads before starting plugins', async () => {
    let finish!: () => void;
    mockLoadUpdateSettings.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    mockLoadNotificationSettings.mockRejectedValueOnce(new Error(SECRET));

    const initializing = initApp();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockInitializePluginSystem).not.toHaveBeenCalled();

    finish();
    teardown = await initializing;
    expect(mockInitializePluginSystem).toHaveBeenCalledTimes(1);
  });

  it('still applies a theme change made afterwards', async () => {
    let themeChanged!: () => void;
    vi.mocked(window.clubhouse.app.onThemeChanged).mockImplementation((listener) => {
      themeChanged = listener as () => void;
      return () => {};
    });
    mockLoadNotificationSettings.mockRejectedValueOnce(new Error(SECRET));

    teardown = await initApp();
    mockLoadTheme.mockClear();
    themeChanged();

    expect(mockLoadTheme).toHaveBeenCalledTimes(1);
  });
});
