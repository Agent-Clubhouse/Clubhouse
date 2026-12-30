import { describe, expect, it, vi } from 'vitest';
import type { FeedbackStatus } from '../../shared/feedback-types';
import type { RemoteOrchestratorSettingsResponse, RemoteThemeResponse } from '../../shared/remote-app-parity';
import type { UsageSummaryDays } from '../../shared/usage-summary';
import { appParityCalls } from './annex-app-parity-client';
import type { HostSend } from './annex-host-call';

const host = 'other-computer';
const revision = 'a'.repeat(64);
const logging = { revision, settings: { enabled: true } };
const theme: RemoteThemeResponse = { revision, settings: { themeId: 'night' }, availableThemes: [] };
const orchestrators: RemoteOrchestratorSettingsResponse = { revision, settings: { enabled: ['codex-cli'] }, registeredProviders: [] };
const headless = { revision, defaultMode: 'interactive', projectOverridesById: {} };
const access = { revision, level: 'ask' };

function setup(response: unknown) {
  const send = vi.fn<HostSend>().mockResolvedValue(response);
  return { send, client: appParityCalls(send) };
}

type Client = ReturnType<typeof appParityCalls>;

function saveCase<Fields extends object>(
  method: 'PATCH' | 'POST', path: string, fields: Fields, response: object,
  call: (client: Client, change: Fields & { expectedRevision: string }) => Promise<unknown>,
) {
  return { method, path, fields, response, save: (client: Client, expectedRevision: string) => call(client, { ...fields, expectedRevision }) };
}

describe('app settings', () => {
  it.each([
    ['requestAppLoggingSettings', 'logging/settings', logging, 'logging settings', [{ settings: [] }]],
    ['requestAppLoggingNamespaces', 'logging/namespaces', { namespaces: ['core:app'] }, 'logging namespaces', [{ namespaces: ['ok', 1] }, { truncated: 1 }]],
    ['requestAppTheme', 'theme', theme, 'theme', [{ settings: { themeId: 1 } }, { availableThemes: {} }, { truncated: 'true' }]],
    ['requestAppOrchestratorSettings', 'orchestrators', orchestrators, 'orchestrator settings', [{ settings: { enabled: true } }, { registeredProviders: null }]],
    ['requestAppHeadlessSettings', 'headless-settings', headless, 'headless settings', [{ defaultMode: 'auto' }, { projectOverridesById: [] }]],
    ['requestAppDefaultAccess', 'default-access', access, 'default access', [{ level: false }]],
  ] as const)('reads %s and rejects malformed responses', async (method, path, response, label, invalid) => {
    const { client, send } = setup(response);
    await expect(client[method](host)).resolves.toStrictEqual(response);
    expect(send).toHaveBeenCalledExactlyOnceWith(host, 'GET', `/api/v1/app/${path}`, undefined);
    for (const bad of invalid) {
      send.mockResolvedValue({ ...response, ...bad });
      await expect(client[method](host)).rejects.toThrow(new Error(`Invalid ${label} response`));
    }
  });

  it.each([
    ['requestAppTheme', theme],
    ['requestAppLoggingNamespaces', { namespaces: ['core:app'] }],
  ] as const)('projects named fields and only a true truncation flag for %s', async (method, response) => {
    for (const truncated of [true, false]) {
      const { client } = setup({ ...response, truncated, internal: 'private' });
      await expect(client[method](host)).resolves.toStrictEqual(truncated ? { ...response, truncated } : response);
    }
  });

  it('accepts optional paired theme metadata and keeps the concrete legacy selection', async () => {
    const paired = { pairId: 'horizon', appearance: 'system', side: 'dark' } as const;
    const { client, send } = setup({ ...theme, settings: { themeId: 'moonrise' }, paired });
    await expect(client.requestAppTheme(host)).resolves.toMatchObject({ settings: { themeId: 'moonrise' }, paired });
    await client.requestSaveAppTheme(host, { expectedRevision: revision, pairId: 'horizon' });
    expect(send).toHaveBeenLastCalledWith(host, 'POST', '/api/v1/app/theme', { expectedRevision: revision, pairId: 'horizon' });
  });

  it.each([
    saveCase('PATCH', 'logging/settings', { enabled: true }, logging, (c, change) => c.requestSaveAppLoggingSettings(host, change)),
    saveCase('POST', 'theme', { themeId: 'night' }, theme, (c, change) => c.requestSaveAppTheme(host, change)),
    saveCase('PATCH', 'orchestrators', { enabled: ['codex-cli'] }, orchestrators,
      (c, change) => c.requestSaveAppOrchestratorSettings(host, change)),
    saveCase('POST', 'orchestrators/hook-server', { orchestratorId: 'codex-cli', enabled: false }, orchestrators,
      (c, change) => c.requestSetAppOrchestratorHookServer(host, change)),
    saveCase('PATCH', 'headless-settings', { defaultMode: 'headless' } as const, { ...headless, defaultMode: 'headless' },
      (c, change) => c.requestSaveAppHeadlessSettings(host, change)),
    saveCase('POST', 'default-access', { level: 'ask' } as const, access, (c, change) => c.requestSetAppDefaultAccess(host, change)),
  ])('checks both revisions for $method $path', async ({ method, path, fields, response, save }) => {
    const { client, send } = setup(response);
    for (const invalid of ['a'.repeat(63), 'G'.repeat(64)]) {
      await expect(save(client, invalid)).rejects.toThrow('Invalid expectedRevision');
    }
    expect(send).not.toHaveBeenCalled();
    await expect(save(client, revision)).resolves.toStrictEqual(response);
    expect(send).toHaveBeenCalledExactlyOnceWith(host, method, `/api/v1/app/${path}`, { expectedRevision: revision, ...fields });
    send.mockResolvedValue({ ...response, revision: 42 });
    await expect(save(client, revision)).rejects.toThrow(/Invalid .* response/);
  });

  it('requests only today or a week, including an explicit quota refresh', async () => {
    const usage = { providers: [], noLines: true } as const;
    const { send, client } = setup(usage);
    await expect(client.requestAppUsageSummary(host, 2 as UsageSummaryDays)).rejects.toThrow('days must be 1 or 7');
    expect(send).not.toHaveBeenCalled();
    await expect(client.requestAppUsageSummary(host, 1)).resolves.toEqual(usage);
    await expect(client.requestAppUsageSummary(host, 7, { refreshQuota: true })).resolves.toEqual(usage);
    expect(send.mock.calls).toEqual([
      [host, 'GET', '/api/v1/app/usage-summary?days=1', undefined],
      [host, 'GET', '/api/v1/app/usage-summary?days=7&refreshQuota=true', undefined],
    ]);
    send.mockResolvedValue({ providers: {} });
    await expect(client.requestAppUsageSummary(host, 1)).rejects.toThrow('Invalid usage summary response');
  });
});

const status: FeedbackStatus = {
  started: true, state: 'connected', connected: true, enrolled: true, canCapture: true,
  notice: null, expiresAt: null, storage: { available: true }, received: ['report'],
  outbox: {
    state: 'ready', pending: 0, blocked: 0, heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0,
    heldUnreadableBytes: 0, releaseToken: null, clearToken: null, bytes: 0, maxItems: 50, maxBytes: 1024,
  },
};

describe('feedback', () => {
  it('accepts every reported state and persistent notice', async () => {
    const notices = ['expired', 'access-required', 'connection-uncertain', 'enrollment-response-rejected', 'migration-required'];
    for (const state of ['disconnected', 'checking', 'connecting', 'connected', 'offline', 'stopped', 'disconnecting', 'storage-unavailable', ...notices]) {
      const value = { ...status, state, notice: notices.includes(state) ? state : null };
      const { send, client } = setup(value);
      await expect(client.requestAppFeedbackStatus(host)).resolves.toStrictEqual(value);
      expect(send).toHaveBeenCalledExactlyOnceWith(host, 'GET', '/api/v1/app/feedback/status', undefined);
    }
  });

  it('retains unavailable storage, enrollment metadata and held report tokens', async () => {
    const value = {
      ...status, storage: { available: false, reason: 'locked' }, expiresAt: '2026-03-03',
      outbox: { ...status.outbox, correlationWaiting: 1, releaseToken: 'release', clearToken: 'clear' },
    };
    await expect(setup(value).client.requestAppFeedbackStatus(host)).resolves.toStrictEqual(value);
  });

  it('rejects invalid status fields and malformed outbox entries', async () => {
    for (const invalid of [
      { state: 'new' }, { started: 1 }, { connected: 1 }, { enrolled: 1 }, { canCapture: 1 },
      { notice: 'checking' }, { expiresAt: 0 }, { received: ['ok', null] },
      { storage: { available: false } }, { storage: { available: 'no', reason: 'locked' } },
      ...[...Object.keys(status.outbox), 'correlationWaiting'].map(key => ({ outbox: { ...status.outbox, [key]: false } })),
    ]) {
      const { client } = setup({ ...status, ...invalid });
      await expect(client.requestAppFeedbackStatus(host), JSON.stringify(invalid)).rejects.toThrow('Invalid feedback status response');
    }
  });

  it.each([
    ['requestConnectAppFeedback', 'invitation', 256],
    ['requestReleaseHeldAppFeedback', 'releaseToken', 128],
    ['requestClearHeldAppFeedback', 'clearToken', 128],
  ] as const)('checks %s before transport', async (method, field, max) => {
    const { client, send } = setup(status);
    const invalid = ['', 'a\nb', 'x'.repeat(max + 1)];
    if (field === 'invitation') invalid.push('   ');
    for (const input of invalid) {
      await expect(client[method](host, input)).rejects.toThrow(new Error(`Invalid ${field}`));
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['requestConnectAppFeedback', 'connect', { invitation: 'invite' }, { connected: true }, [{ connected: 1 }]],
    ['requestDisconnectAppFeedback', 'disconnect', {}, { forgotten: true, revoked: null }, [{ forgotten: 1 }, { revoked: 'no' }]],
  ] as const)('projects and checks the result of %s', async (method, route, body, result, invalid) => {
    const value = { ...result, status };
    const { client, send } = setup({ ...value, internal: 'hidden' });
    const call = () => method === 'requestConnectAppFeedback' ? client[method](host, 'invite') : client[method](host);
    await expect(call()).resolves.toStrictEqual(value);
    expect(send).toHaveBeenCalledExactlyOnceWith(host, 'POST', `/api/v1/app/feedback/${route}`, body);
    for (const bad of [...invalid, { status: {} }]) {
      send.mockResolvedValue({ ...value, ...bad });
      await expect(call()).rejects.toThrow(`Invalid feedback ${route} response`);
    }
  });

  it.each([
    ['requestReleaseHeldAppFeedback', 'release', 'releaseToken', 'released'],
    ['requestClearHeldAppFeedback', 'clear', 'clearToken', 'cleared'],
  ] as const)('checks the counts, optional code and nested status of %s', async (method, route, field, count) => {
    const token = 't'.repeat(128);
    const result = { [count]: 1, remaining: 2, failed: 0, status };
    const { client, send } = setup({ ...result, internal: 'hidden' });
    await expect(client[method](host, token)).resolves.toStrictEqual(result);
    expect(send).toHaveBeenCalledExactlyOnceWith(host, 'POST', `/api/v1/app/feedback/held/${route}`, { [field]: token });
    for (const code of ['stale-release', 'not-enrolled', 'storage-unavailable']) {
      send.mockResolvedValue({ ...result, code });
      await expect(client[method](host, token)).resolves.toStrictEqual({ ...result, code });
    }
    const invalid: object[] = [{ [count]: null }, { remaining: '2' }, { failed: false }, { code: 'other' }, { status: {} }];
    for (const bad of invalid) {
      send.mockResolvedValue({ ...result, ...bad });
      await expect(client[method](host, token)).rejects.toThrow(`Invalid feedback ${route}-held response`);
    }
  });
});
