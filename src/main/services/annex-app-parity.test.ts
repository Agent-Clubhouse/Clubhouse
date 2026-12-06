import { createHash } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { APP_UPDATE_FAILURE_MESSAGES } from '../../shared/app-update';
import { canonical } from '../../shared/canonical';
import type { LoggingSettings, Project, SoundPackInfo, UpdateSettings, UpdateStatus } from '../../shared/types';
import type { UsageSummary } from '../../shared/usage-summary';
import { createAnnexAppParityHost, type AnnexAppParityDeps } from './annex-app-parity';
import type { PeekedSettings, SettingsCommitPrecondition } from './settings-store';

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
    getThemeSettings: vi.fn(() => ({ themeId: 'catppuccin-mocha' })),
    getBuiltinThemes: vi.fn(() => [{ id: 'catppuccin-mocha', name: 'Catppuccin Mocha', type: 'dark' as const }]),
    getPluginThemes: vi.fn(() => [{ id: 'plugin:solar', name: 'Solar token=sk-secret1234567890123456', type: 'light' as const }]),
    getOrchestratorSettings: vi.fn(() => ({ enabled: ['claude-code'], hookServerEnabled: { 'claude-code': true }, autoDetected: true })),
    getHeadlessSettings: vi.fn(() => ({
      enabled: true,
      defaultMode: 'headless' as const,
      projectOverrides: { '/abs/proj-1': 'interactive' as const, '/abs/unregistered': 'headless' as const },
    })),
    getOrchestrationSettings: vi.fn(() => ({ globalHelperCap: 6, controllerHelperCap: 2, autoHelpers: true, copilotAuto: true })),
    getSessionSettings: vi.fn(() => ({ promptForName: true, projectOverrides: { '/abs/proj-1': false, '/abs/unregistered': true } })),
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
});
