import { describe, expect, it, vi } from 'vitest';
import type { HostAvailability } from '../../shared/host-availability';
import type { RemoteAppSettings } from '../../shared/remote-app-settings';
import { appRequestCalls } from './annex-app-requests-client';
import type { AnnexSend } from './annex-parity-call';

const host = 'selected-host';
const revision = 'f'.repeat(64);
const operation = 'a/b ?#%';
const encoded = 'a%2Fb%20%3F%23%25';
const headers = { 'content-type': 'application/json' };

function transport(value: unknown, status = 200) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const send = vi.fn<AnnexSend>().mockResolvedValue({ status, body });
  return { send, client: appRequestCalls(send) };
}

type Client = ReturnType<typeof appRequestCalls>;

describe('selected-host operations', () => {
  const action = { operation, admission: revision, change: { type: 'run', id: 'action' } } as const;
  const plugin = { operation, review: revision };
  const helper = { operation, admission: revision, change: { key: 'templateChoice', value: true, expected: false } } as const;
  const actionsLimit = 3 * 1024 ** 2;
  const marketplaceLimit = 4 * 1024 ** 2;
  const helperLimit = 256 * 1024;
  const routes: Array<{
    path: string; bytes: number; call: (c: Client) => Promise<unknown>; intent?: object; status?: number;
  }> = [
    { path: 'actions/catalog', bytes: actionsLimit, call: c => c.requestActionsCatalog(host) },
    { path: 'actions/admission', bytes: actionsLimit, call: c => c.requestActionsAdmission(host) },
    { path: `actions/history/${encoded}`, bytes: actionsLimit, call: c => c.requestActionsHistory(host, operation) },
    { path: 'actions/operations', bytes: actionsLimit, intent: action, call: c => c.submitActionsIntent(host, action) },
    { path: `actions/operations/${encoded}`, bytes: actionsLimit, call: c => c.requestActionsOutcome(host, operation) },
    { path: 'marketplace/catalog', bytes: marketplaceLimit, call: c => c.requestMarketplaceCatalog(host) },
    { path: 'marketplace/operations', bytes: marketplaceLimit, intent: plugin, status: 202, call: c => c.requestMarketplaceSubmit(host, plugin) },
    { path: `marketplace/operations/${encoded}`, bytes: marketplaceLimit, call: c => c.requestMarketplaceStatus(host, operation) },
    { path: 'helper-settings', bytes: helperLimit, call: c => c.requestHelperSettings(host) },
    { path: 'helper-settings/admission', bytes: helperLimit, call: c => c.requestHelperSettingsAdmission(host) },
    { path: 'helper-settings/operations', bytes: helperLimit, intent: helper, call: c => c.submitHelperSettingsIntent(host, helper) },
    { path: `helper-settings/operations/${encoded}`, bytes: helperLimit, call: c => c.requestHelperSettingsOutcome(host, operation) },
  ];

  it.each(routes)('sends one bounded JSON request to $path', async ({ path, bytes, call, intent, status }) => {
    const answer = { operation, state: 'pending' };
    const { client, send } = transport(answer, status);
    await expect(call(client)).resolves.toEqual(answer);
    expect(send.mock.calls).toStrictEqual([[host, {
      path: `/api/v1/${path}`, timeoutMs: 30_000, maxResponseBytes: bytes,
      ...(intent ? { method: 'POST', headers, body: JSON.stringify(intent) } : { method: 'GET' }),
    }]]);
  });

  it.each([
    ['actions', (c: Client) => c.requestActionsCatalog(host)],
    ['helper_settings', (c: Client) => c.requestHelperSettings(host)],
    ['marketplace', (c: Client) => c.requestMarketplaceCatalog(host)],
  ] as const)('applies the %s error policy', async (family, call) => {
    const request = (status: number, value: unknown) => call(transport(value, status).client);
    const refused = new Error(`${family}_request_refused`);
    await expect(request(404, {})).rejects.toThrow(new Error(`${family}_not_supported_or_outcome_unknown`));
    await expect(request(500, Buffer.from('{'))).rejects.toThrow(refused);
    if (family === 'marketplace') {
      await expect(request(403, { error: 'Plugin: unavailable!' })).rejects.toThrow('Plugin: unavailable!');
      return;
    }
    await expect(request(202, {})).rejects.toThrow(refused);
    for (const error of ['a', 'not_allowed', 'x'.repeat(100)]) {
      await expect(request(404, { error })).rejects.toThrow(new Error(error));
    }
    for (const error of ['', 'x'.repeat(101), 'Bad', 'bad!', 'bad1code', 1]) {
      await expect(request(400, { error })).rejects.toThrow(refused);
    }
  });
});

const settings: RemoteAppSettings = {
  version: 1, revision, richChatContent: { stored: null, effective: false, source: 'default' },
  startup: { safeMode: false },
};
const patch = { version: 1, expectedRevision: revision, richChatContent: true } as const;
const availability: HostAvailability = {
  version: 1, revision, platform: 'darwin',
  keepAwake: { supported: true, requested: false, active: false },
  startAtLogin: { supported: true, openAtLogin: true, effective: null, status: 'requires-approval' },
};
const change = { version: 1, expectedRevision: revision, key: 'keepAwake', value: true } as const;
const applied = { outcome: 'applied', availability };

describe('app settings and host availability', () => {
  it.each([
    ['settings', settings, patch],
    ['availability', availability, change],
  ] as const)('forwards the abort signal and bounds both %s methods', async (resource, read, body) => {
    const { client, send } = transport(read);
    const { signal } = new AbortController();
    const base = { path: `/api/v1/app/${resource}`, timeoutMs: 15_000, maxResponseBytes: 16 * 1024, signal };
    if (resource === 'settings') {
      await expect(client.requestAppSettings(host, undefined, signal)).resolves.toEqual(settings);
      await expect(client.requestAppSettings(host, patch, signal)).resolves.toEqual(settings);
    } else {
      await expect(client.requestHostAvailability(host, signal)).resolves.toEqual(availability);
      send.mockResolvedValue({ status: 200, body: Buffer.from(JSON.stringify(applied)) });
      await expect(client.patchHostAvailability(host, change, signal)).resolves.toEqual(applied);
    }
    expect(send.mock.calls).toStrictEqual([
      [host, { ...base, method: 'GET' }],
      [host, { ...base, method: 'PATCH', headers, body: JSON.stringify(body) }],
    ]);
    for (const [, request] of send.mock.calls) expect(request.signal).toBe(signal);
  });

  it('filters newer settings but refuses invalid known controls', async () => {
    const row = { key: 'annex.on', revision, stored: false, effective: false, source: 'saved', writable: true };
    const read = (catalog: unknown[]) => transport({ ...settings, catalog }).client.requestAppSettings(host);
    await expect(read([row, { key: 'new.feature' }])).resolves.toEqual({ ...settings, catalog: [row] });
    await expect(read([{ ...row, effective: 'yes' }])).rejects.toThrow('app_settings_unconfirmed');
  });

  it.each([
    [409, { error: 'settings_committed_connection_changed' }, 'app_settings_committed_connection_changed'],
    [409, { error: 'other' }, 'app_settings_changed'],
    [409, Buffer.from('{'), 'app_settings_changed'],
    [404, {}, 'app_settings_not_supported'],
    [202, settings, 'app_settings_unconfirmed'],
    [500, settings, 'app_settings_unconfirmed'],
  ] as const)('handles settings HTTP %i without resubmission (case %#)', async (status, response, error) => {
    const { client, send } = transport(response, status);
    await expect(client.requestAppSettings(host, patch)).rejects.toThrow(new Error(error));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [202, 'availability_unconfirmed'], [404, 'availability_not_supported'], [409, 'availability_changed'], [500, 'availability_unconfirmed'],
  ] as const)('reports availability HTTP %i for both methods without retrying', async (status, error) => {
    const { client, send } = transport(availability, status);
    await expect(client.requestHostAvailability(host)).rejects.toThrow(new Error(error));
    send.mockResolvedValue({ status, body: Buffer.from(JSON.stringify(applied)) });
    await expect(client.patchHostAvailability(host, change)).rejects.toThrow(new Error(error));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('accepts all known outcomes and OS reasons', async () => {
    for (const value of [
      { outcome: 'applied', availability, reason: 'os-approval-required' },
      { outcome: 'unchanged', availability, reason: 'os-state-unconfirmed' },
      { outcome: 'unconfirmed', availability, reason: 'os-change-unconfirmed' },
    ]) {
      await expect(transport(value).client.patchHostAvailability(host, change)).resolves.toEqual(value);
    }
  });

  it('requires a valid OS snapshot and checks the PATCH result envelope', async () => {
    const invalid = { ...availability, platform: 'unknown' };
    await expect(transport(invalid).client.requestHostAvailability(host)).rejects.toThrow('availability_unconfirmed');
    for (const response of [null, availability, { ...applied, outcome: 'ok' }, { ...applied, availability: invalid },
      { ...applied, reason: 'unsupported' }, { ...applied, reason: null }]) {
      await expect(transport(response).client.patchHostAvailability(host, change)).rejects.toThrow('availability_unconfirmed');
    }
  });
});
