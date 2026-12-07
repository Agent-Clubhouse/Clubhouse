import { createHash } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AccessLevel } from '../../shared/agent-access';
import { APP_UPDATE_FAILURE_MESSAGES } from '../../shared/app-update';
import { canonical } from '../../shared/canonical';
import type { FeedbackStatus } from '../../shared/feedback-types';
import type { LoggingSettings, Project, SoundPackInfo, UpdateSettings, UpdateStatus } from '../../shared/types';
import type { UsageSummary } from '../../shared/usage-summary';
import { createAnnexAppParityHost, type AnnexAppParityDeps } from './annex-app-parity';
import { LastAvailableCliError } from './orchestrator-settings';
import type { PeekedSettings, SettingsCommitPrecondition } from './settings-store';
import { SoundPackNotPublishedError } from './sound-pack-import-model';

const rev = (raw: unknown) => createHash('sha256').update(canonical(raw)).digest('hex');

function makeDeps(overrides: Partial<AnnexAppParityDeps> = {}): AnnexAppParityDeps {
  const files: Record<string, PeekedSettings> = {
    'logging-settings.json': {
      enabled: true,
      namespaces: { 'core:ipc': true },
      retention: 'medium',
      minLogLevel: 'info',
      telemetryRecording: true,
      telemetryLevel: 'detailed',
      telemetryLevelMigrated: true,
      legacyField: 'keep-me',
    },
    'theme-settings.json': { themeId: 'catppuccin-mocha' },
    'orchestrator-settings.json': { enabled: ['claude-code'], hookServerEnabled: { 'claude-code': true }, autoDetected: true },
    'headless-settings.json': { enabled: true, defaultMode: 'headless', projectOverrides: { '/abs/proj-1': 'interactive', '/abs/unregistered': 'headless' } },
    'free-agent-settings.json': { defaultMode: 'skip-all', defaultAccess: 'ask', projectOverrides: { '/abs/legacy': 'auto' } },
    'orchestration-settings.json': { globalHelperCap: 6, controllerHelperCap: 2, autoHelpers: true, copilotAuto: true },
    'session-settings.json': { promptForName: true, projectOverrides: { '/abs/proj-1': false, '/abs/unregistered': true } },
    'experimental-settings.json': { chat: true, goobers: true, unknownArbitraryFlag: true },
  };
  let loggingState: LoggingSettings = {
    enabled: true,
    namespaces: { 'core:ipc': true },
    retention: 'medium',
    minLogLevel: 'info',
    telemetryRecording: true,
    telemetryLevel: 'detailed',
    telemetryLevelMigrated: true,
  };
  let themeState: { themeId: string; legacyThemeKey?: string } = { themeId: 'catppuccin-mocha', legacyThemeKey: 'keep' };
  let orchestratorState: { enabled: string[]; hookServerEnabled?: Partial<Record<string, boolean>>; autoDetected?: boolean } = {
    enabled: ['claude-code'],
    hookServerEnabled: { 'claude-code': true },
    autoDetected: true,
  };
  let headlessState: { enabled?: boolean; defaultMode?: 'headless' | 'interactive'; projectOverrides?: Record<string, 'headless' | 'interactive'> } = {
    enabled: true,
    defaultMode: 'headless',
    projectOverrides: { '/abs/proj-1': 'interactive', '/abs/unregistered': 'headless' },
  };
  let defaultAccessState: AccessLevel = 'ask';
  let orchestrationState: { globalHelperCap: number; controllerHelperCap?: number; autoHelpers?: boolean; copilotAuto?: boolean } = {
    globalHelperCap: 6,
    controllerHelperCap: 2,
    autoHelpers: true,
    copilotAuto: true,
  };
  let sessionState: { promptForName: boolean; projectOverrides?: Record<string, boolean> } = {
    promptForName: true,
    projectOverrides: { '/abs/proj-1': false, '/abs/unregistered': true },
  };
  const projects: Project[] = [
    { id: 'proj-1', name: 'Project One', path: '/abs/proj-1' },
  ];

  return {
    peekSettings: vi.fn((file: string) => files[file] ?? 'missing'),
    getLoggingSettings: vi.fn(() => ({ ...loggingState, namespaces: { ...loggingState.namespaces } })),
    updateLoggingSettings: vi.fn(async (fn, precondition?: SettingsCommitPrecondition) => {
      precondition?.check();
      loggingState = fn(loggingState);
      files['logging-settings.json'] = { ...(files['logging-settings.json'] as Record<string, unknown>), ...loggingState };
      return loggingState;
    }),
    syncLocalRecording: vi.fn(async () => {}),
    getLogNamespaces: vi.fn(() => ['core:ipc', 'core:annex', 'core:usage']),
    getThemeSettings: vi.fn(() => ({ themeId: themeState.themeId })),
    updateThemeSettings: vi.fn(async (fn, precondition?: SettingsCommitPrecondition) => {
      precondition?.check();
      themeState = fn(themeState);
      files['theme-settings.json'] = { ...(files['theme-settings.json'] as Record<string, unknown>), ...themeState };
      return themeState;
    }),
    recordThemeChanged: vi.fn(),
    broadcastThemeChangedToWindows: vi.fn(),
    broadcastThemeChangedToAnnex: vi.fn(),
    getBuiltinThemes: vi.fn(() => [
      { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', type: 'dark' as const },
      { id: 'dracula', name: 'Dracula', type: 'dark' as const },
    ]),
    getPluginThemes: vi.fn(() => [{ id: 'plugin:solar', name: 'Solar token=sk-secret1234567890123456', type: 'light' as const }]),
    getOrchestratorSettings: vi.fn(() => ({
      enabled: [...orchestratorState.enabled],
      hookServerEnabled: { ...orchestratorState.hookServerEnabled },
      autoDetected: orchestratorState.autoDetected,
    })),
    getRegisteredProviders: vi.fn(() => [
      { id: 'claude-code', displayName: 'Claude Code' },
      { id: 'codex-cli', displayName: 'Codex CLI' },
    ]),
    updateOrchestratorSettingsChecked: vi.fn(async (partial, _isAvailable, precondition?: SettingsCommitPrecondition) => {
      precondition?.check();
      orchestratorState = { ...orchestratorState, ...partial };
      files['orchestrator-settings.json'] = { ...(files['orchestrator-settings.json'] as Record<string, unknown>), ...orchestratorState };
      return orchestratorState;
    }),
    isOrchestratorAvailable: vi.fn(async () => true),
    setOrchestratorHookServerEnabled: vi.fn(async (orchestratorId, enabled, precondition?: SettingsCommitPrecondition) => {
      precondition?.check();
      orchestratorState = {
        ...orchestratorState,
        hookServerEnabled: { ...orchestratorState.hookServerEnabled, [orchestratorId]: enabled },
      };
      files['orchestrator-settings.json'] = { ...(files['orchestrator-settings.json'] as Record<string, unknown>), ...orchestratorState };
      return orchestratorState;
    }),
    onOrchestratorHookServerChanged: vi.fn(async () => {}),
    getHeadlessSettings: vi.fn(() => ({
      ...headlessState,
      projectOverrides: headlessState.projectOverrides ? { ...headlessState.projectOverrides } : undefined,
    })),
    updateHeadlessSettings: vi.fn(async (fn, precondition?: SettingsCommitPrecondition) => {
      precondition?.check();
      headlessState = fn(headlessState);
      files['headless-settings.json'] = { ...(files['headless-settings.json'] as Record<string, unknown>), ...headlessState };
      return headlessState;
    }),
    getDefaultAccess: vi.fn(() => defaultAccessState),
    setDefaultAccess: vi.fn(async (level, precondition?: SettingsCommitPrecondition) => {
      precondition?.check();
      defaultAccessState = level;
      files['free-agent-settings.json'] = { ...(files['free-agent-settings.json'] as Record<string, unknown>), defaultAccess: level };
    }),
    getOrchestrationSettings: vi.fn(() => ({ ...orchestrationState })),
    saveOrchestrationSettings: vi.fn(async (settings, options) => {
      options?.precondition?.check();
      orchestrationState = {
        ...orchestrationState,
        globalHelperCap: settings.globalHelperCap,
        ...(settings.controllerHelperCap !== undefined && { controllerHelperCap: settings.controllerHelperCap }),
      };
      files['orchestration-settings.json'] = { ...(files['orchestration-settings.json'] as Record<string, unknown>), ...orchestrationState };
    }),
    broadcastOrchestrationSettingsChanged: vi.fn(),
    getSessionSettings: vi.fn(() => ({
      ...sessionState,
      projectOverrides: sessionState.projectOverrides ? { ...sessionState.projectOverrides } : undefined,
    })),
    updateSessionSettings: vi.fn(async (fn, precondition?: SettingsCommitPrecondition) => {
      precondition?.check();
      sessionState = fn(sessionState);
      files['session-settings.json'] = { ...(files['session-settings.json'] as Record<string, unknown>), ...sessionState };
      return sessionState;
    }),
    getExperimentalSettingsForRenderer: vi.fn(() => ({ chat: true, goobers: true, unknownArbitraryFlag: true })),
    isExperimentalSettingsUnreadable: vi.fn(() => false),
    isPreviewEligible: vi.fn(() => true),
    listProjects: vi.fn(async () => projects),
    readUsageSummary: vi.fn(async (days) => ({
      days,
      since: '2026-12-05',
      providers: [{
        id: 'claude-code',
        name: 'Claude Code',
        quotaKind: 'reader',
        quota: { state: 'ok', source: 'cli', asOf: '2026-12-05T00:00:00Z', windows: { session: { used: 10, resetsAt: '2026-12-05T01:00:00Z' } } },
      }],
      roles: [],
      otherProviders: [],
      noLines: false,
      linesRecorded: true,
    } as unknown as UsageSummary)),
    maskSyntheticQuotaView: vi.fn((_id, quota) => quota),
    providerQuotaProjections: vi.fn(() => ({})),
    getAllSoundPacks: vi.fn(async (): Promise<SoundPackInfo[]> => [
      { id: 'retro', name: 'Retro', description: 'Auth Bearer sk-1234567890abcdef123456', sounds: { 'agent-done': 'agent-done.mp3' }, source: 'user' },
      { id: 'plugin:chime', name: 'Chime', sounds: { error: 'error.wav' }, source: 'plugin', pluginId: 'chime' },
    ]),
    deleteSoundPack: vi.fn(async (packId: string) => packId === 'retro'),
    getUpdateStatus: vi.fn((): UpdateStatus => ({
      state: 'error',
      availableVersion: '1.2.3',
      releaseNotes: 'Fixes bug',
      releaseMessage: 'New release',
      downloadProgress: 50,
      error: 'ENOENT /Users/secret/Library/Caches/clubhouse/installer.dmg',
      errorCategory: 'download',
      downloadPath: '/Users/secret/Library/Caches/clubhouse/installer.dmg',
      artifactUrl: 'https://example.com/releases/1.2.3.dmg',
      applyAttempted: false,
    })),
    getUpdateSettings: vi.fn((): UpdateSettings => ({
      autoUpdate: true,
      previewChannel: false,
      lastCheck: '2026-12-05T10:00:00.000Z',
      lastCheckError: null,
      dismissedVersion: null,
      lastSeenVersion: '1.2.2',
    })),
    getAppVersion: vi.fn(() => '1.2.2'),
    getSelfUpdateUnsupportedReason: vi.fn(() => null),
    isFeedbackEnabled: vi.fn(() => true),
    getStoppedFeedbackStatus: vi.fn((): FeedbackStatus => ({
      started: false,
      state: 'disconnected',
      connected: false,
      enrolled: false,
      canCapture: false,
      notice: null,
      expiresAt: null,
      storage: { available: true },
      outbox: {
        state: 'checking',
        pending: 0,
        blocked: 0,
        heldForEnrollment: 0,
        heldBytes: 0,
        heldUnreadable: 0,
        heldUnreadableBytes: 0,
        releaseToken: null,
        clearToken: null,
        bytes: 0,
        maxItems: 10,
        maxBytes: 32 * 1024 * 1024,
      },
      received: [],
    })),
    getFeedbackStatus: vi.fn(async (): Promise<FeedbackStatus> => ({
      started: true,
      state: 'connected',
      connected: true,
      enrolled: true,
      canCapture: true,
      notice: null,
      expiresAt: '2027-01-05T00:00:00.000Z',
      storage: { available: true },
      outbox: {
        state: 'idle',
        pending: 2,
        blocked: 0,
        heldForEnrollment: 1,
        heldBytes: 2048,
        heldUnreadable: 0,
        heldUnreadableBytes: 0,
        releaseToken: 'r'.repeat(64),
        clearToken: 'c'.repeat(64),
        bytes: 4096,
        maxItems: 10,
        maxBytes: 32 * 1024 * 1024,
      },
      received: ['local-only-id'],
    })),
    connectFeedback: vi.fn(async (_invitation, assertAuthorized) => {
      assertAuthorized?.();
      return {
        connected: true,
        status: {
          started: true,
          state: 'connected' as const,
          connected: true,
          enrolled: true,
          canCapture: true,
          notice: null,
          expiresAt: '2027-01-05T00:00:00.000Z',
          storage: { available: true as const },
          outbox: {
            state: 'idle',
            pending: 0,
            blocked: 0,
            heldForEnrollment: 0,
            heldBytes: 0,
            heldUnreadable: 0,
            heldUnreadableBytes: 0,
            releaseToken: null,
            clearToken: null,
            bytes: 0,
            maxItems: 10,
            maxBytes: 32 * 1024 * 1024,
          },
          received: ['local-only-id'],
        },
      };
    }),
    disconnectFeedback: vi.fn(async (assertAuthorized) => {
      assertAuthorized?.();
      return {
        forgotten: true,
        revoked: true,
        status: {
          started: true,
          state: 'disconnected' as const,
          connected: false,
          enrolled: false,
          canCapture: false,
          notice: null,
          expiresAt: null,
          storage: { available: true as const },
          outbox: {
            state: 'idle',
            pending: 0,
            blocked: 0,
            heldForEnrollment: 0,
            heldBytes: 0,
            heldUnreadable: 0,
            heldUnreadableBytes: 0,
            releaseToken: null,
            clearToken: null,
            bytes: 0,
            maxItems: 10,
            maxBytes: 32 * 1024 * 1024,
          },
          received: ['local-only-id'],
        },
      };
    }),
    releaseHeldFeedback: vi.fn(async (_token, assertAuthorized) => {
      assertAuthorized?.();
      return {
        released: 1,
        remaining: 0,
        failed: 0,
        status: {
          started: true,
          state: 'connected' as const,
          connected: true,
          enrolled: true,
          canCapture: true,
          notice: null,
          expiresAt: '2027-01-05T00:00:00.000Z',
          storage: { available: true as const },
          outbox: {
            state: 'idle',
            pending: 1,
            blocked: 0,
            heldForEnrollment: 0,
            heldBytes: 0,
            heldUnreadable: 0,
            heldUnreadableBytes: 0,
            releaseToken: null,
            clearToken: null,
            bytes: 2048,
            maxItems: 10,
            maxBytes: 32 * 1024 * 1024,
          },
          received: [],
        },
      };
    }),
    clearHeldFeedback: vi.fn(async (_token, assertAuthorized) => {
      assertAuthorized?.();
      return {
        cleared: 1,
        remaining: 0,
        failed: 0,
        status: {
          started: true,
          state: 'disconnected' as const,
          connected: false,
          enrolled: false,
          canCapture: false,
          notice: null,
          expiresAt: null,
          storage: { available: true as const },
          outbox: {
            state: 'idle',
            pending: 0,
            blocked: 0,
            heldForEnrollment: 0,
            heldBytes: 0,
            heldUnreadable: 0,
            heldUnreadableBytes: 0,
            releaseToken: null,
            clearToken: null,
            bytes: 0,
            maxItems: 10,
            maxBytes: 32 * 1024 * 1024,
          },
          received: [],
        },
      };
    }),
    recordSettingsChanged: vi.fn(),
    broadcastSnapshotRefresh: vi.fn(),
    ...overrides,
  };
}

describe('annex-app-parity host handlers', () => {
  it('reads logging settings with revision and refuses when unreadable or revoked', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);

    const revokedReply = await host.readLoggingSettings(() => false);
    expect(revokedReply).toEqual({ status: 403, body: { error: 'authorization_revoked' } });

    const okReply = await host.readLoggingSettings(() => true);
    expect(okReply.status).toBe(200);
    const body = okReply.body as { settings: LoggingSettings; revision: string };
    expect(body.settings.enabled).toBe(true);
    expect(body.revision).toMatch(/^[a-f0-9]{64}$/);

    const unreadableHost = createAnnexAppParityHost(makeDeps({ peekSettings: () => 'unreadable' }));
    expect(await unreadableHost.readLoggingSettings(() => true)).toEqual({
      status: 409,
      body: { error: 'settings_unreadable' },
    });
  });

  it('saves logging settings with revision fence, preserves telemetry/legacy fields, and syncs local recording', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    const read = await host.readLoggingSettings(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    // Reject invalid payloads
    expect((await host.saveLoggingSettings({}, () => true)).status).toBe(400);
    expect((await host.saveLoggingSettings({ expectedRevision }, () => true)).status).toBe(400);
    expect((await host.saveLoggingSettings({ expectedRevision, retention: 'forever' }, () => true)).status).toBe(400);
    expect((await host.saveLoggingSettings({ expectedRevision, minLogLevel: 'trace' }, () => true)).status).toBe(400);
    expect((await host.saveLoggingSettings({ expectedRevision, namespaces: { '../bad': false } }, () => true)).status).toBe(400);
    expect((await host.saveLoggingSettings({ expectedRevision, telemetryRecording: false }, () => true)).status).toBe(400);

    // Reject stale revision
    expect(await host.saveLoggingSettings({ expectedRevision: 'a'.repeat(64), enabled: false }, () => true)).toEqual({
      status: 409,
      body: { error: 'settings_changed' },
    });

    // Valid partial write preserves telemetryRecording, telemetryLevel and existing namespaces
    const reply = await host.saveLoggingSettings(
      { expectedRevision, retention: 'high', minLogLevel: 'debug', namespaces: { 'core:annex': false } },
      () => true,
    );
    expect(reply.status).toBe(200);
    const updated = reply.body as { settings: LoggingSettings; revision: string };
    expect(updated.settings.retention).toBe('high');
    expect(updated.settings.minLogLevel).toBe('debug');
    expect(updated.settings.namespaces).toEqual({ 'core:ipc': true, 'core:annex': false });
    expect(updated.settings.telemetryRecording).toBe(true);
    expect(updated.settings.telemetryLevel).toBe('detailed');
    expect(updated.revision).not.toBe(expectedRevision);
    expect(deps.syncLocalRecording).toHaveBeenCalledOnce();
    expect(deps.recordSettingsChanged).toHaveBeenCalledWith('logging');
  });

  it('refuses unknown log namespaces not in known/diag list or saved keys, while allowing saved legacy keys', async () => {
    let saved: LoggingSettings = {
      enabled: true,
      namespaces: { 'legacy:saved-ns': true },
      retention: 'medium',
      minLogLevel: 'info',
    };
    const rawFile: Record<string, unknown> = { ...saved };
    const deps = makeDeps({
      peekSettings: () => ({ ...rawFile }),
      getLoggingSettings: vi.fn(() => ({ ...saved, namespaces: { ...saved.namespaces } })),
      updateLoggingSettings: vi.fn(async (fn, precondition) => {
        precondition?.check();
        saved = fn(saved);
        Object.assign(rawFile, saved);
        return saved;
      }),
    });
    const host = createAnnexAppParityHost(deps);
    const read = await host.readLoggingSettings(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    const unknownReply = await host.saveLoggingSettings(
      { expectedRevision, namespaces: { 'arbitrary:unbounded-key': false } },
      () => true,
    );
    expect(unknownReply).toEqual({ status: 400, body: { error: 'unknown_log_namespace' } });
    expect(deps.updateLoggingSettings).not.toHaveBeenCalled();

    // Already-saved namespace key is still toggleable
    const legacyReply = await host.saveLoggingSettings(
      { expectedRevision, namespaces: { 'legacy:saved-ns': false } },
      () => true,
    );
    expect(legacyReply.status).toBe(200);
    expect((legacyReply.body as { settings: LoggingSettings }).settings.namespaces['legacy:saved-ns']).toBe(false);
  });

  it('returns committed shape when syncLocalRecording throws after logging settings commit', async () => {
    const deps = makeDeps({
      syncLocalRecording: vi.fn(async () => { throw new Error('sync_failed'); }),
    });
    const host = createAnnexAppParityHost(deps);
    const read = await host.readLoggingSettings(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    const reply = await host.saveLoggingSettings({ expectedRevision, enabled: false }, () => true);
    expect(reply).toEqual({
      status: 409,
      body: { error: 'settings_committed_sync_failed', committed: true },
      committed: true,
    });
  });

  it('returns 409 committed without disclosing settings if authorization drops after commit', async () => {
    let authed = true;
    const deps = makeDeps({
      syncLocalRecording: vi.fn(async () => { authed = false; }),
    });
    const host = createAnnexAppParityHost(deps);
    const read = await host.readLoggingSettings(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    const reply = await host.saveLoggingSettings({ expectedRevision, enabled: false }, () => authed);
    expect(reply).toEqual({
      status: 409,
      body: { error: 'settings_committed_connection_changed', committed: true },
      committed: true,
    });
  });

  it('reads logging namespaces, theme, orchestrator and orchestration settings', async () => {
    const host = createAnnexAppParityHost(makeDeps());

    const ns = await host.readLoggingNamespaces(() => true);
    expect(ns).toEqual({ status: 200, body: { namespaces: ['core:ipc', 'core:annex', 'core:usage'] } });

    const theme = await host.readTheme(() => true);
    expect(theme.status).toBe(200);
    expect(theme.body).toMatchObject({
      settings: { themeId: 'catppuccin-mocha' },
      availableThemes: [
        { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', type: 'dark', source: 'builtin' },
        { id: 'dracula', name: 'Dracula', type: 'dark', source: 'builtin' },
        { id: 'plugin:solar', type: 'light', source: 'plugin' },
      ],
    });
    expect(JSON.stringify(theme.body)).not.toContain('sk-secret1234567890123456');

    const orch = await host.readOrchestratorSettings(() => true);
    expect(orch.status).toBe(200);
    expect((orch.body as { settings: { enabled: string[] } }).settings.enabled).toEqual(['claude-code']);

    const orchestration = await host.readOrchestrationSettings(() => true);
    expect(orchestration.status).toBe(200);
    expect((orchestration.body as { settings: { globalHelperCap: number } }).settings.globalHelperCap).toBe(6);
  });

  it('maps headless and session projectOverrides by registered projectId without leaking local paths', async () => {
    const host = createAnnexAppParityHost(makeDeps());

    const headless = await host.readHeadlessSettings(() => true);
    expect(headless.status).toBe(200);
    expect(headless.body).toMatchObject({
      defaultMode: 'headless',
      projectOverridesById: { 'proj-1': 'interactive' },
    });
    expect(JSON.stringify(headless.body)).not.toContain('/abs/');

    const session = await host.readSessionSettings(() => true);
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({
      promptForName: true,
      projectOverridesById: { 'proj-1': false },
    });
    expect(JSON.stringify(session.body)).not.toContain('/abs/');
  });

  it('reads experimental settings bounded to known flags and exposes unreadable status', async () => {
    const host = createAnnexAppParityHost(makeDeps({
      isExperimentalSettingsUnreadable: () => true,
      peekSettings: () => 'unreadable',
    }));
    const reply = await host.readExperimentalSettings(() => true);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      settings: { chat: true, goobers: true },
      unreadable: true,
      previewEligible: true,
    });
    expect((reply.body as { settings: Record<string, boolean> }).settings).not.toHaveProperty('unknownArbitraryFlag');
  });

  it('validates usage summary query params and masks synthetic quota views', async () => {
    const mask = vi.fn((_id, quota) => ({ ...quota, windows: { session: { used: 10, resetsAt: null } } }));
    const deps = makeDeps({ maskSyntheticQuotaView: mask });
    const host = createAnnexAppParityHost(deps);

    expect((await host.readUsageSummary(new URLSearchParams(), () => true)).status).toBe(400);
    expect((await host.readUsageSummary(new URLSearchParams('days=3'), () => true)).status).toBe(400);
    expect((await host.readUsageSummary(new URLSearchParams('days=1&extra=1'), () => true)).status).toBe(400);
    expect((await host.readUsageSummary(new URLSearchParams('days=1&refreshQuota=yes'), () => true)).status).toBe(400);

    const reply = await host.readUsageSummary(new URLSearchParams('days=7&refreshQuota=true'), () => true);
    expect(reply.status).toBe(200);
    expect(deps.readUsageSummary).toHaveBeenCalledWith(7, { refreshQuota: true });
    expect(mask).toHaveBeenCalledOnce();
    expect((reply.body as UsageSummary).providers[0].quota).toMatchObject({ windows: { session: { resetsAt: null } } });
  });

  it('computes usage summary projections from the masked quota view, not the host one', async () => {
    const projection = { lookback: '2h' as const, newestAt: 1, outcome: 'left' as const, leftPercent: 50 };
    const quota = { state: 'known', source: 'cli_query', asOf: null } as const;
    const masked = { ...quota, resetsAt: null };
    const readUsageSummary = vi.fn(async () => ({
      providers: [{ id: 'claude-code', name: 'Claude Code', quotaKind: 'reader', quota, projections: { weekly: [projection], fiveHour: [projection] } }],
    } as unknown as UsageSummary));
    const projections = vi.fn(() => ({ fiveHour: [projection] }));
    const host = createAnnexAppParityHost(makeDeps({ readUsageSummary, maskSyntheticQuotaView: () => masked, providerQuotaProjections: projections }));
    const read = async () => ((await host.readUsageSummary(new URLSearchParams('days=1'), () => true)).body as UsageSummary).providers[0];

    expect((await read()).projections).toEqual({ fiveHour: [projection] });
    expect(projections).toHaveBeenCalledWith('claude-code', masked);
    projections.mockReturnValue({} as never);
    expect(await read()).not.toHaveProperty('projections');
  });

  it('reads sound packs without local paths and redacts secret-like text', async () => {
    const host = createAnnexAppParityHost(makeDeps());
    const reply = await host.readSoundPacks(() => true);
    expect(reply.status).toBe(200);
    const json = JSON.stringify(reply.body);
    expect(json).toContain('retro');
    expect(json).toContain('plugin:chime');
    expect(json).not.toContain('sk-1234567890abcdef123456');
  });

  it('reads sanitized update status without downloadPath or raw host error strings', async () => {
    const host = createAnnexAppParityHost(makeDeps());
    const reply = await host.readUpdateStatus(() => true);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      state: 'error',
      currentVersion: '1.2.2',
      availableVersion: '1.2.3',
      releaseNotes: 'Fixes bug',
      releaseMessage: 'New release',
      downloadProgress: 50,
      errorCategory: 'download',
      error: APP_UPDATE_FAILURE_MESSAGES.download,
      artifactUrl: 'https://example.com/releases/1.2.3.dmg',
      applyAttempted: false,
      lastCheck: '2026-12-05T10:00:00.000Z',
      unsupportedReason: null,
    });
    expect(JSON.stringify(reply.body)).not.toContain('/Users/secret');
    expect(reply.body).not.toHaveProperty('downloadPath');
  });

  it('rejects non-http artifactUrl in update status', async () => {
    const host = createAnnexAppParityHost(makeDeps({
      getUpdateStatus: () => ({
        state: 'ready',
        availableVersion: '1.2.3',
        releaseNotes: null,
        releaseMessage: null,
        downloadProgress: 100,
        error: null,
        downloadPath: '/tmp/foo',
        artifactUrl: 'file:///etc/passwd',
        applyAttempted: false,
      }),
    }));
    const reply = await host.readUpdateStatus(() => true);
    expect(reply.status).toBe(200);
    expect((reply.body as { artifactUrl: string | null }).artifactUrl).toBeNull();
  });

  it('keeps revision deterministic for identical stored state', async () => {
    const raw = { themeId: 'catppuccin-mocha' };
    const host = createAnnexAppParityHost(makeDeps({ peekSettings: () => raw }));
    const reply = await host.readTheme(() => true);
    expect((reply.body as { revision: string }).revision).toBe(rev(raw));
  });

  it('saves installed theme with revision fence and broadcasts changes, refusing unknown themes and stale revisions', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    const read = await host.readTheme(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    expect(await host.saveTheme({ expectedRevision, themeId: 'does-not-exist' }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_theme', message: 'Theme is not installed on this computer.' },
    });
    expect(await host.saveTheme({ expectedRevision: 'f'.repeat(64), themeId: 'dracula' }, () => true)).toEqual({
      status: 409,
      body: { error: 'settings_changed' },
    });

    const saved = await host.saveTheme({ expectedRevision, themeId: 'dracula' }, () => true);
    expect(saved.status).toBe(200);
    expect((saved.body as { settings: { themeId: string } }).settings.themeId).toBe('dracula');
    expect(deps.recordThemeChanged).toHaveBeenCalledWith('dracula');
    expect(deps.broadcastThemeChangedToWindows).toHaveBeenCalledOnce();
    expect(deps.broadcastThemeChangedToAnnex).toHaveBeenCalledOnce();
  });

  it('saves orchestrator settings with revision fence and maps LastAvailableCliError to 409', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    const read = await host.readOrchestratorSettings(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    const ok = await host.saveOrchestratorSettings(
      { expectedRevision, enabled: ['claude-code', 'codex-cli'] },
      () => true,
    );
    expect(ok.status).toBe(200);
    expect((ok.body as { settings: { enabled: string[]; autoDetected?: boolean } }).settings).toMatchObject({
      enabled: ['claude-code', 'codex-cli'],
      autoDetected: true,
    });
    expect(deps.recordSettingsChanged).toHaveBeenCalledWith('orchestrators');
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledOnce();

    const refusingHost = createAnnexAppParityHost(makeDeps({
      updateOrchestratorSettingsChecked: vi.fn(async () => { throw new LastAvailableCliError(); }),
    }));
    const read2 = await refusingHost.readOrchestratorSettings(() => true);
    const refused = await refusingHost.saveOrchestratorSettings(
      { expectedRevision: (read2.body as { revision: string }).revision, enabled: [] },
      () => true,
    );
    expect(refused).toEqual({
      status: 409,
      body: { error: 'last_available_cli', message: 'At least one installed CLI must stay turned on.' },
    });
  });

  it('toggles orchestrator hook server with revision fence and handles post-commit side-effect errors', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    const read = await host.readOrchestratorSettings(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    const ok = await host.setOrchestratorHookServer(
      { expectedRevision, orchestratorId: 'claude-code', enabled: false },
      () => true,
    );
    expect(ok.status).toBe(200);
    expect(deps.onOrchestratorHookServerChanged).toHaveBeenCalledWith('claude-code', false);

    const failingSideEffectHost = createAnnexAppParityHost(makeDeps({
      onOrchestratorHookServerChanged: vi.fn(async () => { throw new Error('hook_strip_failed'); }),
    }));
    const read2 = await failingSideEffectHost.readOrchestratorSettings(() => true);
    const reply = await failingSideEffectHost.setOrchestratorHookServer(
      { expectedRevision: (read2.body as { revision: string }).revision, orchestratorId: 'claude-code', enabled: false },
      () => true,
    );
    expect(reply).toEqual({
      status: 409,
      body: { error: 'settings_committed_side_effect_failed', committed: true },
      committed: true,
    });
  });

  it('saves headless and session settings by projectId without clobbering unmapped legacy paths', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);

    const hRead = await host.readHeadlessSettings(() => true);
    const hRev = (hRead.body as { revision: string }).revision;
    expect(await host.saveHeadlessSettings(
      { expectedRevision: hRev, projectOverridesById: { 'unknown-proj': 'interactive' } },
      () => true,
    )).toEqual({ status: 404, body: { error: 'project_not_found' } });

    const hSaved = await host.saveHeadlessSettings(
      { expectedRevision: hRev, defaultMode: 'interactive', projectOverridesById: { 'proj-1': null } },
      () => true,
    );
    expect(hSaved.status).toBe(200);
    expect(hSaved.body).toMatchObject({ defaultMode: 'interactive', projectOverridesById: {} });
    // Legacy unregistered override remains untouched on disk
    expect(deps.getHeadlessSettings().projectOverrides).toEqual({ '/abs/unregistered': 'headless' });
    expect(deps.getHeadlessSettings().enabled).toBe(true);

    const sRead = await host.readSessionSettings(() => true);
    const sRev = (sRead.body as { revision: string }).revision;
    const sSaved = await host.saveSessionSettings(
      { expectedRevision: sRev, promptForName: false, projectOverridesById: { 'proj-1': true } },
      () => true,
    );
    expect(sSaved.status).toBe(200);
    expect(sSaved.body).toMatchObject({ promptForName: false, projectOverridesById: { 'proj-1': true } });
    expect(deps.getSessionSettings().projectOverrides).toEqual({ '/abs/proj-1': true, '/abs/unregistered': true });
  });

  it('reads and writes default access and orchestration caps with revision fencing', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);

    const accessRead = await host.readDefaultAccess(() => true);
    expect(accessRead.status).toBe(200);
    const accessRev = (accessRead.body as { revision: string }).revision;
    expect((await host.setDefaultAccess({ expectedRevision: accessRev, level: 'bogus' }, () => true)).status).toBe(400);

    const accessSaved = await host.setDefaultAccess({ expectedRevision: accessRev, level: 'auto' }, () => true);
    expect(accessSaved.status).toBe(200);
    expect((accessSaved.body as { level: string }).level).toBe('auto');
    expect(deps.recordSettingsChanged).toHaveBeenCalledWith('free_agent');

    const orchRead = await host.readOrchestrationSettings(() => true);
    const orchRev = (orchRead.body as { revision: string }).revision;
    expect((await host.saveOrchestrationSettings({ expectedRevision: orchRev, globalHelperCap: 0 }, () => true)).status).toBe(400);

    const orchSaved = await host.saveOrchestrationSettings(
      { expectedRevision: orchRev, globalHelperCap: 8, controllerHelperCap: 3 },
      () => true,
    );
    expect(orchSaved.status).toBe(200);
    expect((orchSaved.body as { settings: { globalHelperCap: number; controllerHelperCap?: number; autoHelpers?: boolean } }).settings).toMatchObject({
      globalHelperCap: 8,
      controllerHelperCap: 3,
      autoHelpers: true,
    });
    expect(deps.broadcastOrchestrationSettingsChanged).toHaveBeenCalledOnce();
  });

  it('deletes user sound packs safely while refusing traversal, plugin packs, missing packs and busy imports', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);

    expect(await host.deleteSoundPack('..%2Fetc', undefined, () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.deleteSoundPack('plugin%3Achime', undefined, () => true)).toEqual({
      status: 400,
      body: { error: 'plugin_pack_not_deletable', message: 'Plugin sound packs cannot be deleted here.' },
    });
    expect(await host.deleteSoundPack('missing', undefined, () => true)).toEqual({ status: 404, body: { error: 'sound_pack_not_found' } });

    const deleted = await host.deleteSoundPack('retro', undefined, () => true);
    expect(deleted).toEqual({ status: 200, body: { deleted: true, packId: 'retro' }, committed: true });

    const busyHost = createAnnexAppParityHost(makeDeps({
      deleteSoundPack: vi.fn(async () => { throw new SoundPackNotPublishedError('sound_pack_import_busy'); }),
    }));
    expect(await busyHost.deleteSoundPack('retro', undefined, () => true)).toEqual({
      status: 409,
      body: { error: 'sound_pack_busy', message: 'Wait for the active sound pack import to finish before deleting.' },
    });
  });

  it('refuses hookServerEnabled in PATCH /app/orchestrators and preserves saved hookServerEnabled keys (#4879 fix 1)', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    const read = await host.readOrchestratorSettings(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    // hookServerEnabled is not accepted on PATCH /app/orchestrators
    const rejected = await host.saveOrchestratorSettings(
      { expectedRevision, hookServerEnabled: { 'codex-cli': true } },
      () => true,
    );
    expect(rejected).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(deps.updateOrchestratorSettingsChecked).not.toHaveBeenCalled();

    // Updating enabled keeps existing hookServerEnabled keys intact
    const saved = await host.saveOrchestratorSettings(
      { expectedRevision, enabled: ['claude-code', 'codex-cli'] },
      () => true,
    );
    expect(saved.status).toBe(200);
    expect((saved.body as { settings: { hookServerEnabled?: Record<string, boolean> } }).settings.hookServerEnabled)
      .toEqual({ 'claude-code': true });
  });

  it('refuses unregistered orchestrator ids on write and returns registeredProviders on read (#4879 fix 2)', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    const read = await host.readOrchestratorSettings(() => true);
    expect(read.status).toBe(200);
    expect((read.body as { registeredProviders?: unknown }).registeredProviders).toEqual([
      { id: 'claude-code', displayName: 'Claude Code' },
      { id: 'codex-cli', displayName: 'Codex CLI' },
    ]);

    const expectedRevision = (read.body as { revision: string }).revision;
    const enableUnregistered = await host.saveOrchestratorSettings(
      { expectedRevision, enabled: ['claude-code', 'antigravity-cli'] },
      () => true,
    );
    expect(enableUnregistered).toEqual({ status: 400, body: { error: 'unknown_orchestrator' } });
    expect(deps.updateOrchestratorSettingsChecked).not.toHaveBeenCalled();

    const hookUnregistered = await host.setOrchestratorHookServer(
      { expectedRevision, orchestratorId: 'antigravity-cli', enabled: true },
      () => true,
    );
    expect(hookUnregistered).toEqual({ status: 400, body: { error: 'unknown_orchestrator' } });
    expect(deps.setOrchestratorHookServerEnabled).not.toHaveBeenCalled();
  });

  it('re-checks authorization inside the sound pack delete critical section before deleting (#4879 fix 3)', async () => {
    let authed = true;
    let deletedOnDisk = false;
    const deps = makeDeps({
      deleteSoundPack: vi.fn(async (_packId: string, assertAuthorized?: () => void) => {
        authed = false;
        assertAuthorized?.();
        deletedOnDisk = true;
        return true;
      }) as AnnexAppParityDeps['deleteSoundPack'],
    });
    const host = createAnnexAppParityHost(deps);
    const reply = await host.deleteSoundPack('retro', undefined, () => authed);
    expect(reply).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deletedOnDisk).toBe(false);
  });

  it('returns committed shape when post-commit theme broadcast throws (#4879 fix 5)', async () => {
    const deps = makeDeps({
      broadcastThemeChangedToAnnex: vi.fn(() => { throw new Error('broadcast_failed'); }),
    });
    const host = createAnnexAppParityHost(deps);
    const read = await host.readTheme(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    const reply = await host.saveTheme({ expectedRevision, themeId: 'dracula' }, () => true);
    expect(reply).toEqual({
      status: 409,
      body: { error: 'settings_committed_side_effect_failed', committed: true },
      committed: true,
    });
  });

  it('clears normalized path variants such as trailing slashes in headless and session overrides (#4879 fix 6)', async () => {
    let headlessState = {
      enabled: true,
      defaultMode: 'headless' as const,
      projectOverrides: { '/abs/proj-1/': 'interactive' as const, '/abs/unregistered': 'headless' as const },
    };
    let sessionState = {
      promptForName: true,
      projectOverrides: { '/abs/proj-1/': false, '/abs/unregistered': true },
    };
    const deps = makeDeps({
      peekSettings: (file) => (
        file === 'headless-settings.json' ? { ...headlessState } : { ...sessionState }
      ),
      getHeadlessSettings: () => ({ ...headlessState, projectOverrides: { ...headlessState.projectOverrides } }),
      updateHeadlessSettings: vi.fn(async (fn, precondition) => {
        precondition?.check();
        headlessState = fn(headlessState) as typeof headlessState;
        return headlessState;
      }),
      getSessionSettings: () => ({ ...sessionState, projectOverrides: { ...sessionState.projectOverrides } }),
      updateSessionSettings: vi.fn(async (fn, precondition) => {
        precondition?.check();
        sessionState = fn(sessionState) as typeof sessionState;
        return sessionState;
      }),
    });
    const host = createAnnexAppParityHost(deps);

    const hRead = await host.readHeadlessSettings(() => true);
    expect((hRead.body as { projectOverridesById: Record<string, string> }).projectOverridesById).toEqual({ 'proj-1': 'interactive' });
    const hCleared = await host.saveHeadlessSettings(
      { expectedRevision: (hRead.body as { revision: string }).revision, projectOverridesById: { 'proj-1': null } },
      () => true,
    );
    expect(hCleared.status).toBe(200);
    expect(headlessState.projectOverrides).toEqual({ '/abs/unregistered': 'headless' });

    const sRead = await host.readSessionSettings(() => true);
    expect((sRead.body as { projectOverridesById: Record<string, boolean> }).projectOverridesById).toEqual({ 'proj-1': false });
    const sCleared = await host.saveSessionSettings(
      { expectedRevision: (sRead.body as { revision: string }).revision, projectOverridesById: { 'proj-1': null } },
      () => true,
    );
    expect(sCleared.status).toBe(200);
    expect(sessionState.projectOverrides).toEqual({ '/abs/unregistered': true });
  });

  it('returns 409 committed (never 403) when authorization drops during post-commit readback in headless/session saves', async () => {
    let authed = true;
    let listCalls = 0;
    const deps = makeDeps({
      listProjects: vi.fn(async () => {
        listCalls++;
        if (listCalls === 2) authed = false;
        return [{ id: 'proj-1', name: 'Project One', path: '/abs/proj-1' }];
      }),
    });
    const host = createAnnexAppParityHost(deps);
    const read = await host.readHeadlessSettings(() => true);
    const res = await host.saveHeadlessSettings(
      { expectedRevision: (read.body as { revision: string }).revision, defaultMode: 'interactive' },
      () => authed,
    );
    expect(res).toEqual({
      status: 409,
      body: { error: 'settings_committed_connection_changed', committed: true },
      committed: true,
    });
    expect(deps.recordSettingsChanged).toHaveBeenCalledWith('headless');

    authed = true;
    let sessionListCalls = 0;
    const sessionDeps = makeDeps({
      listProjects: vi.fn(async () => {
        sessionListCalls++;
        if (sessionListCalls === 2) authed = false;
        return [{ id: 'proj-1', name: 'Project One', path: '/abs/proj-1' }];
      }),
    });
    const sessionHost = createAnnexAppParityHost(sessionDeps);
    const sRead = await sessionHost.readSessionSettings(() => true);
    const sRes = await sessionHost.saveSessionSettings(
      { expectedRevision: (sRead.body as { revision: string }).revision, promptForName: false },
      () => authed,
    );
    expect(sRes).toEqual({
      status: 409,
      body: { error: 'settings_committed_connection_changed', committed: true },
      committed: true,
    });
    expect(sessionDeps.recordSettingsChanged).toHaveBeenCalledWith('session');
  });

  it('caps large logging namespaces, sound packs, and themes responses with truncated: true', async () => {
    const manyNamespaces = Array.from({ length: 600 }, (_, i) => `ns:${i}`);
    const manyPacks: SoundPackInfo[] = Array.from({ length: 140 }, (_, i) => ({
      id: `pack-${i}`,
      name: `Pack ${i}`,
      sounds: {},
      source: 'user' as const,
    }));
    const manyPluginThemes = Array.from({ length: 260 }, (_, i) => ({
      id: `plugin:theme-${i}`,
      name: `Theme ${i}`,
      type: 'dark' as const,
    }));
    const deps = makeDeps({
      getLogNamespaces: () => manyNamespaces,
      getAllSoundPacks: async () => manyPacks,
      getPluginThemes: () => manyPluginThemes,
    });
    const host = createAnnexAppParityHost(deps);

    const nsRes = await host.readLoggingNamespaces(() => true);
    expect(nsRes.status).toBe(200);
    expect((nsRes.body as { namespaces: string[]; truncated?: boolean }).truncated).toBe(true);
    expect((nsRes.body as { namespaces: string[] }).namespaces.length).toBeLessThanOrEqual(512);

    const spRes = await host.readSoundPacks(() => true);
    expect(spRes.status).toBe(200);
    expect((spRes.body as { packs: SoundPackInfo[]; truncated?: boolean }).truncated).toBe(true);
    expect((spRes.body as { packs: SoundPackInfo[] }).packs.length).toBeLessThanOrEqual(128);

    const thRes = await host.readTheme(() => true);
    expect(thRes.status).toBe(200);
    expect((thRes.body as { availableThemes: unknown[]; truncated?: boolean }).truncated).toBe(true);
    expect((thRes.body as { availableThemes: unknown[] }).availableThemes.length).toBeLessThanOrEqual(256);
  });

  it('omits undefined trailing options arg when calling readUsageSummary without refreshQuota', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    const res = await host.readUsageSummary(new URLSearchParams('days=1'), () => true);
    expect(res.status).toBe(200);
    expect(deps.readUsageSummary).toHaveBeenCalledWith(1);
    expect(vi.mocked(deps.readUsageSummary).mock.calls[0]).toHaveLength(1);
  });

  it('reads feedback status, handles stopped mode, sanitizes paths/secrets, and enforces auth', async () => {
    const deps = makeDeps({
      getFeedbackStatus: vi.fn(async () => ({
        started: true,
        state: 'storage-unavailable' as const,
        connected: false,
        enrolled: false,
        canCapture: false,
        notice: null,
        expiresAt: null,
        storage: { available: false as const, reason: 'Cannot open /Users/alice/keychain token=sk-secret1234567890123456' },
        outbox: {
          state: 'idle',
          pending: 0,
          blocked: 0,
          heldForEnrollment: 0,
          heldBytes: 0,
          heldUnreadable: 0,
          heldUnreadableBytes: 0,
          releaseToken: null,
          clearToken: null,
          bytes: 0,
          maxItems: 10,
          maxBytes: 32 * 1024 * 1024,
        },
        received: Array.from({ length: 30 }, (_, i) => `rep-${i}`),
      })),
    });
    const host = createAnnexAppParityHost(deps);
    const res = await host.readFeedbackStatus(() => true);
    expect(res.status).toBe(200);
    const body = res.body as FeedbackStatus;
    expect(body.storage.available).toBe(false);
    if (body.storage.available === false) {
      expect(body.storage.reason).not.toContain('/Users/alice');
      expect(body.storage.reason).not.toContain('sk-secret1234567890123456');
    }
    // Remote status must never forward received report ids.
    expect(body.received).toEqual([]);

    // Stopped service returns stoppedFeedbackStatus without calling getFeedbackStatus
    const stoppedDeps = makeDeps({ isFeedbackEnabled: () => false });
    const stoppedHost = createAnnexAppParityHost(stoppedDeps);
    const stoppedRes = await stoppedHost.readFeedbackStatus(() => true);
    expect(stoppedRes.status).toBe(200);
    expect((stoppedRes.body as FeedbackStatus).started).toBe(false);
    expect(stoppedDeps.getFeedbackStatus).not.toHaveBeenCalled();

    // Revoked before read
    expect((await host.readFeedbackStatus(() => false)).status).toBe(403);
  });

  it('handles feedback release-held and clear-held with strict validation, committed flags, mid-await revocation, and 403/409 error semantics', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);

    // Strict body keys and size validation
    expect((await host.releaseHeldFeedback({ releaseToken: '' }, () => true)).status).toBe(400);
    expect((await host.releaseHeldFeedback({ releaseToken: 'x'.repeat(129) }, () => true)).status).toBe(400);
    expect((await host.releaseHeldFeedback({ releaseToken: 'tok\nnewline' }, () => true)).status).toBe(400);
    expect((await host.clearHeldFeedback({ clearToken: 'tok', extra: 1 }, () => true)).status).toBe(400);

    // Stopped service refuses mutations with 409 feedback_stopped
    const stoppedHost = createAnnexAppParityHost(makeDeps({ isFeedbackEnabled: () => false }));
    expect((await stoppedHost.releaseHeldFeedback({ releaseToken: 'r'.repeat(64) }, () => true))).toMatchObject({ status: 409, body: { error: 'feedback_stopped' } });
    expect((await stoppedHost.clearHeldFeedback({ clearToken: 'c'.repeat(64) }, () => true))).toMatchObject({ status: 409, body: { error: 'feedback_stopped' } });

    // Happy path sets committed: true when items changed and strips received ids
    const releaseOk = await host.releaseHeldFeedback({ releaseToken: 'r'.repeat(64) }, () => true);
    expect(releaseOk.status).toBe(200);
    expect(releaseOk.committed).toBe(true);
    expect((releaseOk.body as { status: FeedbackStatus }).status.received).toEqual([]);
    const clearOk = await host.clearHeldFeedback({ clearToken: 'c'.repeat(64) }, () => true);
    expect(clearOk.status).toBe(200);
    expect(clearOk.committed).toBe(true);
    expect((clearOk.body as { status: FeedbackStatus }).status.received).toEqual([]);

    // No-op (stale-release / zero changed) does not set committed: true
    const staleHost = createAnnexAppParityHost(makeDeps({
      releaseHeldFeedback: vi.fn(async () => ({
        released: 0, remaining: 1, failed: 0, code: 'stale-release' as const, status: await deps.getFeedbackStatus(),
      })),
      clearHeldFeedback: vi.fn(async () => ({
        cleared: 0, remaining: 1, failed: 0, code: 'stale-release' as const, status: await deps.getFeedbackStatus(),
      })),
    }));
    expect((await staleHost.releaseHeldFeedback({ releaseToken: 'r'.repeat(64) }, () => true)).committed).toBeUndefined();
    expect((await staleHost.clearHeldFeedback({ clearToken: 'c'.repeat(64) }, () => true)).committed).toBeUndefined();

    // Revocation before write -> 403
    expect((await host.releaseHeldFeedback({ releaseToken: 'r'.repeat(64) }, () => false)).status).toBe(403);
    expect((await host.clearHeldFeedback({ clearToken: 'c'.repeat(64) }, () => false)).status).toBe(403);

    // Mid-await revocation right before commit (via assertAuthorized) -> 403, nothing committed
    let authed = true;
    const midRevokeDeps = makeDeps({
      releaseHeldFeedback: vi.fn(async (_tok, assertAuthorized) => {
        authed = false;
        assertAuthorized?.();
        throw new Error('should not reach commit');
      }),
      clearHeldFeedback: vi.fn(async (_tok, assertAuthorized) => {
        authed = false;
        assertAuthorized?.();
        throw new Error('should not reach commit');
      }),
    });
    const midHost = createAnnexAppParityHost(midRevokeDeps);
    authed = true;
    expect((await midHost.releaseHeldFeedback({ releaseToken: 'r'.repeat(64) }, () => authed))).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    authed = true;
    expect((await midHost.clearHeldFeedback({ clearToken: 'c'.repeat(64) }, () => authed))).toEqual({ status: 403, body: { error: 'authorization_revoked' } });

    // Pre-commit throw when auth drops returns 403 (not 409 committed) unless error proves commit
    const preCommitThrowHost = createAnnexAppParityHost(makeDeps({
      releaseHeldFeedback: vi.fn(async () => {
        authed = false;
        throw new Error('start failed before commit');
      }),
      clearHeldFeedback: vi.fn(async () => {
        authed = false;
        throw Object.assign(new Error('partial commit'), { committed: true });
      }),
    }));
    authed = true;
    expect(await preCommitThrowHost.releaseHeldFeedback({ releaseToken: 'r'.repeat(64) }, () => authed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    authed = true;
    expect(await preCommitThrowHost.clearHeldFeedback({ clearToken: 'c'.repeat(64) }, () => authed)).toEqual({
      status: 409,
      body: { error: 'feedback_committed_connection_changed', committed: true },
      committed: true,
    });

    // Post-commit revocation -> 409 committed (never 403)
    const postRevokeDeps = makeDeps({
      releaseHeldFeedback: vi.fn(async (_tok, assertAuthorized) => {
        assertAuthorized?.();
        authed = false;
        return { released: 1, remaining: 0, failed: 0, status: await deps.getFeedbackStatus() };
      }),
      clearHeldFeedback: vi.fn(async (_tok, assertAuthorized) => {
        assertAuthorized?.();
        authed = false;
        return { cleared: 1, remaining: 0, failed: 0, status: await deps.getFeedbackStatus() };
      }),
    });
    const postHost = createAnnexAppParityHost(postRevokeDeps);
    authed = true;
    expect(await postHost.releaseHeldFeedback({ releaseToken: 'r'.repeat(64) }, () => authed)).toEqual({
      status: 409,
      body: { error: 'feedback_committed_connection_changed', committed: true },
      committed: true,
    });
    authed = true;
    expect(await postHost.clearHeldFeedback({ clearToken: 'c'.repeat(64) }, () => authed)).toEqual({
      status: 409,
      body: { error: 'feedback_committed_connection_changed', committed: true },
      committed: true,
    });
  });

  it('handles feedback connect and disconnect with strict validation, secret/report-id redaction, commit-time auth checks, and 403/409 semantics', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    const placeholderInvite = 'A'.repeat(43);

    // Strict body keys and validation
    expect((await host.connectFeedback({ invitation: '' }, () => true)).status).toBe(400);
    expect((await host.connectFeedback({ invitation: '   ' }, () => true)).status).toBe(400);
    expect((await host.connectFeedback({ invitation: 'x'.repeat(257) }, () => true)).status).toBe(400);
    expect((await host.connectFeedback({ invitation: 'inv\nnewline' }, () => true)).status).toBe(400);
    expect((await host.connectFeedback({ invitation: placeholderInvite, extra: 1 }, () => true)).status).toBe(400);
    expect((await host.disconnectFeedback({ extra: 1 }, () => true)).status).toBe(400);
    expect((await host.disconnectFeedback('invalid', () => true)).status).toBe(400);

    // Stopped service refuses mutations with 409 feedback_stopped
    const stoppedHost = createAnnexAppParityHost(makeDeps({ isFeedbackEnabled: () => false }));
    expect(await stoppedHost.connectFeedback({ invitation: placeholderInvite }, () => true)).toMatchObject({ status: 409, body: { error: 'feedback_stopped' } });
    expect(await stoppedHost.disconnectFeedback({}, () => true)).toMatchObject({ status: 409, body: { error: 'feedback_stopped' } });

    // Happy path connect sets committed: true, returns presence/status only, never echoes invitation or report ids
    const connectOk = await host.connectFeedback({ invitation: placeholderInvite }, () => true);
    expect(connectOk.status).toBe(200);
    expect(connectOk.committed).toBe(true);
    expect(JSON.stringify(connectOk.body)).not.toContain(placeholderInvite);
    expect((connectOk.body as { connected: boolean; status: FeedbackStatus }).connected).toBe(true);
    expect((connectOk.body as { status: FeedbackStatus }).status.received).toEqual([]);

    // Happy path disconnect sets committed: true and strips received ids
    const disconnectOk = await host.disconnectFeedback({}, () => true);
    expect(disconnectOk.status).toBe(200);
    expect(disconnectOk.committed).toBe(true);
    expect(disconnectOk.body).toMatchObject({ forgotten: true, revoked: true, status: { connected: false, received: [] } });

    // Error path scrubs any accidentally echoed invitation and host path
    const throwingHost = createAnnexAppParityHost(makeDeps({
      connectFeedback: vi.fn(async () => {
        throw new Error(`Rejected ${placeholderInvite} at /Users/placeholder/keychain`);
      }),
    }));
    const errRes = await throwingHost.connectFeedback({ invitation: placeholderInvite }, () => true);
    expect(errRes.status).toBe(409);
    expect(JSON.stringify(errRes.body)).not.toContain(placeholderInvite);
    expect(JSON.stringify(errRes.body)).not.toContain('/Users/placeholder');

    // No-op disconnect (forgotten: false) does not mark committed
    const noopHost = createAnnexAppParityHost(makeDeps({
      connectFeedback: vi.fn(async () => ({ connected: false, status: deps.getStoppedFeedbackStatus() })),
      disconnectFeedback: vi.fn(async () => ({ forgotten: false, revoked: false, status: deps.getStoppedFeedbackStatus() })),
    }));
    expect((await noopHost.connectFeedback({ invitation: 'not-valid' }, () => true)).committed).toBeUndefined();
    expect((await noopHost.disconnectFeedback({}, () => true)).committed).toBeUndefined();

    // Revocation before write -> 403
    expect((await host.connectFeedback({ invitation: placeholderInvite }, () => false)).status).toBe(403);
    expect((await host.disconnectFeedback({}, () => false)).status).toBe(403);

    // Mid-await revocation right before commit (via assertAuthorized) -> 403, nothing committed
    let authed = true;
    const midHost = createAnnexAppParityHost(makeDeps({
      connectFeedback: vi.fn(async (_inv, assertAuthorized) => {
        authed = false;
        assertAuthorized?.();
        throw new Error('should not reach commit');
      }),
      disconnectFeedback: vi.fn(async (assertAuthorized) => {
        authed = false;
        assertAuthorized?.();
        throw new Error('should not reach commit');
      }),
    }));
    authed = true;
    expect(await midHost.connectFeedback({ invitation: placeholderInvite }, () => authed)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    authed = true;
    expect(await midHost.disconnectFeedback({}, () => authed)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });

    // Pre-commit throw when auth drops returns 403 unless error proves commit
    const preCommitThrowHost = createAnnexAppParityHost(makeDeps({
      connectFeedback: vi.fn(async () => {
        authed = false;
        throw new Error('start failed before commit');
      }),
      disconnectFeedback: vi.fn(async () => {
        authed = false;
        throw Object.assign(new Error('partial commit'), { committed: true });
      }),
    }));
    authed = true;
    expect(await preCommitThrowHost.connectFeedback({ invitation: placeholderInvite }, () => authed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    authed = true;
    expect(await preCommitThrowHost.disconnectFeedback({}, () => authed)).toEqual({
      status: 409,
      body: { error: 'feedback_committed_connection_changed', committed: true },
      committed: true,
    });

    // Post-commit revocation -> 409 committed (never 403)
    const postHost = createAnnexAppParityHost(makeDeps({
      connectFeedback: vi.fn(async (_inv, assertAuthorized) => {
        assertAuthorized?.();
        authed = false;
        return { connected: true, status: await deps.getFeedbackStatus() };
      }),
      disconnectFeedback: vi.fn(async (assertAuthorized) => {
        assertAuthorized?.();
        authed = false;
        return { forgotten: true, revoked: true, status: deps.getStoppedFeedbackStatus() };
      }),
    }));
    authed = true;
    expect(await postHost.connectFeedback({ invitation: placeholderInvite }, () => authed)).toEqual({
      status: 409,
      body: { error: 'feedback_committed_connection_changed', committed: true },
      committed: true,
    });
    authed = true;
    expect(await postHost.disconnectFeedback({}, () => authed)).toEqual({
      status: 409,
      body: { error: 'feedback_committed_connection_changed', committed: true },
      committed: true,
    });

    // Denied valid-shape invite that persists access-required marks committed and returns 409 (not 403) on auth drop
    const deniedStatus: FeedbackStatus = {
      ...deps.getStoppedFeedbackStatus(),
      started: true,
      state: 'access-required',
      notice: 'access-required',
    };
    const deniedHost = createAnnexAppParityHost(makeDeps({
      connectFeedback: vi.fn(async (_inv, assertAuthorized) => {
        assertAuthorized?.();
        return { connected: false, status: deniedStatus };
      }),
    }));
    const deniedOk = await deniedHost.connectFeedback({ invitation: placeholderInvite }, () => true);
    expect(deniedOk.status).toBe(200);
    expect(deniedOk.committed).toBe(true);
    expect((deniedOk.body as { connected: boolean; status: FeedbackStatus }).connected).toBe(false);

    const deniedRevokedHost = createAnnexAppParityHost(makeDeps({
      connectFeedback: vi.fn(async (_inv, assertAuthorized) => {
        assertAuthorized?.();
        authed = false;
        return { connected: false, status: deniedStatus };
      }),
    }));
    authed = true;
    expect(await deniedRevokedHost.connectFeedback({ invitation: placeholderInvite }, () => authed)).toEqual({
      status: 409,
      body: { error: 'feedback_committed_connection_changed', committed: true },
      committed: true,
    });
  });
});
