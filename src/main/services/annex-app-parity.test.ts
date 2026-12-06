import { createHash } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AccessLevel } from '../../shared/agent-access';
import { APP_UPDATE_FAILURE_MESSAGES } from '../../shared/app-update';
import { canonical } from '../../shared/canonical';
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
    expect(deleted).toEqual({ status: 200, body: { deleted: true, packId: 'retro' } });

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
});
