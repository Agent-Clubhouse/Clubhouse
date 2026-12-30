import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import * as telemetry from '../telemetry/facade';
import { settingsChanged, themeChanged } from '../telemetry/feature-events';

vi.mock('../services/free-agent-settings');
vi.mock('../services/orchestration-settings', () => ({
  getAutoHelpers: vi.fn(() => false), getSettings: vi.fn(() => ({ globalHelperCap: 7 })), saveSettings: vi.fn(async () => {}) }));
const orchestrationBroadcast = vi.hoisted(() => vi.fn());
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: orchestrationBroadcast }));
vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn(), themeChanged: vi.fn(), popoutOpened: vi.fn(), recordToolsList: vi.fn() }));

vi.mock('electron', () => ({
  app: {
    getVersion: vi.fn(() => '1.0.0'),
    getPath: vi.fn(() => '/tmp/test-app'),
    dock: { setBadge: vi.fn() },
    setBadgeCount: vi.fn(),
    relaunch: vi.fn(),
    exit: vi.fn(),
  },
  nativeImage: {
    createFromPath: vi.fn(() => ({ isEmpty: () => false })),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => ({
      setTitleBarOverlay: vi.fn(),
    })),
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => ({ isDestroyed: () => false })),
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  clipboard: { readText: vi.fn(() => 'native clipboard text') },
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock('child_process', () => ({
  execSync: vi.fn(() => '0'),
  execFile: vi.fn(),
}));

vi.mock('../services/notification-service', () => ({
  getSettings: vi.fn(() => ({ enabled: true })),
  saveSettings: vi.fn(),
  sendNotification: vi.fn(),
  closeNotification: vi.fn(),
}));

vi.mock('../services/theme-service', () => ({
  getSettings: vi.fn(() => ({ themeId: 'dark' })),
  saveSettings: vi.fn(),
  rememberThemeType: vi.fn(async () => {}),
}));

vi.mock('../services/orchestrator-settings', () => ({
  getSettings: vi.fn(() => ({ enabled: ['claude-code'] })),
  saveSettings: vi.fn(),
  // Run the updater against existing settings so tests can assert the merge.
  updateSettings: vi.fn((fn: (cur: unknown) => unknown) => fn({ enabled: ['claude-code'], hookServerEnabled: { 'claude-code': true } })),
  setHookServerEnabled: vi.fn(() => Promise.resolve({ enabled: ['claude-code'] })),
  updateSettingsChecked: vi.fn(async () => ({ enabled: ['claude-code'] })),
}));

vi.mock('../services/hook-server-toggle', () => ({
  onOrchestratorHookServerChanged: vi.fn(() => Promise.resolve()),
}));

vi.mock('../services/headless-settings', () => ({
  getSettings: vi.fn(() => ({ enabled: true })),
  saveSettings: vi.fn(),
}));


vi.mock('../services/badge-settings', () => ({
  getSettings: vi.fn(() => ({ showBadge: true })),
  saveSettings: vi.fn(),
}));

vi.mock('./settings-handlers', () => ({
  clipboardSettings: {
    getSettings: vi.fn(() => ({ clipboardCompat: false })),
    saveSettings: vi.fn(),
  },
  registerSettingsHandlers: vi.fn(),
}));

vi.mock('../services/auto-update-service', () => ({
  getSettings: vi.fn(() => ({ autoUpdate: true })),
  saveSettings: vi.fn(),
  updateSettings: vi.fn(async (change: (current: Record<string, unknown>) => Record<string, unknown>) => change({ autoUpdate: true })),
  startPeriodicChecks: vi.fn(),
  stopPeriodicChecks: vi.fn(),
  checkForUpdates: vi.fn(async () => null),
  getStatus: vi.fn(() => ({ state: 'idle' })),
  onStatusChanged: vi.fn(() => vi.fn()),
  applyUpdate: vi.fn(async (_status?: unknown, options?: { beforeRestart?: () => Promise<void> }) => { await options?.beforeRestart?.(); }),
  preflightUpdate: vi.fn(async () => {}),
  getPendingReleaseNotes: vi.fn(() => null),
  clearPendingReleaseNotes: vi.fn(),
  getVersionHistory: vi.fn(() => []),
}));

vi.mock('../services/sound-service', () => ({
  getSettings: vi.fn(() => ({ packId: 'default', enabled: true })),
  saveSettings: vi.fn(),
}));

const readHelperRouting = vi.hoisted(() => vi.fn(async () => ({ revision: 'r0.0' })));
vi.mock('../services/helper-routing', () => ({ readHelperRouting, updateHelperPresets: vi.fn(), HelperRoutingError: class extends Error {} }));
const readUsageSummary = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../services/usage-summary', () => ({ readUsageSummary }));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../services/log-settings', () => ({
  getSettings: vi.fn(() => ({ enabled: true, namespaces: {} })),
  saveSettings: vi.fn(),
}));

vi.mock('../services/agent-system', () => ({
  resolveOrchestrator: vi.fn(async () => ({})),
  spawnAgent: vi.fn(async () => {}),
  whenSpawnsSettled: vi.fn(async () => {}),
}));

vi.mock('../services/pty-manager', () => ({
  write: vi.fn(),
  kill: vi.fn(),
  killAll: vi.fn(async () => {}),
  getBuffer: vi.fn(() => ''),
  getLastActivity: vi.fn(() => null),
  isRunning: vi.fn(() => false),
}));

vi.mock('../services/headless-manager', () => ({
  isHeadless: vi.fn(() => false),
  kill: vi.fn(),
  stopAll: vi.fn(async () => {}),
}));

vi.mock('../services/restart-session-service', () => ({
  captureAwakeDispatchersForRestart: vi.fn(async () => {}),
  getLiveAgentsForUpdate: vi.fn(() => []),
  loadPendingResume: vi.fn(async () => null),
  captureSessionState: vi.fn(async () => {}),
  markAgentStoppedForUpdate: vi.fn(),
  clearPendingResume: vi.fn(async () => {}),
}));

vi.mock('../services/agent-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/agent-runtime')>(),
  getAgentRuntime: vi.fn(),
}));

vi.mock('../services/annex-server', () => ({
  broadcastThemeChanged: vi.fn(),
}));

vi.mock('../services/experimental-settings', () => ({
  savedSettingsUnreadable: vi.fn(() => false),
  getSettings: vi.fn(() => ({})),
  getSettingsForRenderer: vi.fn(() => ({})),
  saveSettings: vi.fn(),
  setStoredFlag: vi.fn(),
}));

vi.mock('../services/dispatcher/dispatcher-service', () => ({
  onExperimentalSettingsChanged: vi.fn(async () => undefined),
}));
vi.mock('../services/voice/voice-session-service', () => ({
  onVoiceSettingsChanged: vi.fn(async () => undefined),
}));

vi.mock('../services/one-time-notices', () => ({ notices: { takePendingNotices: vi.fn(() => []), forgetWindow: vi.fn(), pauseWindow: vi.fn() } }));
vi.mock('../services/preview-eligible', () => ({
  isPreviewEligible: vi.fn(() => true),
}));

const mockSyncPluginThemes = vi.fn();
vi.mock('../services/plugin-theme-store', () => ({
  syncPluginThemes: (...a: unknown[]) => mockSyncPluginThemes(...a),
}));

const mockFlushAllAgentConfigs = vi.fn(async () => {});
vi.mock('../services/agent-config', () => ({
  flushAllAgentConfigs: () => mockFlushAllAgentConfigs(),
}));

import { app, BrowserWindow, clipboard, ipcMain, nativeImage, shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerAppHandlers } from './app-handlers';
import { createMockHostEvent, installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import { applyUpdateRestart } from '../services/update-restart-service';
import { resetAppShutdownForTests } from '../services/app-shutdown';
import { agentWorkOpen, launchesOpen } from '../services/launch-gate';
import { whenSpawnsSettled } from '../services/agent-system';
import { captureAwakeDispatchersForRestart, captureSessionState, clearPendingResume, getLiveAgentsForUpdate, markAgentStoppedForUpdate } from '../services/restart-session-service';
import { getAgentRuntime } from '../services/agent-runtime';
import type { AgentRuntime } from '../../shared/chat';
import { UPDATE_AGENT_ACTION_TIMEOUT_MS, type LiveAgentInfo } from '../../shared/types';
import * as ptyManagerMock from '../services/pty-manager';
import * as headlessManagerMock from '../services/headless-manager';
import * as notificationService from '../services/notification-service';
import * as themeService from '../services/theme-service';
import * as orchestratorSettings from '../services/orchestrator-settings';
import { onOrchestratorHookServerChanged } from '../services/hook-server-toggle';
import * as headlessSettings from '../services/headless-settings';
import * as badgeSettings from '../services/badge-settings';

import * as autoUpdateService from '../services/auto-update-service';
import * as soundService from '../services/sound-service';
import * as logService from '../services/log-service';
import { getDiagNamespaces } from '../telemetry/diag';
import { getLogDir } from '../telemetry/local-control';
import { KNOWN_LOG_NAMESPACES, listLogNamespaces } from '../../shared/log-namespaces';
import * as logSettings from '../services/log-settings';
import * as annexServer from '../services/annex-server';
import { _reset as resetActiveTheme, getActiveTheme } from '../services/active-theme-store';
import { bootThemeVars } from '../../renderer/themes/apply-theme';
import { THEMES } from '../../renderer/themes';
import * as windowHandlers from './window-handlers';
import { NEON_CYBERPUNK_THEME } from '../../shared/__fixtures__/neon-cyberpunk-theme';

describe('app-handlers', () => {
  let handleHandlers: Map<string, (...args: any[]) => any>;
  let onHandlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    // The shutdown runs once per app; each test is a fresh app.
    resetAppShutdownForTests();
    vi.mocked(autoUpdateService.getStatus).mockReturnValue({ state: 'idle' } as never);
    handleHandlers = new Map();
    onHandlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handleHandlers.set(channel, wrapTestHostHandler(handler));
    });
    vi.mocked(ipcMain.on).mockImplementation(((channel: string, handler: any) => {
      onHandlers.set(channel, wrapTestHostHandler(handler));
    }) as any);
    registerAppHandlers();
  });

  // --- Core ---

  it('the update gate lists agents with pending work counted, as the remote restart checks them (#4703)', () => {
    const live: LiveAgentInfo[] = [{
      agentId: 'accepted-not-started', projectPath: 'project', orchestrator: 'claude-code',
      runtime: 'chat', isWorking: true, lastActivity: null, resumeStrategy: 'auto',
    }];
    vi.mocked(getLiveAgentsForUpdate).mockReturnValue(live);
    expect(handleHandlers.get(IPC.APP.GET_LIVE_AGENTS_FOR_UPDATE)!({})).toBe(live);
    expect(getLiveAgentsForUpdate).toHaveBeenCalledWith({ includePendingWork: true });
  });

  describe('update gate actions', () => {
    const liveAgent: LiveAgentInfo = {
      agentId: 'update-agent', projectPath: 'project', orchestrator: 'claude-code',
      runtime: 'chat', isWorking: true, lastActivity: null, resumeStrategy: 'auto',
    };
    const interrupt = vi.fn<AgentRuntime['interrupt']>();
    const stop = vi.fn<AgentRuntime['stop']>();

    beforeEach(() => {
      vi.useFakeTimers();
      interrupt.mockResolvedValue(undefined);
      stop.mockResolvedValue(undefined);
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat', interrupt, stop } as AgentRuntime);
      vi.mocked(getLiveAgentsForUpdate).mockReturnValue([liveAgent]);
    });

    afterEach(() => { vi.useRealTimers(); });

    it('waits for interrupt-to-idle before confirming and logs sanitized diagnostics', async () => {
      const request = handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', 'interrupt');
      const done = vi.fn();
      void request.then(done);
      await vi.advanceTimersByTimeAsync(500);
      expect(interrupt).toHaveBeenCalledOnce();
      expect(done).not.toHaveBeenCalled();
      vi.mocked(getLiveAgentsForUpdate).mockReturnValue([{ ...liveAgent, isWorking: false }]);
      await vi.advanceTimersByTimeAsync(250);
      expect(await request).toEqual({ status: 'resolved', isWorking: false });
      expect(logService.appLog).toHaveBeenLastCalledWith('update:session-resume', 'info', 'Update gate action finished', {
        meta: {
          agentId: 'update-agent', action: 'interrupt', runtime: 'chat', provider: 'claude-code',
          durationMs: 750, result: 'resolved', workingBefore: true, workingAfter: false,
        },
      });
      expect(JSON.stringify(vi.mocked(logService.appLog).mock.calls)).not.toContain('projectPath');
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['interrupt', 'kill'] as const)('bounds an unresponsive %s and records timeout', async (action) => {
      (action === 'interrupt' ? interrupt : stop).mockImplementation(() => new Promise(() => {}));
      const request = handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', action);
      await vi.advanceTimersByTimeAsync(UPDATE_AGENT_ACTION_TIMEOUT_MS);
      expect(await request).toMatchObject({ status: 'timeout', isWorking: true, message: expect.stringContaining('Stop now') });
      expect(logService.appLog).toHaveBeenLastCalledWith('update:session-resume', 'warn', 'Update gate action finished', {
        meta: expect.objectContaining({ action, durationMs: UPDATE_AGENT_ACTION_TIMEOUT_MS, result: 'timeout' }),
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('times out when a PTY keeps producing output after interrupt completes', async () => {
      vi.mocked(getLiveAgentsForUpdate).mockReturnValue([{ ...liveAgent, runtime: 'pty' }]);
      const request = handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', 'interrupt');
      await vi.advanceTimersByTimeAsync(UPDATE_AGENT_ACTION_TIMEOUT_MS);
      expect(interrupt).toHaveBeenCalledOnce();
      expect(await request).toMatchObject({ status: 'timeout', isWorking: true });
    });

    it.each(['interrupt', 'kill'] as const)('returns an actionable error for failed %s without logging driver content', async (action) => {
      (action === 'interrupt' ? interrupt : stop).mockRejectedValue(new Error('private prompt and local path'));
      const result = await handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', action);
      expect(result).toMatchObject({ status: 'error', message: expect.stringContaining('Try') });
      expect(JSON.stringify(vi.mocked(logService.appLog).mock.calls)).not.toContain('private prompt');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('excludes a stopped agent before awaiting its driver and confirms only once stop finishes', async () => {
      let finishStop!: () => void;
      stop.mockImplementation(() => new Promise((resolve) => { finishStop = resolve; }));
      const request = handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', 'kill');
      expect(markAgentStoppedForUpdate).toHaveBeenCalledWith('update-agent');
      await vi.advanceTimersByTimeAsync(0);
      expect(stop).toHaveBeenCalledWith({ graceful: false, throwOnFailure: true });
      finishStop();
      expect(await request).toMatchObject({ status: 'resolved' });
    });

    it('releases the exclusion when the stop fails instead of excluding a still-working agent', async () => {
      const undoStop = vi.fn();
      vi.mocked(markAgentStoppedForUpdate).mockReturnValueOnce(undoStop);
      stop.mockRejectedValueOnce(new Error('close failed'));
      await handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', 'kill');
      expect(undoStop).toHaveBeenCalledOnce();
    });

    it('waits for a managed PTY exit rather than treating signal dispatch as completion', async () => {
      const isRunning = vi.fn(() => true);
      vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'pty', interrupt, stop, isRunning } as AgentRuntime);
      vi.mocked(getLiveAgentsForUpdate).mockReturnValue([{ ...liveAgent, runtime: 'pty', isWorking: false }]);
      const request = handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', 'kill');
      const done = vi.fn();
      void request.then(done);
      await vi.advanceTimersByTimeAsync(500);
      expect(done).not.toHaveBeenCalled();
      isRunning.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(250);
      expect(await request).toMatchObject({ status: 'resolved' });
    });

    it('waits for headless exit after sending the stop signal', async () => {
      vi.mocked(getAgentRuntime).mockReturnValue(undefined);
      vi.mocked(headlessManagerMock.isHeadless).mockReturnValue(true);
      vi.mocked(getLiveAgentsForUpdate).mockReturnValue([{ ...liveAgent, runtime: 'headless' }]);
      const request = handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', 'kill');
      const done = vi.fn();
      void request.then(done);
      await vi.advanceTimersByTimeAsync(500);
      expect(done).not.toHaveBeenCalled();
      vi.mocked(headlessManagerMock.isHeadless).mockReturnValue(false);
      vi.mocked(getLiveAgentsForUpdate).mockReturnValue([]);
      await vi.advanceTimersByTimeAsync(250);
      expect(await request).toMatchObject({ status: 'resolved' });
    });

    it('rejects unknown actions without stopping an agent', async () => {
      await expect(handleHandlers.get(IPC.APP.RESOLVE_WORKING_AGENT)!({}, 'update-agent', 'wait')).rejects.toThrow('Invalid update gate action');
      expect(stop).not.toHaveBeenCalled();
      expect(interrupt).not.toHaveBeenCalled();
    });
  });

  it('OPEN_EXTERNAL_URL delegates to shell.openExternal for https', async () => {
    const handler = handleHandlers.get(IPC.APP.OPEN_EXTERNAL_URL)!;
    await handler({}, 'https://example.com');
    expect(shell.openExternal).toHaveBeenCalledWith('https://example.com');
  });

  it('OPEN_EXTERNAL_URL allows http URLs', async () => {
    const handler = handleHandlers.get(IPC.APP.OPEN_EXTERNAL_URL)!;
    await handler({}, 'http://localhost:3000');
    expect(shell.openExternal).toHaveBeenCalledWith('http://localhost:3000');
  });

  it('OPEN_EXTERNAL_URL allows mailto URLs', async () => {
    const handler = handleHandlers.get(IPC.APP.OPEN_EXTERNAL_URL)!;
    await handler({}, 'mailto:user@example.com');
    expect(shell.openExternal).toHaveBeenCalledWith('mailto:user@example.com');
  });

  it('OPEN_EXTERNAL_URL rejects file: protocol', () => {
    const handler = handleHandlers.get(IPC.APP.OPEN_EXTERNAL_URL)!;
    expect(() => handler({}, 'file:///etc/passwd')).toThrow('Blocked protocol');
  });

  it('OPEN_EXTERNAL_URL rejects javascript: protocol', () => {
    const handler = handleHandlers.get(IPC.APP.OPEN_EXTERNAL_URL)!;
    expect(() => handler({}, 'javascript:alert(1)')).toThrow('Blocked protocol');
  });

  it('OPEN_EXTERNAL_URL rejects data: protocol', () => {
    const handler = handleHandlers.get(IPC.APP.OPEN_EXTERNAL_URL)!;
    expect(() => handler({}, 'data:text/html,<script>alert(1)</script>')).toThrow('Blocked protocol');
  });

  it('OPEN_EXTERNAL_URL rejects invalid URLs', () => {
    const handler = handleHandlers.get(IPC.APP.OPEN_EXTERNAL_URL)!;
    expect(() => handler({}, 'not-a-url')).toThrow('Invalid URL');
  });

  it('GET_VERSION returns app version', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_VERSION)!;
    const result = await handler({});
    expect(app.getVersion).toHaveBeenCalled();
    expect(result).toBe('1.0.0');
  });

  it('GET_ARCH_INFO returns arch, platform, and rosetta info', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_ARCH_INFO)!;
    const result = await handler({});
    expect(result).toEqual(
      expect.objectContaining({
        arch: expect.any(String),
        platform: expect.any(String),
        rosetta: expect.any(Boolean),
      }),
    );
  });

  // --- Notifications ---

  it('GET_NOTIFICATION_SETTINGS delegates to notificationService', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_NOTIFICATION_SETTINGS)!;
    const result = await handler({});
    expect(notificationService.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ enabled: true });
  });

  it.each([
    [IPC.APP.SAVE_NOTIFICATION_SETTINGS, 'notifications'],
    [IPC.APP.SAVE_ORCHESTRATOR_SETTINGS, 'orchestrators'],
    [IPC.APP.SAVE_HEADLESS_SETTINGS, 'headless'],
    [IPC.APP.SAVE_BADGE_SETTINGS, 'badge'],
    [IPC.LOG.SAVE_LOG_SETTINGS, 'logging'],
    [IPC.APP.SAVE_SOUND_SETTINGS, 'sound'],
    [IPC.APP.SAVE_EXPERIMENTAL_SETTINGS, 'experimental'],
  ])('%s reports clubhouse.settings.changed with key %s', async (channel, key) => {
    await handleHandlers.get(channel)!({}, {});
    expect(settingsChanged).toHaveBeenCalledWith(key);
  });

  it('SAVE_UPDATE_SETTINGS reports clubhouse.settings.changed with key update, and nothing for an empty save', async () => {
    await handleHandlers.get(IPC.APP.SAVE_UPDATE_SETTINGS)!({}, {});
    expect(settingsChanged).not.toHaveBeenCalled();
    await handleHandlers.get(IPC.APP.SAVE_UPDATE_SETTINGS)!({}, { previewChannel: true });
    expect(settingsChanged).toHaveBeenCalledWith('update');
  });

  it('SET_DEFAULT_ACCESS saves the level and reports clubhouse.settings.changed with key free_agent (#2761)', async () => {
    await handleHandlers.get(IPC.APP.SET_DEFAULT_ACCESS)!({}, 'auto_edit');
    expect(settingsChanged).toHaveBeenCalledWith('free_agent');
    await expect(handleHandlers.get(IPC.APP.SET_DEFAULT_ACCESS)!({}, 'bypass')).rejects.toThrow(/level must be one of/);
  });

  describe('SAVE_EXPERIMENTAL_SETTINGS and "Theme gradients & fonts" (#5635)', () => {
    // getSettings reads: before the save, after it, then the voice follow-up.
    const saveWithFlag = async (before: Record<string, boolean>, after: Record<string, boolean>) => {
      const experimental = await import('../services/experimental-settings');
      vi.mocked(experimental.getSettings).mockReturnValueOnce(before as never).mockReturnValueOnce(after as never);
      await handleHandlers.get(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS)!({}, after);
    };
    const themeBroadcasts = () => orchestrationBroadcast.mock.calls.filter(([channel]) => channel === IPC.APP.THEME_CHANGED);

    it('tells every window, once, when the flag is turned off, so open pop-outs re-apply the theme', async () => {
      await saveWithFlag({}, { themeGradients: false });
      expect(themeBroadcasts()).toEqual([[IPC.APP.THEME_CHANGED]]);
    });

    it('tells every window when the flag is turned back on', async () => {
      await saveWithFlag({ themeGradients: false }, { themeGradients: true });
      expect(themeBroadcasts()).toHaveLength(1);
    });

    it('does not, when the flag is unchanged or an explicit on replaces a missing key', async () => {
      await saveWithFlag({ themeGradients: false }, { themeGradients: false, chat: true });
      await saveWithFlag({}, { themeGradients: true });
      await saveWithFlag({}, { goobers: true });
      expect(themeBroadcasts()).toHaveLength(0);
    });

    it('sends it only after the save commits, and not at all when the save fails', async () => {
      const experimental = await import('../services/experimental-settings');
      const order: string[] = [];
      vi.mocked(experimental.saveSettings).mockImplementationOnce((async () => { order.push('save'); }) as never);
      orchestrationBroadcast.mockImplementation((channel: string) => { if (channel === IPC.APP.THEME_CHANGED) order.push('broadcast'); });
      try {
        await saveWithFlag({}, { themeGradients: false });
        expect(order).toEqual(['save', 'broadcast']);

        orchestrationBroadcast.mockClear();
        vi.mocked(experimental.getSettings).mockReturnValueOnce({} as never); // only the read before the save happens
        vi.mocked(experimental.saveSettings).mockRejectedValueOnce(new Error('disk full'));
        await expect(handleHandlers.get(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS)!({}, { themeGradients: false })).rejects.toThrow('disk full');
        expect(themeBroadcasts()).toHaveLength(0);
      } finally {
        orchestrationBroadcast.mockReset();
      }
    });
  });

  it('SAVE_EXPERIMENTAL_SETTINGS lets the Dispatcher follow its flag (#2535)', async () => {
    const dispatcher = await import('../services/dispatcher/dispatcher-service');
    await handleHandlers.get(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS)!({}, { dispatcher: true });
    expect(dispatcher.onExperimentalSettingsChanged).toHaveBeenCalled();
  });

  it('SAVE_EXPERIMENTAL_SETTINGS lets voice end when it or the Dispatcher is turned off', async () => {
    const voice = await import('../services/voice/voice-session-service');
    await handleHandlers.get(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS)!({}, { voiceDispatcher: false });
    expect(voice.onVoiceSettingsChanged).toHaveBeenCalled();
  });

  it.each([
    ['dispatcher'],
    ['voice'],
    ['voice-flag'],
  ])('SAVE_EXPERIMENTAL_SETTINGS: a failing %s follow-up after the save returns normally, logging only the error kind (#5104)', async (failing) => {
    const dispatcher = await import('../services/dispatcher/dispatcher-service');
    const voice = await import('../services/voice/voice-session-service');
    const error = new TypeError('private detail /Users/someone/project');
    if (failing === 'dispatcher') vi.mocked(dispatcher.onExperimentalSettingsChanged).mockRejectedValueOnce(error);
    if (failing === 'voice') vi.mocked(voice.onVoiceSettingsChanged).mockRejectedValueOnce(error);
    if (failing === 'voice-flag') orchestrationBroadcast.mockImplementationOnce(() => { throw error; });

    await expect(handleHandlers.get(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS)!({}, { chat: false })).resolves.toBeUndefined();

    // The other follow-ups still run.
    expect(dispatcher.onExperimentalSettingsChanged).toHaveBeenCalled();
    expect(voice.onVoiceSettingsChanged).toHaveBeenCalled();
    // Voice graduated: with nothing saved it reads on.
    expect(orchestrationBroadcast).toHaveBeenCalledWith(IPC.VOICE.FLAG_CHANGED, true);
    expect(logService.appLog).toHaveBeenCalledWith('core:ipc', 'warn', 'Experimental settings were saved, but a follow-up failed', {
      meta: { followUp: failing, errorType: 'TypeError' },
    });
    expect(JSON.stringify(vi.mocked(logService.appLog).mock.calls)).not.toContain('private detail');
  });

  it('SAVE_EXPERIMENTAL_SETTINGS still rejects when the save itself fails, with no follow-ups (#5104)', async () => {
    const experimental = await import('../services/experimental-settings');
    const dispatcher = await import('../services/dispatcher/dispatcher-service');
    vi.mocked(experimental.saveSettings).mockRejectedValueOnce(new Error('disk full'));

    await expect(handleHandlers.get(IPC.APP.SAVE_EXPERIMENTAL_SETTINGS)!({}, { chat: false })).rejects.toThrow('disk full');

    expect(dispatcher.onExperimentalSettingsChanged).not.toHaveBeenCalled();
  });

  it('sets only the gradient flag and refreshes each consumer after a successful IPC save', async () => {
    const experimental = await import('../services/experimental-settings');
    const handler = handleHandlers.get(IPC.APP.SET_THEME_GRADIENTS)!;
    vi.mocked(experimental.setStoredFlag).mockRejectedValueOnce(new Error('write refused'));
    await expect(handler({}, false)).rejects.toThrow('write refused');
    expect(orchestrationBroadcast).not.toHaveBeenCalled();
    expect(annexServer.broadcastThemeChanged).not.toHaveBeenCalled();
    expect(() => handler({}, { themeGradients: true, telemetry: false })).toThrow('must be a boolean');
    await handler({}, false);
    expect(vi.mocked(experimental.setStoredFlag).mock.calls).toEqual([['themeGradients', false], ['themeGradients', false]]);
    expect(experimental.saveSettings).not.toHaveBeenCalled();
    expect(orchestrationBroadcast).toHaveBeenCalledExactlyOnceWith(IPC.APP.THEME_CHANGED);
    expect(annexServer.broadcastThemeChanged).toHaveBeenCalledOnce();
  });

  it('SAVE_THEME reports the theme change', async () => {
    await handleHandlers.get(IPC.APP.SAVE_THEME)!({}, { themeId: 'nord' });
    expect(themeChanged).toHaveBeenCalledWith('nord');
  });

  it('SAVE_NOTIFICATION_SETTINGS delegates to notificationService', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_NOTIFICATION_SETTINGS)!;
    await handler({}, { enabled: false });
    expect(notificationService.saveSettings).toHaveBeenCalledWith({ enabled: false });
  });

  it('SEND_NOTIFICATION delegates to notificationService.sendNotification', async () => {
    const handler = handleHandlers.get(IPC.APP.SEND_NOTIFICATION)!;
    await handler({}, 'Title', 'Body', true, 'a1', 'p1');
    expect(notificationService.sendNotification).toHaveBeenCalledWith('Title', 'Body', true, 'a1', 'p1');
  });

  it('SEND_NOTIFICATION forwards an optional exact request token', async () => {
    await handleHandlers.get(IPC.APP.SEND_NOTIFICATION)!({}, 'Title', 'Body', true, 'a1', 'p1', 'request-token');
    expect(notificationService.sendNotification).toHaveBeenCalledWith('Title', 'Body', true, 'a1', 'p1', 'request-token');
  });

  it('CLOSE_NOTIFICATION delegates to notificationService.closeNotification', async () => {
    const handler = handleHandlers.get(IPC.APP.CLOSE_NOTIFICATION)!;
    await handler({}, 'a1', 'p1');
    expect(notificationService.closeNotification).toHaveBeenCalledWith('a1', 'p1');
  });

  // --- Theme ---

  it('returns a first-paint palette to a host window and refuses a subframe with one reply', () => {
    const handler = onHandlers.get(IPC.APP.BOOT_THEME)!;
    const reply = vi.fn();
    vi.mocked(themeService.getSettings).mockReturnValueOnce({ themeId: 'frost' });
    const host = createMockHostEvent();
    Object.defineProperty(host, 'returnValue', { set: reply });
    handler(host);
    expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      themeId: 'frost',
      vars: bootThemeVars(THEMES.frost, true),
    }));
    reply.mockClear();
    const subframe = createMockHostEvent({ subframeUrl: 'https://frame.example/' });
    Object.defineProperty(subframe, 'returnValue', { set: reply });
    handler(subframe);
    expect(reply).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('GET_THEME delegates to themeService', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_THEME)!;
    const result = await handler({});
    expect(themeService.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ themeId: 'dark' });
  });

  it('SAVE_THEME saves settings and broadcasts theme change', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_THEME)!;
    await handler({}, { themeId: 'light' });
    expect(themeService.saveSettings).toHaveBeenCalled();
    expect(annexServer.broadcastThemeChanged).toHaveBeenCalled();
  });

  it('SAVE_THEME tells every window, so open pop-outs follow (#1662)', async () => {
    await handleHandlers.get(IPC.APP.SAVE_THEME)!({}, { themeId: 'light' });
    expect(orchestrationBroadcast).toHaveBeenCalledExactlyOnceWith(IPC.APP.THEME_CHANGED);
  });

  it('SYNC_PLUGIN_THEMES forwards themes to plugin-theme-store', async () => {
    const handler = handleHandlers.get(IPC.APP.SYNC_PLUGIN_THEMES)!;
    const themes = [
      { id: 'plugin:pack:ocean', name: 'Ocean', type: 'dark' },
      { id: 'plugin:pack:sunrise', name: 'Sunrise', type: 'light' },
    ];
    await handler({}, themes);
    expect(mockSyncPluginThemes).toHaveBeenCalledWith(themes);
  });

  describe('SYNC_ACTIVE_THEME', () => {
    const workshop = {
      id: 'dark',
      type: 'dark' as const,
      colors: { ...THEMES['catppuccin-mocha'].colors, accent: '#ff8800' },
      gradients: { accent: 'linear-gradient(90deg, #ff8800, #ffcc00)' },
    };

    beforeEach(() => resetActiveTheme());

    it('stores the applied theme and tells Annex when it is the selected one', async () => {
      const handler = handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!;
      await handler({}, workshop);
      expect(getActiveTheme()).toEqual(workshop);
      expect(annexServer.broadcastThemeChanged).toHaveBeenCalledTimes(1);
    });

    it('does not re-broadcast an unchanged theme', async () => {
      const handler = handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!;
      await handler({}, workshop);
      await handler({}, { ...workshop });
      expect(annexServer.broadcastThemeChanged).toHaveBeenCalledTimes(1);
    });

    it('stores but does not broadcast a theme that is not the selected one', async () => {
      const handler = handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!;
      await handler({}, { ...workshop, id: 'catppuccin-mocha' });
      expect(getActiveTheme()?.id).toBe('catppuccin-mocha');
      expect(annexServer.broadcastThemeChanged).not.toHaveBeenCalled();
    });

    it.each([
      ['a missing id', { ...workshop, id: '' }],
      ['colors that are not an object', { ...workshop, colors: 'neon' }],
    ])('refuses a malformed payload: %s', (_label, theme) => {
      const handler = handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!;
      expect(() => handler({}, theme)).toThrow();
      expect(getActiveTheme()).toBeNull();
    });

    it.each([
      ['a missing color', { ...workshop, colors: { ...workshop.colors, base: undefined } }],
      ['a non-string color', { ...workshop, colors: { ...workshop.colors, text: 3 } }],
      ['an unknown gradient', { ...workshop, gradients: { glow: 'x' } }],
      ['only base, text and accent', { ...workshop, colors: { base: '#101820', text: '#e0f0ff', accent: '#ff8800' } }],
      ['empty colors', { ...workshop, colors: {} }],
      ['an unknown type', { ...workshop, type: 'sepia' }],
      ['no type', { id: workshop.id, colors: workshop.colors }],
    ])('accepts a theme with %s, without logging (#2472)', async (_label, theme) => {
      const handler = handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!;
      await handler({}, theme);
      expect(getActiveTheme()).toEqual(theme);
      expect(logService.appLog).not.toHaveBeenCalledWith('core:theme', expect.anything(), expect.anything(), expect.anything());
    });

    it('stores and broadcasts a pack theme that omits accent2 and overlay* (#2472)', async () => {
      const pack = {
        id: 'plugin:neon-themes:cyberpunk',
        type: 'dark' as const,
        colors: NEON_CYBERPUNK_THEME.colors,
        terminal: NEON_CYBERPUNK_THEME.terminal,
      };
      vi.mocked(themeService.getSettings).mockReturnValueOnce({ themeId: pack.id } as never);
      const handler = handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!;
      await handler({}, pack);
      expect(getActiveTheme()).toEqual(pack);
      expect(annexServer.broadcastThemeChanged).toHaveBeenCalledTimes(1);
      expect(logService.appLog).not.toHaveBeenCalledWith('core:theme', expect.anything(), expect.anything(), expect.anything());
    });

    describe('pop-out windows (#5635)', () => {
      const forge = {
        ...workshop,
        definition: { id: 'dark', name: 'Forge', type: 'dark' as const, colors: workshop.colors, hljs: {}, terminal: {}, fonts: { ui: 'Inter' } },
      };
      const windowWith = (id: number) => ({ isDestroyed: () => false, webContents: { id, send: vi.fn() } });

      it('hands the synced theme to GET_THEME when it is the selected one, so a pop-out can apply it', async () => {
        await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({}, forge);
        expect(await handleHandlers.get(IPC.APP.GET_THEME)!({})).toEqual({ themeId: 'dark', activeTheme: forge.definition });
      });

      it('ignores a stale saved palette when a selected pack is unavailable', async () => {
        await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({}, { id: forge.id, colors: workshop.colors });
        vi.mocked(themeService.getSettings).mockReturnValueOnce({ themeId: forge.id, activeTheme: forge.definition } as never);
        expect(await handleHandlers.get(IPC.APP.GET_THEME)!({})).toEqual({ themeId: forge.id });
      });

      it.each([
        ['a synced theme that is not the selected one', { ...forge, id: 'catppuccin-mocha' }],
        ['a synced theme without a definition', workshop],
      ])('leaves GET_THEME as the saved settings for %s', async (_label, theme) => {
        await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({}, theme);
        expect(await handleHandlers.get(IPC.APP.GET_THEME)!({})).toEqual({ themeId: 'dark' });
      });

      it('tells every window but the sender when the selected theme changes, so a pop-out that fell back reads again', async () => {
        const main = windowWith(7);
        const popout = windowWith(8);
        vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([main, popout] as never);

        await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({ sender: { id: 7 } }, forge);

        expect(popout.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC.APP.THEME_CHANGED);
        expect(main.webContents.send).not.toHaveBeenCalled();
      });

      it('stays quiet for an unchanged sync, so a window re-applying what main has cannot loop', async () => {
        const popout = windowWith(8);
        await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({ sender: { id: 7 } }, forge);
        vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([popout] as never);
        try {
          await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({ sender: { id: 7 } }, { ...forge });
          await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({ sender: { id: 8 } }, { ...forge });
        } finally {
          vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
        }
        expect(popout.webContents.send).not.toHaveBeenCalled();
      });

      it('stays quiet for a theme that is not the selected one: SAVE_THEME notifies once it is', async () => {
        const popout = windowWith(8);
        vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([popout] as never);
        await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({ sender: { id: 7 } }, { ...forge, id: 'catppuccin-mocha' });
        expect(popout.webContents.send).not.toHaveBeenCalled();
      });

      it('skips a destroyed window', async () => {
        const gone = { isDestroyed: () => true, webContents: { id: 9, send: vi.fn() } };
        vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([gone] as never);
        await handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!({ sender: { id: 7 } }, forge);
        expect(gone.webContents.send).not.toHaveBeenCalled();
      });
    });

    it('logs a refused payload (#2472)', () => {
      const handler = handleHandlers.get(IPC.APP.SYNC_ACTIVE_THEME)!;
      expect(() => handler({}, { id: 'plugin:neon-themes:cyberpunk', type: 'dark', colors: 'neon' })).toThrow();
      expect(logService.appLog).toHaveBeenCalledWith('core:theme', 'warn', 'Rejected active theme sync', {
        meta: { themeId: 'plugin:neon-themes:cyberpunk', error: expect.stringContaining('colors must be an object') },
      });
    });
  });

  it('UPDATE_TITLE_BAR_OVERLAY sets overlay on ALL windows on win32', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    const mockSetOverlay1 = vi.fn();
    const mockSetOverlay2 = vi.fn();
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([
      { isDestroyed: () => false, setTitleBarOverlay: mockSetOverlay1 } as any,
      { isDestroyed: () => false, setTitleBarOverlay: mockSetOverlay2 } as any,
    ]);

    const handler = handleHandlers.get(IPC.APP.UPDATE_TITLE_BAR_OVERLAY)!;
    await handler({}, { color: '#000', symbolColor: '#fff' });
    expect(mockSetOverlay1).toHaveBeenCalledWith({ color: '#000', symbolColor: '#fff' });
    expect(mockSetOverlay2).toHaveBeenCalledWith({ color: '#000', symbolColor: '#fff' });

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('limits a pop-out title bar update to the sending window', async () => {
    const oldPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const overlay = vi.fn();
    const mainOverlay = vi.fn();
    const popout = { webContents: { id: 12 }, isDestroyed: () => false, setTitleBarOverlay: overlay } as unknown as BrowserWindow;
    const list = vi.spyOn(windowHandlers, 'listPopoutWindows').mockReturnValue([{ window: popout, label: 'Canvas' }]);
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([
      { isDestroyed: () => false, setTitleBarOverlay: mainOverlay } as unknown as BrowserWindow,
      popout,
    ]);
    try {
      await handleHandlers.get(IPC.APP.UPDATE_TITLE_BAR_OVERLAY)!(createMockHostEvent({ id: 12 }), { color: '#000', symbolColor: '#fff' });
      expect(overlay).toHaveBeenCalledExactlyOnceWith({ color: '#000', symbolColor: '#fff' });
      expect(mainOverlay).not.toHaveBeenCalled();
    } finally {
      list.mockRestore();
      vi.mocked(BrowserWindow.getAllWindows).mockReset().mockReturnValue([]);
      Object.defineProperty(process, 'platform', { value: oldPlatform });
    }
  });

  it('UPDATE_TITLE_BAR_OVERLAY recolors Linux windows, whatever layout is saved (#3983)', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const experimental = await import('../services/experimental-settings');
    const handler = handleHandlers.get(IPC.APP.UPDATE_TITLE_BAR_OVERLAY)!;
    const mockSetOverlay = vi.fn();
    try {
      vi.mocked(experimental.getSettings).mockReturnValue({ newChrome: false } as never);
      vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([{ isDestroyed: () => false, setTitleBarOverlay: mockSetOverlay } as any]);
      await handler({}, { color: '#000', symbolColor: '#fff' });
      expect(mockSetOverlay).toHaveBeenCalledWith({ color: '#000', symbolColor: '#fff' });
    } finally {
      vi.mocked(experimental.getSettings).mockReturnValue({} as never);
      vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it('UPDATE_TITLE_BAR_OVERLAY skips destroyed windows', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    const mockSetOverlay = vi.fn();
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([
      { isDestroyed: () => true, setTitleBarOverlay: mockSetOverlay } as any,
    ]);

    const handler = handleHandlers.get(IPC.APP.UPDATE_TITLE_BAR_OVERLAY)!;
    await handler({}, { color: '#000', symbolColor: '#fff' });
    expect(mockSetOverlay).not.toHaveBeenCalled();

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  // --- Orchestrator ---

  it('GET_ORCHESTRATOR_SETTINGS delegates to orchestratorSettings', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_ORCHESTRATOR_SETTINGS)!;
    const result = await handler({});
    expect(orchestratorSettings.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ enabled: ['claude-code'] });
  });

  it('SAVE_ORCHESTRATOR_SETTINGS saves through the checked merge with a provider probe (#4140)', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_ORCHESTRATOR_SETTINGS)!;
    await handler({}, { enabled: ['claude-code', 'aider'] });
    expect(orchestratorSettings.updateSettingsChecked).toHaveBeenCalledTimes(1);
    expect(orchestratorSettings.updateSettings).not.toHaveBeenCalled();
    const [partial, probe] = (orchestratorSettings.updateSettingsChecked as unknown as Mock).mock.calls[0];
    expect(partial).toEqual({ enabled: ['claude-code', 'aider'] });
    // An unregistered CLI counts as not installed.
    await expect(probe('no-such-cli')).resolves.toBe(false);
  });

  it('SAVE_ORCHESTRATOR_SETTINGS rejects a refused save and reports no change (#4140)', async () => {
    vi.mocked(orchestratorSettings.updateSettingsChecked).mockRejectedValueOnce(new Error('At least one installed CLI must stay turned on.'));
    await expect(handleHandlers.get(IPC.APP.SAVE_ORCHESTRATOR_SETTINGS)!({}, { enabled: [] })).rejects.toThrow('At least one installed CLI must stay turned on.');
    expect(settingsChanged).not.toHaveBeenCalledWith('orchestrators');
  });

  it('SET_ORCHESTRATOR_HOOK_SERVER persists the pref and runs the side effect', async () => {
    const handler = handleHandlers.get(IPC.APP.SET_ORCHESTRATOR_HOOK_SERVER)!;
    await handler({}, 'copilot-cli', true);
    expect(orchestratorSettings.setHookServerEnabled).toHaveBeenCalledWith('copilot-cli', true);
    expect(onOrchestratorHookServerChanged).toHaveBeenCalledWith('copilot-cli', true);
  });

  // --- Headless ---

  it('GET_HEADLESS_SETTINGS delegates to headlessSettings', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_HEADLESS_SETTINGS)!;
    const result = await handler({});
    expect(headlessSettings.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ enabled: true });
  });

  it('SAVE_HEADLESS_SETTINGS delegates to headlessSettings.saveSettings', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_HEADLESS_SETTINGS)!;
    await handler({}, { enabled: false });
    expect(headlessSettings.saveSettings).toHaveBeenCalledWith({ enabled: false });
  });

  // --- Badge ---

  it('GET_BADGE_SETTINGS delegates to badgeSettings', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_BADGE_SETTINGS)!;
    const result = await handler({});
    expect(badgeSettings.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ showBadge: true });
  });

  it('SAVE_BADGE_SETTINGS delegates to badgeSettings.saveSettings', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_BADGE_SETTINGS)!;
    await handler({}, { showBadge: false });
    expect(badgeSettings.saveSettings).toHaveBeenCalledWith({ showBadge: false });
  });

  it('READ_CLIPBOARD_TEXT reads text through Electron native clipboard', async () => {
    const handler = handleHandlers.get(IPC.APP.READ_CLIPBOARD_TEXT)!;
    const result = await handler({});
    expect(clipboard.readText).toHaveBeenCalled();
    expect(result).toBe('native clipboard text');
  });

  // --- Dock Badge ---

  it('SET_DOCK_BADGE sets badge on macOS via app.dock.setBadge', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });

    const handler = handleHandlers.get(IPC.APP.SET_DOCK_BADGE)!;
    await handler({}, 5);
    expect(app.dock.setBadge).toHaveBeenCalledWith('5');

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('SET_DOCK_BADGE sets empty string for count 0 on macOS', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });

    const handler = handleHandlers.get(IPC.APP.SET_DOCK_BADGE)!;
    await handler({}, 0);
    expect(app.dock.setBadge).toHaveBeenCalledWith('');

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('SET_DOCK_BADGE uses app.setBadgeCount on Linux', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });

    const handler = handleHandlers.get(IPC.APP.SET_DOCK_BADGE)!;
    await handler({}, 3);
    expect(app.setBadgeCount).toHaveBeenCalledWith(3);

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('SET_DOCK_BADGE sets overlay icons on all live Windows windows', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    const mockSetOverlay1 = vi.fn();
    const mockSetOverlay2 = vi.fn();
    const mockSetOverlayDestroyed = vi.fn();
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([
      { isDestroyed: () => false, setOverlayIcon: mockSetOverlay1 } as any,
      { isDestroyed: () => false, setOverlayIcon: mockSetOverlay2 } as any,
      { isDestroyed: () => true, setOverlayIcon: mockSetOverlayDestroyed } as any,
    ]);

    const handler = handleHandlers.get(IPC.APP.SET_DOCK_BADGE)!;
    await handler({}, 3);

    const icon = vi.mocked(nativeImage.createFromPath).mock.results[0]?.value;
    expect(nativeImage.createFromPath).toHaveBeenCalledWith('/tmp/test-app');
    expect(mockSetOverlay1).toHaveBeenCalledWith(icon, '3');
    expect(mockSetOverlay2).toHaveBeenCalledWith(icon, '3');
    expect(mockSetOverlayDestroyed).not.toHaveBeenCalled();
    expect(app.setBadgeCount).not.toHaveBeenCalled();

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('SET_DOCK_BADGE clears Windows overlays when the count is zero', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    const mockSetOverlay = vi.fn();
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([
      { isDestroyed: () => false, setOverlayIcon: mockSetOverlay } as any,
    ]);

    const handler = handleHandlers.get(IPC.APP.SET_DOCK_BADGE)!;
    await handler({}, 0);

    expect(nativeImage.createFromPath).not.toHaveBeenCalled();
    expect(mockSetOverlay).toHaveBeenCalledWith(null, '0');

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  // --- Auto-update ---

  it('GET_UPDATE_SETTINGS delegates to autoUpdateService', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_UPDATE_SETTINGS)!;
    const result = await handler({});
    expect(autoUpdateService.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ autoUpdate: true });
  });

  it('SAVE_UPDATE_SETTINGS starts periodic checks only when autoUpdate turns on', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_UPDATE_SETTINGS)!;
    await handler({}, { autoUpdate: true }); // Saved value is already true: no restart of startup checks.
    expect(autoUpdateService.startPeriodicChecks).not.toHaveBeenCalled();
    vi.mocked(autoUpdateService.updateSettings).mockImplementationOnce(async (change) => change({ autoUpdate: false } as never));
    await handler({}, { autoUpdate: true });
    expect(autoUpdateService.startPeriodicChecks).toHaveBeenCalledOnce();
  });

  it('SAVE_UPDATE_SETTINGS keeps a saved dismissedVersion when a window saves a stale copy (#4140)', async () => {
    // One persisted file behind both the whole-object save and the serialized merge.
    let saved: Record<string, unknown> = { autoUpdate: true, previewChannel: false, lastCheck: '2026-12-01T00:00:00.000Z', lastCheckError: null, dismissedVersion: '2.0.0', lastSeenVersion: '1.9.0' };
    vi.mocked(autoUpdateService.saveSettings).mockImplementation(async (next) => { saved = { ...next }; });
    vi.mocked(autoUpdateService.updateSettings).mockImplementation(async (change) => { saved = change(saved as never); return saved as never; });
    // The window still holds the values from before the updater dismissed 2.0.0.
    await handleHandlers.get(IPC.APP.SAVE_UPDATE_SETTINGS)!({}, { autoUpdate: false, previewChannel: false, lastCheck: null, lastCheckError: null, dismissedVersion: null, lastSeenVersion: '1.9.0' });
    expect(saved).toMatchObject({ autoUpdate: false, dismissedVersion: '2.0.0', lastCheck: '2026-12-01T00:00:00.000Z' });
  });

  it('SAVE_UPDATE_SETTINGS stops periodic checks when autoUpdate disabled', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_UPDATE_SETTINGS)!;
    await handler({}, { autoUpdate: false });
    expect(autoUpdateService.stopPeriodicChecks).toHaveBeenCalled();
  });

  it('CHECK_FOR_UPDATES delegates to autoUpdateService.checkForUpdates(true)', async () => {
    const handler = handleHandlers.get(IPC.APP.CHECK_FOR_UPDATES)!;
    await handler({});
    expect(autoUpdateService.checkForUpdates).toHaveBeenCalledWith(true);
  });

  it('GET_UPDATE_STATUS delegates to autoUpdateService.getStatus', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_UPDATE_STATUS)!;
    const result = await handler({});
    expect(autoUpdateService.getStatus).toHaveBeenCalled();
    expect(result).toEqual({ state: 'idle' });
  });

  const updateReady = () => vi.mocked(autoUpdateService.getStatus).mockReturnValue({ state: 'ready' } as never);

  it('RESTART awaits the bounded exit flush before exiting', async () => {
    let release!: () => void;
    const flush = vi.spyOn(telemetry, 'flushBeforeExit').mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    try {
      const pending = handleHandlers.get(IPC.APP.RESTART)!({});
      await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
      expect(app.exit).not.toHaveBeenCalled();
      release();
      await pending;
      expect(app.exit).toHaveBeenCalledWith(0);
    } finally {
      flush.mockRestore();
    }
  });

  it('RESTART flushes pending agent configs before exiting', async () => {
    const order: string[] = [];
    mockFlushAllAgentConfigs.mockImplementationOnce(async () => { order.push('flush'); });
    vi.mocked(app.exit).mockImplementationOnce(() => { order.push('exit'); });
    await handleHandlers.get(IPC.APP.RESTART)!({});
    expect(app.relaunch).toHaveBeenCalled();
    expect(order).toEqual(['flush', 'exit']);
  });

  it('RESTART records the awake Dispatchers before the shutdown stops them (#5641)', async () => {
    const order: string[] = [];
    vi.mocked(captureAwakeDispatchersForRestart).mockImplementationOnce(async () => { order.push('capture'); });
    mockFlushAllAgentConfigs.mockImplementationOnce(async () => { order.push('flush'); });
    vi.mocked(app.exit).mockImplementationOnce(() => { order.push('exit'); });
    await handleHandlers.get(IPC.APP.RESTART)!({});
    expect(order).toEqual(['capture', 'flush', 'exit']);
  });

  it('a second RESTART joins the first instead of recording again after its shutdown (#5641)', async () => {
    let release!: () => void;
    const flush = vi.spyOn(telemetry, 'flushBeforeExit').mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    try {
      const first = handleHandlers.get(IPC.APP.RESTART)!({});
      await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
      const second = handleHandlers.get(IPC.APP.RESTART)!({});
      release();
      await Promise.all([first, second]);
      expect(captureAwakeDispatchersForRestart).toHaveBeenCalledOnce();
      expect(flush).toHaveBeenCalledOnce();
      expect(app.relaunch).toHaveBeenCalledOnce();
    } finally {
      flush.mockRestore();
    }
  });

  it('RESTART clears the record and reopens launches when the relaunch fails', async () => {
    vi.mocked(app.relaunch).mockImplementationOnce(() => { throw new Error('relaunch failed'); });
    await expect(handleHandlers.get(IPC.APP.RESTART)!({})).rejects.toThrow('relaunch failed');
    expect(clearPendingResume).toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
    // The app stays: agents can be woken again, as after a failed update apply.
    expect(launchesOpen()).toBe(true);
  });

  it('RESTART still restarts when recording the awake Dispatchers fails', async () => {
    vi.mocked(captureAwakeDispatchersForRestart).mockRejectedValueOnce(new Error('disk full'));
    await handleHandlers.get(IPC.APP.RESTART)!({});
    expect(app.relaunch).toHaveBeenCalled();
    expect(app.exit).toHaveBeenCalledWith(0);
    expect(logService.appLog).toHaveBeenCalledWith('core:shutdown', 'error', 'Failed to record the awake Dispatchers: disk full');
  });

  it('RESTART still exits when the agent config flush fails', async () => {
    mockFlushAllAgentConfigs.mockRejectedValueOnce(new Error('disk full'));
    await handleHandlers.get(IPC.APP.RESTART)!({});
    expect(app.exit).toHaveBeenCalledWith(0);
    expect(logService.appLog).toHaveBeenCalledWith('core:shutdown', 'error', 'Failed to flush agent configs: disk full');
  });

  it('CONFIRM_UPDATE_RESTART captures sessions, stops agents and flushes before relaunch (#2053)', async () => {
    updateReady();
    const order: string[] = [];
    vi.mocked(captureSessionState).mockImplementationOnce(async () => { order.push('capture'); });
    vi.mocked(ptyManagerMock.killAll).mockImplementationOnce(async () => { order.push('stop'); });
    mockFlushAllAgentConfigs.mockImplementationOnce(async () => { order.push('flush'); });
    vi.mocked(autoUpdateService.applyUpdate).mockImplementationOnce(async (_status, options) => {
      expect(launchesOpen()).toBe(true);
      expect(captureSessionState).not.toHaveBeenCalled();
      order.push('install');
      await options?.beforeRestart?.();
      order.push('apply');
      // Once shutdown has begun, launches stay closed through relaunch.
      expect(launchesOpen()).toBe(false);
    });
    await handleHandlers.get(IPC.APP.CONFIRM_UPDATE_RESTART)!({}, { agentNames: { a1: 'gallant-swift' } });
    expect(order).toEqual(['install', 'capture', 'stop', 'flush', 'apply']);
  });

  it('CONFIRM_UPDATE_RESTART checks the update is ready before stopping anything', async () => {
    await expect(handleHandlers.get(IPC.APP.CONFIRM_UPDATE_RESTART)!({}, { agentNames: {} })).rejects.toThrow('No update ready to apply');
    expect(ptyManagerMock.killAll).not.toHaveBeenCalled();
    expect(captureSessionState).not.toHaveBeenCalled();
    expect(launchesOpen()).toBe(true);
  });

  it('a second CONFIRM_UPDATE_RESTART joins the first instead of reopening launches mid-apply', async () => {
    updateReady();
    let finishApply!: () => void;
    vi.mocked(autoUpdateService.applyUpdate).mockImplementationOnce(async (_status, options) => {
      await options?.beforeRestart?.();
      await new Promise<void>((r) => { finishApply = r; });
    });
    const first = handleHandlers.get(IPC.APP.CONFIRM_UPDATE_RESTART)!({}, { agentNames: {} });
    await vi.waitFor(() => expect(finishApply).toBeTypeOf('function'));
    // The double-click: the state left 'ready' when the first apply began.
    vi.mocked(autoUpdateService.getStatus).mockReturnValue({ state: 'idle' } as never);
    const second = handleHandlers.get(IPC.APP.CONFIRM_UPDATE_RESTART)!({}, { agentNames: {} });
    for (let i = 0; i < 16; i++) await Promise.resolve();
    expect(launchesOpen()).toBe(false);
    expect(autoUpdateService.applyUpdate).toHaveBeenCalledOnce();
    expect(captureSessionState).toHaveBeenCalledOnce();
    finishApply();
    await Promise.all([first, second]);
  });

  it('CONFIRM_UPDATE_RESTART reopens launches when the update fails to apply', async () => {
    updateReady();
    vi.mocked(autoUpdateService.applyUpdate).mockRejectedValueOnce(new Error('Update.exe not found'));
    await expect(handleHandlers.get(IPC.APP.CONFIRM_UPDATE_RESTART)!({}, { agentNames: {} })).rejects.toThrow('Update.exe not found');
    expect(captureSessionState).not.toHaveBeenCalled();
    expect(ptyManagerMock.killAll).not.toHaveBeenCalled();
    expect(clearPendingResume).toHaveBeenCalledOnce();
    expect(launchesOpen()).toBe(true);
  });

  it('a remote restart closes launches and rechecks the approved state across capture and shutdown', async () => {
    updateReady();
    const gates: boolean[] = [];
    const validate = vi.fn(() => { gates.push(launchesOpen()); expect(agentWorkOpen()).toBe(launchesOpen()); });
    await applyUpdateRestart({ agentNames: {} }, validate);
    expect(gates).toEqual([true, false, false, false, false]);
    expect(autoUpdateService.applyUpdate).toHaveBeenCalledWith(undefined,
      { requireApplied: true, beforeRestart: expect.any(Function), validateInstall: validate });
    expect(clearPendingResume).toHaveBeenCalledOnce();
    expect(launchesOpen()).toBe(true);
  });

  it('a changed remote gate after capture does not stop agents or relaunch, and reopens launches', async () => {
    updateReady();
    let checks = 0;
    await expect(applyUpdateRestart({ agentNames: {} }, () => {
      if (++checks === 3) throw new Error('Another agent started working');
    })).rejects.toThrow('Another agent started working');
    expect(captureSessionState).toHaveBeenCalledOnce();
    expect(ptyManagerMock.killAll).not.toHaveBeenCalled();
    expect(autoUpdateService.applyUpdate).toHaveBeenCalledOnce();
    expect(clearPendingResume).toHaveBeenCalledOnce();
    expect(launchesOpen()).toBe(true);
  });

  it('refuses newly working agents after draining spawns without stopping or restoring their config', async () => {
    updateReady();
    let working = false;
    vi.mocked(whenSpawnsSettled).mockImplementationOnce(async () => { working = true; });
    await expect(applyUpdateRestart({ agentNames: {} }, () => {
      if (working) throw new Error('An agent started working during the drain');
    })).rejects.toThrow('started working during the drain');
    expect(ptyManagerMock.killAll).not.toHaveBeenCalled();
    expect(headlessManagerMock.stopAll).not.toHaveBeenCalled();
    expect(autoUpdateService.applyUpdate).toHaveBeenCalledOnce();
    expect(clearPendingResume).toHaveBeenCalledOnce();
    expect(launchesOpen()).toBe(true);
    expect(agentWorkOpen()).toBe(true);
  });

  it('GET_PENDING_RELEASE_NOTES delegates to autoUpdateService', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_PENDING_RELEASE_NOTES)!;
    const result = await handler({});
    expect(autoUpdateService.getPendingReleaseNotes).toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('CLEAR_PENDING_RELEASE_NOTES delegates to autoUpdateService', async () => {
    const handler = handleHandlers.get(IPC.APP.CLEAR_PENDING_RELEASE_NOTES)!;
    await handler({});
    expect(autoUpdateService.clearPendingReleaseNotes).toHaveBeenCalled();
  });

  it('GET_VERSION_HISTORY delegates to autoUpdateService', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_VERSION_HISTORY)!;
    const result = await handler({});
    expect(autoUpdateService.getVersionHistory).toHaveBeenCalled();
    expect(result).toEqual([]);
  });

  // --- Notification sound switches ---

  it('GET_SOUND_SETTINGS delegates to soundService', async () => {
    const handler = handleHandlers.get(IPC.APP.GET_SOUND_SETTINGS)!;
    const result = await handler({});
    expect(soundService.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ packId: 'default', enabled: true });
  });

  it('SAVE_SOUND_SETTINGS delegates to soundService.saveSettings', async () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_SOUND_SETTINGS)!;
    await handler({}, { packId: 'custom', enabled: false });
    expect(soundService.saveSettings).toHaveBeenCalledWith({ packId: 'custom', enabled: false });
  });

  // --- Logging ---

  it('GET_LOG_SETTINGS delegates to logSettings', async () => {
    const handler = handleHandlers.get(IPC.LOG.GET_LOG_SETTINGS)!;
    const result = await handler({});
    expect(logSettings.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ enabled: true, namespaces: {} });
  });

  it('SAVE_LOG_SETTINGS delegates to logSettings.saveSettings', async () => {
    const handler = handleHandlers.get(IPC.LOG.SAVE_LOG_SETTINGS)!;
    await handler({}, { enabled: false, namespaces: {} });
    expect(logSettings.saveSettings).toHaveBeenCalledWith({ enabled: false, namespaces: {} });
  });

  it('GET_LOG_NAMESPACES lists the known namespaces plus those written through diag', async () => {
    const handler = handleHandlers.get(IPC.LOG.GET_LOG_NAMESPACES)!;
    const result = await handler({});
    expect(result).toEqual(listLogNamespaces(getDiagNamespaces()));
    expect(result).toEqual(expect.arrayContaining([...KNOWN_LOG_NAMESPACES]));
  });

  it('GET_LOG_PATH returns the local log folder, created if missing', async () => {
    const handler = handleHandlers.get(IPC.LOG.GET_LOG_PATH)!;
    const result = await handler({});
    expect(result).toBe(getLogDir());
    expect(result).toMatch(/[\\/]\.clubhouse[\\/]logs$/);
  });

  it('registers no Clubhouse Mode settings channels: Clubhouse Mode was retired (#2901)', () => {
    expect(handleHandlers.has('app:get-clubhouse-mode-settings')).toBe(false);
    expect(handleHandlers.has('app:save-clubhouse-mode-settings')).toBe(false);
  });

  // --- Input validation ---

  it('rejects non-string URL for OPEN_EXTERNAL_URL', () => {
    const handler = handleHandlers.get(IPC.APP.OPEN_EXTERNAL_URL)!;
    expect(() => handler({}, 123)).toThrow('must be a string');
  });

  it('rejects non-object for SAVE_NOTIFICATION_SETTINGS', () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_NOTIFICATION_SETTINGS)!;
    expect(() => handler({}, 'not-object')).toThrow('must be an object');
  });

  it('rejects non-boolean for SEND_NOTIFICATION silent param', () => {
    const handler = handleHandlers.get(IPC.APP.SEND_NOTIFICATION)!;
    expect(() => handler({}, 'Title', 'Body', 'not-boolean')).toThrow('must be a boolean');
  });

  it('rejects non-number for SET_DOCK_BADGE', () => {
    const handler = handleHandlers.get(IPC.APP.SET_DOCK_BADGE)!;
    expect(() => handler({}, 'not-a-number')).toThrow('must be a number');
  });

  it('rejects non-object for SAVE_UPDATE_SETTINGS', () => {
    const handler = handleHandlers.get(IPC.APP.SAVE_UPDATE_SETTINGS)!;
    expect(() => handler({}, 'not-object')).toThrow('must be an object');
  });

  describe('GET_HELPER_ROUTING (#2786)', () => {
    it('with no argument, reads as it always did', async () => {
      await handleHandlers.get(IPC.APP.GET_HELPER_ROUTING)!({});
      expect(readHelperRouting).toHaveBeenCalledTimes(1);
      expect(readHelperRouting).toHaveBeenCalledWith(undefined);
    });

    it('passes { refresh: true } on', async () => {
      await handleHandlers.get(IPC.APP.GET_HELPER_ROUTING)!({}, { refresh: true });
      expect(readHelperRouting).toHaveBeenCalledWith({ refresh: true });
    });

    it.each<[string, unknown]>([
      ['refresh false', { refresh: false }],
      ['refresh not a boolean', { refresh: 'true' }],
      ['an empty object', {}],
      ['a key it does not take', { refresh: true, projectPath: '/p' }],
      ['null', null],
      ['a boolean', true],
      ['an array', [{ refresh: true }]],
    ])('refuses %s, and reads nothing', (_name, arg) => {
      expect(() => handleHandlers.get(IPC.APP.GET_HELPER_ROUTING)!({}, arg)).toThrow(/arg1 must be/);
      expect(readHelperRouting).not.toHaveBeenCalled();
    });
  });

  describe('GET_USAGE_SUMMARY (#4788)', () => {
    it('reads from what is cached, or asks each CLI again with { refreshQuota: true }', async () => {
      await handleHandlers.get(IPC.APP.GET_USAGE_SUMMARY)!({}, 7);
      expect(readUsageSummary).toHaveBeenLastCalledWith(7, undefined);
      await handleHandlers.get(IPC.APP.GET_USAGE_SUMMARY)!({}, 1, { refreshQuota: true });
      expect(readUsageSummary).toHaveBeenLastCalledWith(1, { refreshQuota: true });
    });

    it.each<[string, unknown]>([
      ['refreshQuota false', { refreshQuota: false }],
      ['a key it does not take', { refreshQuota: true, dir: '/x' }],
      ['a boolean', true],
    ])('refuses %s, and reads nothing', (_name, arg) => {
      readUsageSummary.mockClear();
      expect(() => handleHandlers.get(IPC.APP.GET_USAGE_SUMMARY)!({}, 1, arg)).toThrow(/arg2 must be/);
      expect(readUsageSummary).not.toHaveBeenCalled();
    });
  });

  it('SAVE_ORCHESTRATION_SETTINGS saves and broadcasts the new settings (#2228)', async () => {
    await handleHandlers.get(IPC.APP.SAVE_ORCHESTRATION_SETTINGS)!({}, { globalHelperCap: 7 });
    expect(orchestrationBroadcast).toHaveBeenCalledWith(IPC.APP.ORCHESTRATION_SETTINGS_CHANGED, { globalHelperCap: 7 });
  });

  describe('DEV_SIMULATE_UPDATE_RESTART guard', () => {
    it('registers DEV_SIMULATE_UPDATE_RESTART when app is not packaged and omits it when packaged', () => {
      expect(handleHandlers.has(IPC.APP.DEV_SIMULATE_UPDATE_RESTART)).toBe(true);

      const originalIsPackaged = app.isPackaged;
      try {
        (app as { isPackaged: boolean }).isPackaged = true;
        handleHandlers.clear();
        registerAppHandlers();
        expect(handleHandlers.has(IPC.APP.DEV_SIMULATE_UPDATE_RESTART)).toBe(false);
      } finally {
        (app as { isPackaged: boolean }).isPackaged = originalIsPackaged;
      }
    });
  });
});
