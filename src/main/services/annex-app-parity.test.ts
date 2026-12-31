import { holdSettingsPublication } from '../../../test/hold-settings-publication';
import * as updates from './update-settings';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { createHash } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AccessLevel } from '../../shared/agent-access';
import { APP_UPDATE_FAILURE_MESSAGES } from '../../shared/app-update';
import { canonical } from '../../shared/canonical';
import type { FeedbackStatus } from '../../shared/feedback-types';
import { MAX_HELPER_LIMIT } from '../../shared/orchestration-policy';
import {
  MAX_AVAILABLE_THEMES_RESPONSE_BYTES,
  MAX_FEEDBACK_HELD_TOKEN_LENGTH,
  MAX_LOG_NAMESPACES_PATCH,
  MAX_LOG_NAMESPACES_RESPONSE_BYTES,
  MAX_ORCHESTRATOR_ENTRIES,
  MAX_PROJECT_OVERRIDES_PATCH,
} from '../../shared/remote-app-parity';
import type { LoggingSettings, Project, UpdateSettings, UpdateStatus } from '../../shared/types';
import type { UsageSummary } from '../../shared/usage-summary';
import { createAnnexAppParityHost, type AnnexAppParityDeps } from './annex-app-parity';
import type { ParityReply } from './annex-parity-routes';
import { LastAvailableCliError } from './orchestrator-settings';
import { peekStoredSettingsSync, resetAllSettingsStoresForTests, type PeekedSettings, type SettingsCommitPrecondition } from './settings-store';
import { appParityCalls } from './annex-app-parity-client';
import * as themeService from './theme-service';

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
    changeThemeSelection: vi.fn(async () => {}),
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

  it('serves legacy desktop clients a concrete side and fences writes after pair changes with the same legacy ID', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-theme-pairs-'));
    const userData = vi.spyOn(app, 'getPath').mockReturnValue(directory);
    resetAllSettingsStoresForTests();
    try {
      await themeService.saveSettings({ themeId: 'daffodil' });
      await themeService.changeSelection({ pairedThemes: true });
      await themeService.changeSelection({ appearance: 'dark' });
      const host = createAnnexAppParityHost(makeDeps({
        peekSettings: peekStoredSettingsSync,
        getThemeSettings: themeService.getSettings,
        updateThemeSettings: themeService.updateSettings,
        changeThemeSelection: themeService.changeSelection,
      }));
      let allowed = true;
      const client = appParityCalls(async (_machine, method, route, body) => {
        expect(route).toBe('/api/v1/app/theme');
        const reply = method === 'GET' ? await host.readTheme(() => allowed) : await host.saveTheme(body, () => allowed);
        if (reply.status !== 200) throw new Error(String((reply.body as { error: string }).error));
        return reply.body;
      });
      const initial = await client.requestAppTheme('paired-host');
      expect(initial.settings).toEqual({ themeId: 'seattle' });
      await themeService.changeSelection({ pairId: 'golden-hour' });
      await expect(client.requestSaveAppTheme('paired-host', { expectedRevision: initial.revision, themeId: 'dracula' }))
        .rejects.toThrow('settings_changed');
      expect(themeService.getSettings().paired?.pairId).toBe('golden-hour');

      const latest = await client.requestAppTheme('paired-host');
      expect(latest.settings).toEqual(initial.settings);
      const paired = await client.requestSaveAppTheme('paired-host', { expectedRevision: latest.revision, pairId: 'horizon' });
      expect(paired).toMatchObject({ settings: { themeId: 'moonrise' }, paired: { pairId: 'horizon', appearance: 'dark' } });
      const change = { expectedRevision: paired.revision, themeId: 'dracula' };
      allowed = false;
      await expect(client.requestSaveAppTheme('paired-host', change)).rejects.toThrow();
      expect(themeService.getSettings().paired?.pairId).toBe('horizon');
      allowed = true;
      await expect(client.requestSaveAppTheme('paired-host', change)).resolves.toMatchObject({ settings: { themeId: 'dracula' } });
      await themeService.changeSelection({ pairedThemes: false });
      expect((await client.requestAppTheme('paired-host')).settings).toEqual({ themeId: 'daffodil' });
    } finally {
      userData.mockRestore();
      resetAllSettingsStoresForTests();
      removeTestTempDirSync(directory);
    }
  });

  it('refuses a paired theme change when access ends with the theme file staged', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-theme-staged-'));
    const userData = vi.spyOn(app, 'getPath').mockReturnValue(directory);
    resetAllSettingsStoresForTests();
    try {
      await themeService.saveSettings({ themeId: 'daffodil' });
      await themeService.changeSelection({ pairedThemes: true });
      const deps = makeDeps({
        peekSettings: peekStoredSettingsSync,
        getThemeSettings: themeService.getSettings,
        updateThemeSettings: themeService.updateSettings,
        changeThemeSelection: themeService.changeSelection,
      });
      const host = createAnnexAppParityHost(deps);
      const initial = await host.readTheme(() => true);
      const expectedRevision = (initial.body as { revision: string }).revision;
      const file = path.join(directory, 'theme-settings.json');
      const before = fs.readFileSync(file, 'utf8');
      const selected = themeService.getSettings();
      const prefix = path.join(directory, '.theme-settings.json.tmp-');
      let live = true;
      const allowed = vi.fn(() => live);
      const open = fs.promises.open.bind(fs.promises);
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (String(args[0]).startsWith(prefix)) {
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); live = false; });
        }
        return handle;
      });
      const rename = vi.spyOn(fs.promises, 'rename');
      try {
        const change = { expectedRevision, pairId: 'horizon' };
        expect(await host.saveTheme(change, allowed)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
        expect(allowed).toHaveLastReturnedWith(false);
        expect(rename).not.toHaveBeenCalledWith(expect.anything(), file);
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
        expect(themeService.getSettings()).toEqual(selected);
        expect(deps.recordThemeChanged).not.toHaveBeenCalled();
        expect(deps.broadcastThemeChangedToWindows).not.toHaveBeenCalled();
        expect(deps.broadcastThemeChangedToAnnex).not.toHaveBeenCalled();
      } finally {
        rename.mockRestore();
        openSpy.mockRestore();
      }
      expect((await host.saveTheme({ expectedRevision, pairId: 'horizon' }, () => true)).status).toBe(200);
    } finally {
      userData.mockRestore();
      resetAllSettingsStoresForTests();
      removeTestTempDirSync(directory);
    }
  });

  it.each([false, true])('fences an in-flight legacy write when Preview becomes %s with a fixed side', async (eligible) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-preview-theme-'));
    const userData = vi.spyOn(app, 'getPath').mockReturnValue(directory);
    const preview = (on: boolean) => fs.writeFileSync(path.join(directory, 'update-settings.json'), JSON.stringify({ previewChannel: on }));
    const stored = () => fs.readFileSync(path.join(directory, 'theme-settings.json'), 'utf8');
    resetAllSettingsStoresForTests();
    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      preview(true);
      await themeService.saveSettings({ themeId: 'daffodil' });
      await themeService.changeSelection({ pairedThemes: true });
      await themeService.changeSelection({ pairId: 'horizon' });
      await themeService.changeSelection({ appearance: 'dark' });
      preview(!eligible);
      let atCommit!: () => void;
      const started = new Promise<void>((resolve) => { atCommit = resolve; });
      const host = createAnnexAppParityHost(makeDeps({
        peekSettings: peekStoredSettingsSync,
        getThemeSettings: themeService.getSettings,
        updateThemeSettings: (update, precondition) => themeService.updateSettings(update, precondition && {
          ...precondition,
          prepare: async () => { atCommit(); await gate; await precondition.prepare(); },
        }),
      }));
      const initial = await host.readTheme(() => true);
      const expectedRevision = (initial.body as { revision: string }).revision;
      const before = stored();
      const pending = host.saveTheme({ expectedRevision, themeId: 'dracula' }, () => true);
      await started;
      preview(eligible);
      const current = (await host.readTheme(() => true)).body as { revision: string; settings: { themeId: string } };
      expect(current.revision).not.toBe(expectedRevision);
      expect(current.settings.themeId).toBe(eligible ? 'moonrise' : 'daffodil');
      release();
      expect(await pending).toEqual({ status: 409, body: { error: 'settings_changed' } });
      expect(stored()).toBe(before);
      expect((await host.saveTheme({ expectedRevision: current.revision, themeId: 'dracula' }, () => true)).status).toBe(200);
      expect(JSON.parse(stored()).paired).toMatchObject(eligible
        ? { pairId: 'dracula', restore: { themeId: 'daffodil' } }
        : { pairId: 'horizon', restore: { themeId: 'dracula' } });
    } finally {
      release();
      vi.unstubAllEnvs();
      userData.mockRestore();
      resetAllSettingsStoresForTests();
      removeTestTempDirSync(directory);
    }
  });

  it.each(['theme', 'Preview'])('orders a paired theme save with %s rename held', async (first) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-preview-publication-'));
    const userData = vi.spyOn(app, 'getPath').mockReturnValue(directory);
    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    resetAllSettingsStoresForTests();
    try {
      const preview = (previewChannel: boolean) => updates.updateSettings((current) => ({ ...current, previewChannel }));
      await preview(true);
      await themeService.saveSettings({ themeId: 'daffodil' });
      await themeService.changeSelection({ pairedThemes: true });
      const host = createAnnexAppParityHost(makeDeps({
        peekSettings: peekStoredSettingsSync,
        getThemeSettings: themeService.getSettings,
        updateThemeSettings: themeService.updateSettings,
      }));
      const { revision: expectedRevision } = (await host.readTheme(() => true)).body as { revision: string };
      const select = () => host.saveTheme({ expectedRevision, themeId: 'dracula' }, () => true);
      const disable = () => preview(false);
      const themeFile = 'theme-settings.json', previewFile = 'update-settings.json';
      if (first === 'theme') {
        const [theme, update] = await holdSettingsPublication(directory, themeFile, previewFile, select, disable);
        expect(theme).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
        expect(update.status).toBe('fulfilled');
      } else {
        const [update, theme] = await holdSettingsPublication(directory, previewFile, themeFile, disable, select);
        expect(update.status).toBe('fulfilled');
        expect(theme).toMatchObject({ status: 'fulfilled', value: { status: 409, body: { error: 'settings_changed' } } });
      }
      expect(themeService.getSettings()).toEqual({ themeId: 'daffodil' });
    } finally {
      vi.unstubAllEnvs();
      userData.mockRestore();
      resetAllSettingsStoresForTests();
      removeTestTempDirSync(directory);
    }
  });

  it('saves an old pack id as the built-in (#2755)', async () => {
    const deps = makeDeps({ getBuiltinThemes: vi.fn(() => [{ id: 'maple', name: 'Maple', type: 'light' as const }]) });
    const host = createAnnexAppParityHost(deps);
    const read = await host.readTheme(() => true);
    const expectedRevision = (read.body as { revision: string }).revision;

    const saved = await host.saveTheme({ expectedRevision, themeId: 'plugin:fall-themes:maple' }, () => true);
    expect((saved.body as { settings: { themeId: string } }).settings.themeId).toBe('maple');
    expect(deps.recordThemeChanged).toHaveBeenCalledWith('maple');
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

  it('caps large logging namespaces and themes responses with truncated: true', async () => {
    const manyNamespaces = Array.from({ length: 600 }, (_, i) => `ns:${i}`);
    const manyPluginThemes = Array.from({ length: 260 }, (_, i) => ({
      id: `plugin:theme-${i}`,
      name: `Theme ${i}`,
      type: 'dark' as const,
    }));
    const deps = makeDeps({
      getLogNamespaces: () => manyNamespaces,
      getPluginThemes: () => manyPluginThemes,
    });
    const host = createAnnexAppParityHost(deps);

    const nsRes = await host.readLoggingNamespaces(() => true);
    expect(nsRes.status).toBe(200);
    expect((nsRes.body as { namespaces: string[]; truncated?: boolean }).truncated).toBe(true);
    expect((nsRes.body as { namespaces: string[] }).namespaces.length).toBeLessThanOrEqual(512);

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

describe('annex-app-parity access, saves and changes', () => {
  type Host = ReturnType<typeof createAnnexAppParityHost>;
  type Ask = (host: Host, authorized: () => boolean) => Promise<ParityReply>;
  const yes = () => true;
  const refused = (error: string, status = 400) => ({ status, body: { error } });
  const REVOKED = refused('authorization_revoked', 403);
  const made = (error: string) => ({ status: 409, body: { error, committed: true }, committed: true });
  const INVITATION = 'A'.repeat(43);
  const TOKEN = 't'.repeat(64);

  /** Deps where this one ends access once it's done, and `authorized` to ask with. */
  const endingIn = (name: keyof AnnexAppParityDeps, fails = false) => {
    const deps = makeDeps();
    const real = deps[name] as (...args: unknown[]) => unknown;
    let still = true;
    const end = (value: unknown) => { still = false; if (fails) throw new Error('/private/path'); return value; };
    const ending = vi.fn((...args: unknown[]) => { const value = real(...args); return value instanceof Promise ? value.then(end) : end(value); });
    return { deps: { ...deps, [name]: ending } as AnnexAppParityDeps, authorized: () => still, ending };
  };

  const READS: Array<[string, keyof AnnexAppParityDeps, Ask]> = [
    ['readLoggingSettings', 'getLoggingSettings', (h, a) => h.readLoggingSettings(a)],
    ['readLoggingNamespaces', 'getLogNamespaces', (h, a) => h.readLoggingNamespaces(a)],
    ['readTheme', 'getPluginThemes', (h, a) => h.readTheme(a)],
    ['readOrchestratorSettings', 'getOrchestratorSettings', (h, a) => h.readOrchestratorSettings(a)],
    ['readHeadlessSettings', 'listProjects', (h, a) => h.readHeadlessSettings(a)],
    ['readDefaultAccess', 'getDefaultAccess', (h, a) => h.readDefaultAccess(a)],
    ['readOrchestrationSettings', 'getOrchestrationSettings', (h, a) => h.readOrchestrationSettings(a)],
    ['readSessionSettings', 'listProjects', (h, a) => h.readSessionSettings(a)],
    ['readExperimentalSettings', 'getExperimentalSettingsForRenderer', (h, a) => h.readExperimentalSettings(a)],
    ['readUsageSummary', 'readUsageSummary', (h, a) => h.readUsageSummary(new URLSearchParams('days=7'), a)],
    ['readUpdateStatus', 'getUpdateStatus', (h, a) => h.readUpdateStatus(a)],
    ['readFeedbackStatus', 'getFeedbackStatus', (h, a) => h.readFeedbackStatus(a)],
  ];

  it.each(READS)('%s answers nobody whose access ended, also when the read fails', async (_name, source, ask) => {
    for (const fails of [false, true]) {
      const { deps, authorized, ending } = endingIn(source, fails);
      expect(await ask(createAnnexAppParityHost(deps), authorized)).toEqual(REVOKED);
      expect(ending).toHaveBeenCalled();
    }
    const deps = makeDeps();
    expect(await ask(createAnnexAppParityHost(deps), () => false)).toEqual(REVOKED);
    for (const service of Object.values(deps)) expect(service).not.toHaveBeenCalled();
    const failing = makeDeps({ [source]: () => { throw new Error('EIO'); } });
    await expect(ask(createAnnexAppParityHost(failing), yes)).rejects.toThrow('EIO');
  });

  type Save = [name: string, file: string, service: keyof AnnexAppParityDeps, last: keyof AnnexAppParityDeps, body: object, ask: (host: Host, body: unknown, authorized: () => boolean) => Promise<ParityReply>];
  /** `last` is what puts the change into effect or tells the others. */
  const SAVES: Save[] = [
    ['saveLoggingSettings', 'logging', 'updateLoggingSettings', 'syncLocalRecording', { enabled: false }, (h, b, a) => h.saveLoggingSettings(b, a)],
    ['saveTheme', 'theme', 'updateThemeSettings', 'broadcastThemeChangedToAnnex', { themeId: 'dracula' }, (h, b, a) => h.saveTheme(b, a)],
    ['saveOrchestratorSettings', 'orchestrator', 'updateOrchestratorSettingsChecked', 'broadcastSnapshotRefresh', { enabled: ['codex-cli'] }, (h, b, a) => h.saveOrchestratorSettings(b, a)],
    ['setOrchestratorHookServer', 'orchestrator', 'setOrchestratorHookServerEnabled', 'onOrchestratorHookServerChanged', { orchestratorId: 'codex-cli', enabled: true }, (h, b, a) => h.setOrchestratorHookServer(b, a)],
    ['saveHeadlessSettings', 'headless', 'updateHeadlessSettings', 'recordSettingsChanged', { defaultMode: 'interactive' }, (h, b, a) => h.saveHeadlessSettings(b, a)],
    ['setDefaultAccess', 'free-agent', 'setDefaultAccess', 'broadcastSnapshotRefresh', { level: 'auto' }, (h, b, a) => h.setDefaultAccess(b, a)],
    ['saveOrchestrationSettings', 'orchestration', 'saveOrchestrationSettings', 'broadcastSnapshotRefresh', { globalHelperCap: 3 }, (h, b, a) => h.saveOrchestrationSettings(b, a)],
    ['saveSessionSettings', 'session', 'updateSessionSettings', 'recordSettingsChanged', { promptForName: false }, (h, b, a) => h.saveSessionSettings(b, a)],
  ];
  const revisionIn = (deps: AnnexAppParityDeps, file: string) => rev(deps.peekSettings(`${file}-settings.json`));

  it.each(SAVES)('%s saves, puts it into effect and answers with what is saved', async (_name, file, service, last, body, ask) => {
    const deps = makeDeps();
    const expectedRevision = revisionIn(deps, file);
    const reply = await ask(createAnnexAppParityHost(deps), { expectedRevision, ...body }, yes);
    expect(reply).toMatchObject({ status: 200, committed: true, body: { revision: revisionIn(deps, file) } });
    expect((reply.body as { revision: string }).revision).not.toBe(expectedRevision);
    expect(deps[service]).toHaveBeenCalledTimes(1);
    expect(deps[last]).toHaveBeenCalledTimes(1);
  });

  it.each(SAVES)('%s saves nothing for a caller whose access ended, or who saw something older', async (_name, file, service, last, body, ask) => {
    /** Runs the save with something happening right before its last check. */
    const before = async (happens: (files: { state: PeekedSettings | null }) => void, authorized: () => boolean) => {
      const base = makeDeps();
      const files: { state: PeekedSettings | null } = { state: null };
      const wrote = vi.fn();
      const deps = makeDeps({
        peekSettings: vi.fn((name: string) => files.state ?? base.peekSettings(name)),
        [service]: vi.fn(async (...args: unknown[]) => {
          const given = args.at(-1) as SettingsCommitPrecondition | { precondition: SettingsCommitPrecondition };
          const guard = 'precondition' in given ? given.precondition : given;
          await guard.prepare();
          happens(files);
          guard.check();
          wrote();
        }),
      });
      const reply = await ask(createAnnexAppParityHost(deps), { expectedRevision: revisionIn(base, file), ...body }, authorized);
      expect(deps[service]).toHaveBeenCalledTimes(1);
      expect(wrote).not.toHaveBeenCalled();
      expect(deps[last]).not.toHaveBeenCalled();
      return reply;
    };
    let still = true;
    expect(await before(() => { still = false; }, () => still)).toEqual(REVOKED);
    expect(await before((files) => { files.state = { someone: 'else' }; }, yes)).toEqual(refused('settings_changed', 409));
    expect(await before((files) => { files.state = 'unreadable'; }, yes)).toEqual(refused('settings_unreadable', 409));

    for (const [peekSettings, error] of [[() => ({ someone: 'else' }), 'settings_changed'], [() => 'unreadable' as const, 'settings_unreadable']] as const) {
      const deps = makeDeps({ peekSettings });
      expect(await ask(createAnnexAppParityHost(deps), { expectedRevision: revisionIn(makeDeps(), file), ...body }, yes)).toEqual(refused(error, 409));
      expect(deps[service]).not.toHaveBeenCalled();
    }
    const deps = makeDeps();
    expect(await ask(createAnnexAppParityHost(deps), { expectedRevision: revisionIn(deps, file), ...body }, () => false)).toEqual(REVOKED);
    expect(deps[service]).not.toHaveBeenCalled();
  });

  it.each(SAVES)('%s says it is saved whatever goes wrong after that', async (name, file, service, last, body, ask) => {
    const ENDED = made('settings_committed_connection_changed');
    const UNREAD = made('settings_committed_readback_unavailable');
    const save = (deps: AnnexAppParityDeps, authorized: () => boolean) => ask(createAnnexAppParityHost(deps), { expectedRevision: revisionIn(deps, file), ...body }, authorized);
    // Everyone else still hears of it when access ends as soon as it's saved.
    const saved = endingIn(service);
    expect(await save(saved.deps, saved.authorized)).toEqual(ENDED);
    expect(saved.deps[last]).toHaveBeenCalledTimes(1);
    for (const fails of [false, true]) {
      const told = endingIn(last, fails);
      expect(await save(told.deps, told.authorized)).toEqual(ENDED);
      // Nothing is read for a caller who won't get it.
      const read = vi.mocked(told.deps.peekSettings).mock.invocationCallOrder.at(-1)!;
      expect(read).toBeLessThan(told.ending.mock.invocationCallOrder[0]);
    }
    const untold = makeDeps({ [last]: vi.fn(() => { throw new Error('/private/path'); }) });
    expect(await save(untold, yes)).toEqual(made(name === 'saveLoggingSettings' ? 'settings_committed_sync_failed' : 'settings_committed_side_effect_failed'));
    // The file or the settings in it can't be read any more.
    for (const breaks of ['peekSettings', 'view'] as const) {
      let broken = false;
      const deps = makeDeps();
      const real = { peek: deps.peekSettings, last: deps[last] as (...args: unknown[]) => unknown };
      deps.peekSettings = (at) => (broken && breaks === 'peekSettings' ? 'unreadable' : real.peek(at));
      Object.assign(deps, { [last]: (...args: unknown[]) => { broken = true; return real.last(...args); } });
      const views = { logging: 'getLoggingSettings', theme: 'getThemeSettings', orchestrator: 'getOrchestratorSettings', headless: 'getHeadlessSettings', 'free-agent': 'getDefaultAccess', orchestration: 'getOrchestrationSettings', session: 'getSessionSettings' } as const;
      const view = views[file as keyof typeof views];
      const realView = deps[view] as () => unknown;
      Object.assign(deps, { [view]: () => { if (broken && breaks === 'view') throw new Error('EIO'); return realView(); } });
      expect(await save(deps, yes)).toEqual(UNREAD);
    }
  });

  it.each(SAVES)('%s throws on a save that failed, unless access ended by then', async (_name, _file, service, last, body, ask) => {
    let still = true;
    const deps = makeDeps({ [service]: vi.fn(async () => { throw new Error('EIO'); }) });
    const asked = { expectedRevision: revisionIn(deps, _file), ...body };
    await expect(ask(createAnnexAppParityHost(deps), asked, yes)).rejects.toThrow('EIO');
    const ending = makeDeps({ [service]: vi.fn(async () => { still = false; throw new Error('EIO'); }) });
    expect(await ask(createAnnexAppParityHost(ending), asked, () => still)).toEqual(REVOKED);
    for (const { [last]: told } of [deps, ending]) expect(told).not.toHaveBeenCalled();
  });

  it.each(SAVES)('%s refuses a body it cannot read before saving', async (name, file, service, _last, body, ask) => {
    const deps = makeDeps();
    const expectedRevision = revisionIn(deps, file);
    const wrong: Record<string, unknown[]> = {
      saveLoggingSettings: [{}, { enabled: 'yes' }, { retention: 'x' }, { minLogLevel: 'x' }, { diagBudgetNoteDismissed: 1 }, { namespaces: null }, { namespaces: [] }, { namespaces: { 'core:ipc': 1 } }, { namespaces: { 'a b': true } }, { namespaces: JSON.parse('{"__proto__":true}') }, { enabled: true, namespaces: { 'core:ipc': null } }, { namespaces: Object.fromEntries(Array.from({ length: MAX_LOG_NAMESPACES_PATCH + 1 }, (_, i) => [`ns:${i}`, true])) }],
      saveTheme: [{}, { themeId: 5 }, { themeId: '' }],
      saveOrchestratorSettings: [{}, { enabled: 'codex-cli' }, { enabled: ['a b'] }, { enabled: [5] }, { enabled: Array(MAX_ORCHESTRATOR_ENTRIES + 1).fill('codex-cli') }],
      setOrchestratorHookServer: [{}, { orchestratorId: 'codex-cli' }, { orchestratorId: 'codex-cli', enabled: 1 }, { orchestratorId: 5, enabled: true }],
      saveHeadlessSettings: [{}, { defaultMode: 'x' }, { defaultMode: null }, { projectOverridesById: null }, { projectOverridesById: [] }, { projectOverridesById: { 'proj-1': true } }, { defaultMode: 'x', projectOverridesById: {} }],
      setDefaultAccess: [{}, { level: 'x' }, { level: null }],
      saveOrchestrationSettings: [{}, { controllerHelperCap: 2 }, ...[0, 1.5, '3', MAX_HELPER_LIMIT + 1, null].flatMap((cap) => [{ globalHelperCap: cap }, { globalHelperCap: 3, controllerHelperCap: cap }])],
      saveSessionSettings: [{}, { promptForName: 'yes' }, { projectOverridesById: null }, { projectOverridesById: { 'proj-1': 'headless' } }, { promptForName: 1, projectOverridesById: {} }],
    };
    const host = createAnnexAppParityHost(deps);
    for (const part of wrong[name]) expect(await ask(host, { expectedRevision, ...(part as object) }, yes)).toEqual(refused('invalid_body'));
    for (const whole of [null, [], 'x', body, { ...body, expectedRevision: 'x' }, { ...body, expectedRevision, x: 1 }]) expect(await ask(host, whole, yes)).toEqual(refused('invalid_body'));
    expect(deps[service]).not.toHaveBeenCalled();
    expect(deps.listProjects).not.toHaveBeenCalled();
  });

  it('changes only the overrides it is given, for projects that are here', async () => {
    const cases = [
      { file: 'headless', get: 'getHeadlessSettings', on: 'headless', ask: (h: Host, b: unknown, a: () => boolean) => h.saveHeadlessSettings(b, a), other: { '/abs/unregistered': 'headless' } },
      { file: 'session', get: 'getSessionSettings', on: true, ask: (h: Host, b: unknown, a: () => boolean) => h.saveSessionSettings(b, a), other: { '/abs/unregistered': true } },
    ] as const;
    for (const { file, get, on, ask, other } of cases) {
      const save = async (projectOverridesById: unknown, deps = makeDeps(), authorized = yes) => {
        const reply = await ask(createAnnexAppParityHost(deps), { expectedRevision: revisionIn(deps, file), projectOverridesById }, authorized);
        return { reply, overrides: deps[get]().projectOverrides };
      };
      const kept = makeDeps()[get]().projectOverrides;
      expect(await save({ 'proj-1': on })).toMatchObject({ reply: { status: 200, body: { projectOverridesById: { 'proj-1': on } } }, overrides: { '/abs/proj-1': on, ...other } });
      expect((await save({ 'proj-1': null })).overrides).toEqual(other);
      expect(await save({})).toMatchObject({ reply: { status: 200, committed: true }, overrides: kept });
      for (const [asked, error, status] of [[{ gone: on }, 'project_not_found', 404], [{ 'proj-1': on, gone: null }, 'project_not_found', 404], [{ '..': on }, 'invalid_id', 400], [JSON.parse('{"__proto__":null}'), 'invalid_id', 400],
        [Object.fromEntries(Array.from({ length: MAX_PROJECT_OVERRIDES_PATCH + 1 }, (_, i) => [`p${i}`, on])), 'invalid_body', 400]] as const) {
        expect(await save(asked)).toEqual({ reply: refused(error, status), overrides: kept });
      }
      const { deps, authorized } = endingIn('listProjects');
      expect(await save({ gone: on }, deps, authorized)).toEqual({ reply: REVOKED, overrides: kept });
    }
  });

  it('shows no override that is not one, and works out a default mode that was never saved', async () => {
    const mode = async (saved: object) => (await createAnnexAppParityHost(makeDeps({ getHeadlessSettings: () => saved as never })).readHeadlessSettings(yes)).body;
    expect(await mode({ projectOverrides: { '/abs/proj-1/': 'odd' } })).toEqual({ defaultMode: 'headless', projectOverridesById: {}, revision: expect.any(String) });
    expect(await mode({ enabled: false })).toMatchObject({ defaultMode: 'interactive', enabled: false });
    expect(await mode({ enabled: false, defaultMode: 'headless' })).toMatchObject({ defaultMode: 'headless' });
    const session = await createAnnexAppParityHost(makeDeps({ getSessionSettings: () => ({ promptForName: 'x', projectOverrides: { '/abs/proj-1': 5 } }) as never })).readSessionSettings(yes);
    expect(session.body).toMatchObject({ promptForName: false, projectOverridesById: {} });
  });

  it('checks log namespaces again against what is saved by then', async () => {
    const deps = makeDeps();
    const real = deps.updateLoggingSettings;
    deps.updateLoggingSettings = (fn, precondition) => real((current) => fn({ ...current, namespaces: {} }), precondition);
    deps.getLogNamespaces = () => [];
    const host = createAnnexAppParityHost(deps);
    expect(await host.saveLoggingSettings({ expectedRevision: revisionIn(deps, 'logging'), namespaces: { 'core:ipc': false } }, yes)).toEqual(refused('unknown_log_namespace'));
    expect(deps.getLoggingSettings().namespaces).toEqual({ 'core:ipc': true });
  });

  it('saves each CLI once, and keeps one that is saved but not here', async () => {
    const deps = makeDeps({ getRegisteredProviders: () => [{ id: 'codex-cli', displayName: 'Codex CLI' }] });
    const host = createAnnexAppParityHost(deps);
    const expectedRevision = revisionIn(deps, 'orchestrator');
    expect(await host.setOrchestratorHookServer({ expectedRevision, orchestratorId: 'claude-code', enabled: true }, yes)).toEqual(refused('unknown_orchestrator'));
    expect(await host.saveOrchestratorSettings({ expectedRevision, enabled: ['claude-code', 'codex-cli', 'claude-code'] }, yes)).toMatchObject({ body: { settings: { enabled: ['claude-code', 'codex-cli'] } } });
    expect(vi.mocked(deps.updateOrchestratorSettingsChecked).mock.calls[0].slice(0, 2)).toEqual([{ enabled: ['claude-code', 'codex-cli'] }, deps.isOrchestratorAvailable]);
  });

  it('answers only the usage questions it knows', async () => {
    const deps = makeDeps();
    const host = createAnnexAppParityHost(deps);
    for (const query of ['', 'days=8', 'days=07', 'days=-7', 'days=7&days=7', 'days=7&x=1', 'days=7&refreshQuota=1', 'days=7&refreshQuota=']) {
      expect(await host.readUsageSummary(new URLSearchParams(query), yes)).toEqual(refused('invalid_query'));
    }
    expect(deps.readUsageSummary).not.toHaveBeenCalled();
    await host.readUsageSummary(new URLSearchParams('days=7&refreshQuota=true'), yes);
    await host.readUsageSummary(new URLSearchParams('days=1&refreshQuota=false'), yes);
    expect(vi.mocked(deps.readUsageSummary).mock.calls).toEqual([[7, { refreshQuota: true }], [1]]);
  });

  it('names a theme once, the one that comes with the app first, and hides secrets in the others', async () => {
    const getBuiltinThemes = () => [...makeDeps().getBuiltinThemes(), { id: 'dracula', name: 'Again', type: 'dark' as const }];
    const getPluginThemes = () => [{ id: 'dracula', name: 'Copy', type: 'light' as const }, { id: 'plugin:solar', name: 'Solar token=sk-secret1234567890123456', type: 'light' as const }];
    const { body } = await createAnnexAppParityHost(makeDeps({ getBuiltinThemes, getPluginThemes })).readTheme(yes);
    const themes = (body as { availableThemes: Array<{ id: string; name: string; source: string }> }).availableThemes;
    expect(themes.map(({ id, source }) => [id, source])).toEqual([['catppuccin-mocha', 'builtin'], ['dracula', 'builtin'], ['plugin:solar', 'plugin']]);
    expect(themes[1].name).toBe('Dracula');
    expect(themes[2].name).not.toContain('sk-secret');
    expect(body).not.toHaveProperty('truncated');
  });

  it('shows only the helper settings it knows, and tells everyone about new caps', async () => {
    const deps = makeDeps();
    const all = { globalHelperCap: 3, controllerHelperCap: 2, helperPresets: [], helperPresetsRevision: 4, autoHelpers: false, copilotAuto: true, helperAutoBudget: 1, helperAutoRules: [] };
    deps.getOrchestrationSettings = () => ({ ...all, secret: 'x' }) as never;
    const host = createAnnexAppParityHost(deps);
    expect((await host.readOrchestrationSettings(yes)).body).toEqual({ settings: all, revision: revisionIn(deps, 'orchestration') });
    await host.saveOrchestrationSettings({ expectedRevision: revisionIn(deps, 'orchestration'), globalHelperCap: 3 }, yes);
    expect(deps.recordSettingsChanged).toHaveBeenCalledWith('orchestration');
    expect(deps.broadcastOrchestrationSettingsChanged).toHaveBeenCalledWith({ ...all, secret: 'x' });
  });

  it('shows only experiments that are on or off, with a revision for everything shown', async () => {
    const read = async (part: Partial<AnnexAppParityDeps>) => (await createAnnexAppParityHost(makeDeps(part)).readExperimentalSettings(yes)).body as { settings: object; revision: string };
    expect((await read({ getExperimentalSettingsForRenderer: () => ({ chat: false, goobers: 'x', unknown: true }) as never })).settings).toEqual({ chat: false });
    const revisions = await Promise.all([read({}), read({ isPreviewEligible: () => false }), read({ isExperimentalSettingsUnreadable: () => true }), read({ peekSettings: () => ({ chat: false }) })]);
    expect(new Set(revisions.map(({ revision }) => revision)).size).toBe(4);
  });

  it('sends a paired computer no project rows, names or ids (specs/usage-by-project.feature)', async () => {
    const projects = [{ project: 'project:proj_secret_1', label: 'Private name', turns: 1, roles: [] }];
    const deps = makeDeps({ readUsageSummary: async () => ({ days: 7, providers: [{ id: 'x', projects }], otherProviders: [{ provider: 'y', turns: 1, projects }], roles: [] }) as never });
    const { body } = await createAnnexAppParityHost(deps).readUsageSummary(new URLSearchParams('days=7'), yes);
    expect(body).toEqual({ days: 7, providers: [{ id: 'x' }], otherProviders: [{ provider: 'y', turns: 1 }], roles: [] });
  });

  it('leaves a provider without a quota as it is, but for its unmasked projections', async () => {
    const deps = makeDeps({ readUsageSummary: async () => ({ days: 7, providers: [{ id: 'x', projections: { session: 1 } }] }) as never });
    expect((await createAnnexAppParityHost(deps).readUsageSummary(new URLSearchParams('days=7'), yes)).body).toEqual({ days: 7, providers: [{ id: 'x' }] });
    expect(deps.maskSyntheticQuotaView).not.toHaveBeenCalled();
  });

  it('cuts lists at the size that fits, and says so', async () => {
    const long = 'n'.repeat(4000);
    const host = createAnnexAppParityHost(makeDeps({
      getLogNamespaces: () => Array.from({ length: 200 }, (_, i) => `${long}${i}`),
      getPluginThemes: () => Array.from({ length: 200 }, (_, i) => ({ id: `plugin:${i}`, name: long, type: 'dark' as const })),
    }));
    for (const [reply, list, max] of [[await host.readLoggingNamespaces(yes), 'namespaces', MAX_LOG_NAMESPACES_RESPONSE_BYTES], [await host.readTheme(yes), 'availableThemes', MAX_AVAILABLE_THEMES_RESPONSE_BYTES]] as const) {
      const body = reply.body as Record<string, unknown>;
      const bytes = Buffer.byteLength(JSON.stringify(body[list]));
      expect(body.truncated).toBe(true);
      expect(bytes).toBeLessThanOrEqual(max);
      expect(bytes).toBeGreaterThan(max - 4200);
    }
  });

  const FEEDBACK: Array<[string, keyof AnnexAppParityDeps, string, Ask]> = [
    ['connectFeedback', 'connectFeedback', 'feedback_connect_failed', (h, a) => h.connectFeedback({ invitation: INVITATION }, a)],
    ['disconnectFeedback', 'disconnectFeedback', 'feedback_disconnect_failed', (h, a) => h.disconnectFeedback({}, a)],
    ['releaseHeldFeedback', 'releaseHeldFeedback', 'feedback_release_held_failed', (h, a) => h.releaseHeldFeedback({ releaseToken: TOKEN }, a)],
    ['clearHeldFeedback', 'clearHeldFeedback', 'feedback_clear_held_failed', (h, a) => h.clearHeldFeedback({ clearToken: TOKEN }, a)],
  ];

  it.each(FEEDBACK)('%s names its failure without paths or secrets', async (_name, service, failed, ask) => {
    const failing = async (error: unknown) => ask(createAnnexAppParityHost(makeDeps({ [service]: vi.fn(async () => { throw error; }) })), yes);
    expect(await failing(new Error('No room in /Users/someone/store for token=sk-secret1234567890123456'))).toEqual({
      status: 409, body: { error: failed, message: expect.not.stringMatching(/someone|sk-secret/) },
    });
    for (const quiet of [new Error(''), 'text', null, undefined]) expect(await failing(quiet)).toEqual(refused(failed, 409));
    expect(await failing(Object.assign(new Error('half'), { committed: true }))).toEqual({ status: 409, body: { error: failed, message: 'half' } });
    const deps = makeDeps({ isFeedbackEnabled: () => false });
    expect(await ask(createAnnexAppParityHost(deps), yes)).toEqual({ status: 409, body: { error: 'feedback_stopped', message: 'Clubhouse is quitting.' } });
    expect(await ask(createAnnexAppParityHost(deps), () => false)).toEqual(REVOKED);
    expect(deps[service]).not.toHaveBeenCalled();
  });

  it.each(FEEDBACK)('%s stops the service right before it changes anything when access has ended', async (_name, service, _failed, ask) => {
    let still = true;
    const changed = vi.fn();
    const deps = makeDeps({ [service]: vi.fn(async (...args: unknown[]) => { still = false; (args.at(-1) as () => void)(); changed(); }) });
    expect(await ask(createAnnexAppParityHost(deps), () => still)).toEqual(REVOKED);
    expect(changed).not.toHaveBeenCalled();
  });

  it('still says it is changed when access has ended and the answer cannot be built', async () => {
    let still = true;
    const host = createAnnexAppParityHost(makeDeps({ releaseHeldFeedback: async () => { still = false; return { released: 1, remaining: 0, failed: 0, status: {} } as never; } }));
    expect(await host.releaseHeldFeedback({ releaseToken: TOKEN }, () => still)).toEqual(made('feedback_committed_connection_changed'));
  });

  it('hides an invitation however it comes back', async () => {
    const sent = ` ${INVITATION}\u0020`;
    const host = createAnnexAppParityHost(makeDeps({ connectFeedback: vi.fn(async () => { throw new Error(`[${sent}] and [${INVITATION}]`); }) }));
    expect(await host.connectFeedback({ invitation: sent }, yes)).toEqual({ status: 409, body: { error: 'feedback_connect_failed', message: '[<redacted>] and [<redacted>]' } });
  });

  it('counts an invitation as used only when the service got to use it and may have', async () => {
    const connect = async (invitation: string, notice: FeedbackStatus['notice'], checks: boolean) => {
      const status = { ...makeDeps().getStoppedFeedbackStatus(), notice };
      const host = createAnnexAppParityHost(makeDeps({ connectFeedback: vi.fn(async (_invitation, check) => { if (checks) check?.(); return { connected: false, status }; }) }));
      return (await host.connectFeedback({ invitation }, yes)).committed;
    };
    for (const notice of ['access-required', 'connection-uncertain', 'enrollment-response-rejected'] as const) expect(await connect(` ${INVITATION} `, notice, true)).toBe(true);
    expect(await connect(INVITATION, 'access-required', false)).toBeUndefined();
    expect(await connect(INVITATION, null, true)).toBeUndefined();
    expect(await connect('short', 'access-required', true)).toBeUndefined();
  });

  it('answers a feedback change with only what a caller may know', async () => {
    const status = makeDeps().getStoppedFeedbackStatus();
    const extra = { secret: 'x', status };
    const host = createAnnexAppParityHost(makeDeps({
      connectFeedback: async () => ({ connected: 'yes', ...extra }) as never,
      disconnectFeedback: async () => ({ forgotten: true, revoked: 'maybe', ...extra }) as never,
      releaseHeldFeedback: async () => ({ released: 0, remaining: 2, failed: 1, code: 'stale-release', ...extra }) as never,
      clearHeldFeedback: async () => ({ cleared: 3, remaining: 0, failed: 0, ...extra }) as never,
    }));
    expect(await FEEDBACK[0][3](host, yes)).toEqual({ status: 200, body: { connected: false, status } });
    expect(await FEEDBACK[1][3](host, yes)).toEqual({ status: 200, body: { forgotten: true, revoked: null, status }, committed: true });
    expect(await FEEDBACK[2][3](host, yes)).toEqual({ status: 200, body: { released: 0, remaining: 2, failed: 1, code: 'stale-release', status } });
    expect(await FEEDBACK[3][3](host, yes)).toEqual({ status: 200, body: { cleared: 3, remaining: 0, failed: 0, status }, committed: true });
  });

  it('shows a feedback status it can trust the shape of', async () => {
    const raw = makeDeps().getStoppedFeedbackStatus();
    const read = async (part: object, outbox: object = {}) => (
      await createAnnexAppParityHost(makeDeps({ getFeedbackStatus: async () => ({ ...raw, ...part, outbox: { ...raw.outbox, ...outbox } }) as never })).readFeedbackStatus(yes)
    ).body as FeedbackStatus;
    expect(await read({ started: 1, connected: 'x', enrolled: null, canCapture: 1, notice: undefined, expiresAt: 5, storage: { available: false } }, { state: 5, pending: -1, blocked: NaN, bytes: 7, heldBytes: Infinity, releaseToken: 5, clearToken: TOKEN.repeat(9) })).toEqual({
      ...raw, storage: { available: false, reason: 'storage-unavailable' }, outbox: { ...raw.outbox, bytes: 7, clearToken: TOKEN.repeat(9).slice(0, MAX_FEEDBACK_HELD_TOKEN_LENGTH) },
    });
    expect((await read({ expiresAt: '9'.repeat(99) }, { state: 's'.repeat(99) })).expiresAt).toHaveLength(64);
    expect((await read({}, { state: 's'.repeat(99) })).outbox.state).toHaveLength(64);
    expect((await read({}, { correlationWaiting: 2 })).outbox.correlationWaiting).toBe(2);
    for (const correlationWaiting of [0, -1, NaN, 'x']) expect((await read({}, { correlationWaiting })).outbox).not.toHaveProperty('correlationWaiting');
  });

  it('shows an update status without a progress or link that makes no sense', async () => {
    const read = async (part: object, settings: object = {}) => {
      const deps = makeDeps();
      const host = createAnnexAppParityHost({ ...deps, getUpdateStatus: () => ({ ...deps.getUpdateStatus(), ...part }), getUpdateSettings: () => ({ ...deps.getUpdateSettings(), ...settings }) });
      return (await host.readUpdateStatus(yes)).body as Record<string, unknown>;
    };
    for (const [downloadProgress, shown] of [[-1, 0], [101, 100], [NaN, 0], [42, 42]]) expect((await read({ downloadProgress })).downloadProgress).toBe(shown);
    for (const [artifactUrl, shown] of [['http://example.com/a', 'http://example.com/a'], ['file:///etc/passwd', null], ['nonsense', null], ['', null], [null, null]]) expect((await read({ artifactUrl })).artifactUrl).toBe(shown);
    expect(await read({ availableVersion: undefined, releaseNotes: 'token=sk-secret1234567890123456', releaseMessage: 'token=sk-secret1234567890123456', error: 'raw', errorCategory: undefined, applyAttempted: 1 }, { lastCheck: 5 })).toMatchObject({
      availableVersion: null, releaseNotes: expect.not.stringContaining('sk-secret'), releaseMessage: expect.not.stringContaining('sk-secret'), error: APP_UPDATE_FAILURE_MESSAGES.check, applyAttempted: false, lastCheck: null,
    });
    expect(await read({ error: null, releaseNotes: null, releaseMessage: null })).toMatchObject({ error: null, releaseNotes: null, releaseMessage: null });
    expect(await read({ errorCategory: undefined })).not.toHaveProperty('errorCategory');
  });
});
