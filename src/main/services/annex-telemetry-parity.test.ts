import { describe, expect, it, vi } from 'vitest';
import type {
  BackfillOffer,
  BackfillStatus,
  TelemetryActionResult,
  TelemetryPreviewItem,
  TelemetryStatus,
  TelemetryTestReport,
} from '../../shared/telemetry/settings-types';
import {
  extractAzureConnectionStringHost,
  MAX_AZURE_CONNECTION_STRING_BYTES,
} from '../../shared/remote-telemetry-parity';
import {
  createAnnexTelemetryParityHost,
  MAX_TELEMETRY_PREVIEW_BYTES,
  projectTelemetryStatus,
  redactTelemetryText,
  safeRemoteExportMessage,
  type AnnexTelemetryParityDeps,
} from './annex-telemetry-parity';

const SAMPLE_STATUS: TelemetryStatus = {
  exportPaused: true,
  pausedFileCopy: '/Users/alice/Library/Application Support/Clubhouse/experimental-settings.json.corrupt-123',
  enabled: false,
  running: false,
  destinations: [
    {
      id: 'azure',
      kind: 'azure',
      label: 'Azure Application Insights',
      enabled: false,
      level: 'standard',
      preset: 'all',
      configured: true,
      host: 'dc.services.visualstudio.com',
      active: false,
      health: {
        state: 'failing',
        lastFailureAt: 1700000000000,
        message: 'Export failed: connect ETIMEDOUT 192.0.2.1:4318',
      },
      offlineQueue: true,
    },
    {
      id: 'otlp',
      kind: 'otlp',
      label: 'OpenTelemetry (OTLP)',
      enabled: false,
      level: 'errors',
      preset: 'user_activity',
      configured: true,
      host: 'collector.internal.example:4318',
      active: false,
      health: { state: 'off' },
      offlineQueue: false,
    },
    {
      id: 'framebriar',
      kind: 'framebriar',
      label: 'Clubhouse developer',
      enabled: false,
      level: 'standard',
      preset: 'user_activity',
      configured: false,
      active: false,
      health: { state: 'off' },
      offlineQueue: false,
      userOff: true,
    },
  ],
  sampleRate: 0.5,
  azure: {
    configured: true,
    ikeyLast4: 'FAKE',
    host: 'dc.services.visualstudio.com',
  },
  otlp: {
    configured: true,
    endpoint: 'https://collector.internal.example:4318/otlp',
    host: 'collector.internal.example:4318',
    headers: [{ name: 'x-api-key', last4: 'FAKE' }],
    confirmedHost: 'collector.internal.example:4318',
    temporality: 'delta',
  },
  installId: 'inst-random-uuid-1',
  consentAccepted: false,
  secureStorage: 'available',
  weakStorageAccepted: false,
  offlineItems: 4,
  lastError: 'Export failed: connect EHOSTUNREACH 192.0.2.1:4318',
};

const SAMPLE_OFFER: BackfillOffer = {
  destinationId: 'azure',
  until: 1700005000000,
  oldest: 1700000000000,
  days: 1,
  bytes: 4096,
};

const SAMPLE_BACKFILL_STATUS: BackfillStatus = {
  destinationId: 'azure',
  state: 'failed',
  spans: 10,
  logs: 3,
  metricPoints: 2,
  filtered: 1,
  runsDone: 1,
  runsTotal: 2,
  reason: 'not_reachable',
};

const okAction = (status: TelemetryStatus = SAMPLE_STATUS): TelemetryActionResult => ({ ok: true, status });

function makeDeps(overrides: Partial<AnnexTelemetryParityDeps> = {}): AnnexTelemetryParityDeps {
  return {
    getStatus: vi.fn(async () => SAMPLE_STATUS),
    saveAzure: vi.fn(async (_cs, _ack, preconditions) => {
      preconditions?.secret.check();
      preconditions?.secret.committed?.();
      return okAction({ ...SAMPLE_STATUS, azure: { configured: true, ikeyLast4: 'FAKE', host: 'dc.services.visualstudio.com' } });
    }),
    clearAzure: vi.fn(async (preconditions) => {
      preconditions?.settings.check();
      preconditions?.settings.atomicCommitted?.('{}');
      preconditions?.secret.check();
      preconditions?.secret.committed?.();
      return okAction({ ...SAMPLE_STATUS, azure: { configured: false } });
    }),
    saveOtlp: vi.fn(async (_input, _ack, preconditions) => {
      preconditions?.secret.check();
      preconditions?.secret.committed?.();
      preconditions?.settings.check();
      preconditions?.settings.atomicCommitted?.('{}');
      return okAction({ ...SAMPLE_STATUS, otlp: { ...SAMPLE_STATUS.otlp, configured: true } });
    }),
    clearOtlp: vi.fn(async (preconditions) => {
      preconditions?.secret.check();
      preconditions?.secret.committed?.();
      preconditions?.settings.check();
      preconditions?.settings.atomicCommitted?.('{}');
      return okAction({ ...SAMPLE_STATUS, otlp: { ...SAMPLE_STATUS.otlp, configured: false, endpoint: '', headers: [] } });
    }),
    setFilter: vi.fn(async (_dest, _level, _preset, precondition) => {
      precondition?.check();
      precondition?.atomicCommitted?.('{}');
      return okAction();
    }),
    setAdvanced: vi.fn(async (_input, precondition) => {
      precondition?.check();
      precondition?.atomicCommitted?.('{}');
      return okAction();
    }),
    sendTest: vi.fn(async (_dest, precondition): Promise<TelemetryTestReport> => {
      precondition?.();
      return { ok: true, latencyMs: 12, message: 'Accepted' };
    }),
    getPreview: vi.fn((): TelemetryPreviewItem[] => [
      {
        signal: 'traces',
        destination: 'azure',
        name: 'clubhouse.startup',
        time: 1700000000000,
        attributes: {
          'clubhouse.startup.kind': 'cold',
          secretNote: 'https://secret.example/v1/traces /Users/alice/private/file.txt InstrumentationKey=FAKE_IKEY_PLACEHOLDER',
        },
      },
    ]),
    resetInstallId: vi.fn(async (precondition) => {
      precondition?.check();
      precondition?.atomicCommitted?.('{}');
      return okAction({ ...SAMPLE_STATUS, installId: 'inst-rotated-2' });
    }),
    clearOfflineQueue: vi.fn(async (precondition) => {
      precondition?.();
      return okAction({ ...SAMPLE_STATUS, offlineItems: 0 });
    }),
    deleteLocalData: vi.fn(async (precondition) => {
      precondition?.check();
      precondition?.atomicCommitted?.('{}');
      return okAction({ ...SAMPLE_STATUS, enabled: false, offlineItems: 0, installId: undefined });
    }),
    resumeExport: vi.fn(async (preconditions) => {
      preconditions?.optIn.check();
      preconditions?.onCommitted?.();
      return okAction({ ...SAMPLE_STATUS, exportPaused: false });
    }),
    getBackfillOffer: vi.fn(async () => SAMPLE_OFFER),
    startBackfill: vi.fn(async (_dest, _range, precondition) => {
      precondition?.check();
      precondition?.committed?.();
      return { ok: true };
    }),
    getBackfillStatus: vi.fn(() => SAMPLE_BACKFILL_STATUS),
    cancelBackfill: vi.fn(),
    dismissBackfill: vi.fn(),
    broadcastSnapshotRefresh: vi.fn(),
    ...overrides,
  };
}

function collectObjectKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, out);
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out.add(k);
    collectObjectKeys(v, out);
  }
  return out;
}

describe('annex-telemetry-parity host handlers (#4665)', () => {
  it('redacts endpoints, headers, key fragments, hosts, secrets, and filesystem paths from status (presence-only)', async () => {
    const host = createAnnexTelemetryParityHost(makeDeps());
    const reply = await host.readStatus(() => true);
    expect(reply.status).toBe(200);
    const keys = collectObjectKeys(reply.body);
    expect(keys.has('last4')).toBe(false);
    expect(keys.has('ikeyLast4')).toBe(false);
    expect(keys.has('pausedFileCopy')).toBe(false);
    expect(keys.has('endpoint')).toBe(false);
    expect(keys.has('headers')).toBe(false);
    expect(keys.has('confirmedHost')).toBe(false);
    expect(keys.has('host')).toBe(false);

    const json = JSON.stringify(reply.body);
    expect(json).not.toContain('experimental-settings.json.corrupt');
    expect(json).not.toContain('FAKE');
    expect(json).not.toContain('dc.services.visualstudio.com');
    expect(json).not.toContain('collector.internal.example');
    expect(json).not.toContain('x-api-key');
    expect(json).not.toContain('/Users/alice');
    expect(json).not.toContain('192.0.2.1');
    expect(json).not.toContain('4318');
    expect(json).not.toContain('ETIMEDOUT');
    expect(json).not.toContain('EHOSTUNREACH');

    const status = (reply.body as { status: ReturnType<typeof projectTelemetryStatus> }).status;
    expect(status.azure).toEqual({ configured: true });
    expect(status.otlp).toEqual({ configured: true, temporality: 'delta' });
    expect(status.exportPaused).toBe(true);
    expect(status.consentAccepted).toBe(false);
    expect(status.destinations.map((d) => d.kind)).toEqual(['azure', 'otlp', 'framebriar']);
    expect(status.destinations[0].health.message).toBe('Export failed.');
    expect(status.lastError).toBe('Export failed.');
    expect('host' in status.destinations[0]).toBe(false);
  });

  it('redacts preview items and caps oversized previews by UTF-8 bytes with truncated flag', async () => {
    const host = createAnnexTelemetryParityHost(makeDeps());
    const reply = await host.readPreview(() => true);
    expect(reply.status).toBe(200);
    const json = JSON.stringify(reply.body);
    expect(json).not.toContain('https://secret.example');
    expect(json).not.toContain('/Users/alice');
    expect(json).not.toContain('FAKE_IKEY_PLACEHOLDER');

    const hugeItems: TelemetryPreviewItem[] = Array.from({ length: 300 }, (_, i) => ({
      signal: 'traces',
      destination: 'azure',
      name: `span.${i}`,
      time: 1700000000000 + i,
      attributes: {
        a: 'x'.repeat(220),
        b: 'y'.repeat(220),
        c: 'z'.repeat(220),
        d: 'w'.repeat(220),
        e: 'v'.repeat(220),
      },
    }));
    const cappedHost = createAnnexTelemetryParityHost(makeDeps({ getPreview: vi.fn(() => hugeItems) }));
    const cappedReply = await cappedHost.readPreview(() => true);
    expect(cappedReply.status).toBe(200);
    expect((cappedReply.body as { truncated?: boolean }).truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify((cappedReply.body as { items: unknown[] }).items), 'utf8')).toBeLessThanOrEqual(MAX_TELEMETRY_PREVIEW_BYTES);
  });

  it('enforces strict body keys and value validation across all write and backfill routes', async () => {
    const deps = makeDeps();
    const host = createAnnexTelemetryParityHost(deps);

    expect(await host.setFilter({ destination: 'azure', level: 'detailed', preset: 'user_activity' }, () => true)).toMatchObject({
      status: 200,
      committed: true,
      body: { ok: true },
    });
    expect(await host.setFilter({ destination: 'azure', level: 'detailed', preset: 'all', extra: true }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });
    expect(await host.setFilter({ destination: 'invalid', level: 'standard', preset: 'all' }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });

    expect(await host.setAdvanced({ sampleRate: 0.25 }, () => true)).toMatchObject({ status: 200, committed: true });
    expect(await host.setAdvanced({ otlpTemporality: 'delta' }, () => true)).toMatchObject({ status: 200, committed: true });
    expect(await host.setAdvanced({}, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.setAdvanced({ sampleRate: 0 }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.setAdvanced({ sampleRate: 1.5 }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.setAdvanced({ otlpTemporality: 'bad' }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });

    expect(await host.sendTest({ destination: 'azure' }, () => true)).toEqual({
      status: 200,
      body: { ok: true, latencyMs: 12, message: 'Accepted' },
      committed: true,
    });
    expect(await host.sendTest({ destination: 'azure', extra: 1 }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });

    for (const badReply of [
      await host.resetInstallId({ extra: true }, () => true),
      await host.clearOfflineQueue({ extra: true }, () => true),
      await host.deleteLocalData({ extra: true }, () => true),
      await host.resumeExport({ extra: true }, () => true),
      await host.cancelBackfill('azure', { extra: true }, () => true),
      await host.dismissBackfill('azure', { extra: true }, () => true),
    ]) {
      expect(badReply).toEqual({ status: 400, body: { error: 'invalid_body' } });
    }

    expect(await host.readBackfillOffer('..%2Fbad', () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.readBackfillStatus('unknown', () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.cancelBackfill('unknown', {}, () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.dismissBackfill('unknown', {}, () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });

    // Backfill status sanitizes unsafe reason text to 'unknown' while preserving safe reason codes.
    const unsafeStatusHost = createAnnexTelemetryParityHost(makeDeps({
      getBackfillStatus: vi.fn(() => ({ ...SAMPLE_BACKFILL_STATUS, reason: 'Error: /Users/alice/secret.jsonl failed' })),
    }));
    const statusReply = await unsafeStatusHost.readBackfillStatus('azure', () => true);
    expect(statusReply).toEqual({
      status: 200,
      body: { status: { ...SAMPLE_BACKFILL_STATUS, reason: 'unknown' } },
    });
  });

  it('preserves consent-off refusals on sendTest and no-op behavior on resumeExport without widening export', async () => {
    const consentOffDeps = makeDeps({
      sendTest: vi.fn(async () => ({ ok: false, message: 'Turn this destination on to send a test event.' })),
      resumeExport: vi.fn(async () => okAction({ ...SAMPLE_STATUS, exportPaused: false, enabled: false })),
    });
    const host = createAnnexTelemetryParityHost(consentOffDeps);

    const testReply = await host.sendTest({ destination: 'azure' }, () => true);
    expect(testReply).toEqual({
      status: 200,
      body: { ok: false, message: 'Turn this destination on to send a test event.' },
    });
    expect(testReply.committed).toBeUndefined();

    // Test failure messages with bare IP:port (ETIMEDOUT / ECONNRESET) collapse to "Export failed.".
    const failHost = createAnnexTelemetryParityHost(makeDeps({
      sendTest: vi.fn(async (_dest, precondition) => {
        precondition?.();
        return {
          ok: false,
          message: 'Export failed: connect ETIMEDOUT 192.0.2.1:4318',
        };
      }),
    }));
    const failReply = await failHost.sendTest({ destination: 'otlp' }, () => true);
    expect(failReply).toEqual({
      status: 200,
      body: { ok: false, message: 'Export failed.' },
      committed: true,
    });
    expect(JSON.stringify(failReply.body)).not.toContain('192.0.2.1');
    expect(JSON.stringify(failReply.body)).not.toContain('4318');

    // Known safe HTTP/errno plain-words messages pass through intact; free text collapses.
    expect(safeRemoteExportMessage('Rejected (HTTP 401). Check the headers.')).toBe('Rejected (HTTP 401). Check the headers.');
    expect(safeRemoteExportMessage('Rejected (HTTP 502).')).toBe('Rejected (HTTP 502).');
    expect(safeRemoteExportMessage('Connection refused. Is the collector running?')).toBe('Connection refused. Is the collector running?');
    expect(safeRemoteExportMessage('Export failed: read ECONNRESET 192.0.2.1:4318')).toBe('Export failed.');

    // sendTest: once the pre-send precondition passes, a later revocation returns 409 committed
    // even if the destination reported failure (data may have left the machine).
    let testAllowed = true;
    const revokedAfterFailedSendHost = createAnnexTelemetryParityHost(makeDeps({
      sendTest: vi.fn(async (_dest, precondition) => {
        precondition?.();
        testAllowed = false;
        return { ok: false, message: 'Export failed: connect ETIMEDOUT 192.0.2.1:4318' };
      }),
    }));
    expect(await revokedAfterFailedSendHost.sendTest({ destination: 'otlp' }, () => testAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });

    // sendTest: when refused before precondition (consent off / inactive), revocation returns 403.
    let consentOffAllowed = true;
    const revokedConsentOffHost = createAnnexTelemetryParityHost(makeDeps({
      sendTest: vi.fn(async () => {
        consentOffAllowed = false;
        return { ok: false, message: 'Turn this destination on to send a test event.' };
      }),
    }));
    expect(await revokedConsentOffHost.sendTest({ destination: 'otlp' }, () => consentOffAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });

    // No-op resume (not paused, so onCommitted never fires) reports 403 if revoked instead of 409 committed.
    let resumeAllowed = true;
    const noopResumeHost = createAnnexTelemetryParityHost(makeDeps({
      resumeExport: vi.fn(async () => {
        resumeAllowed = false;
        return okAction({ ...SAMPLE_STATUS, exportPaused: false });
      }),
    }));
    expect(await noopResumeHost.resumeExport({}, () => resumeAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
  });

  it('enforces pre-write, mid-await commit-precondition, and post-commit 409 revocation across telemetry writes', async () => {
    // 1. Pre-write revocation -> 403, zero write, zero broadcast.
    const blockedDeps = makeDeps();
    const blockedHost = createAnnexTelemetryParityHost(blockedDeps);
    expect(await blockedHost.setFilter({ destination: 'azure', level: 'errors', preset: 'all' }, () => false)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(blockedDeps.setFilter).not.toHaveBeenCalled();
    expect(blockedDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    // 2. Mid-await revocation caught by commit precondition -> 403, zero commit, zero broadcast.
    let midAllowed = true;
    let committed = false;
    const midDeps = makeDeps({
      setFilter: vi.fn(async (_d, _l, _p, precondition) => {
        await Promise.resolve();
        midAllowed = false;
        precondition?.check();
        committed = true;
        return okAction();
      }),
      resumeExport: vi.fn(async (preconditions) => {
        await Promise.resolve();
        midAllowed = false;
        preconditions?.optIn.check();
        preconditions?.onCommitted?.();
        return okAction();
      }),
      sendTest: vi.fn(async (_d, precondition) => {
        await Promise.resolve();
        midAllowed = false;
        precondition?.();
        return { ok: true, message: 'Accepted' };
      }),
    });
    const midHost = createAnnexTelemetryParityHost(midDeps);
    expect(await midHost.setFilter({ destination: 'azure', level: 'errors', preset: 'all' }, () => midAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(committed).toBe(false);
    expect(midDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    midAllowed = true;
    expect(await midHost.resumeExport({}, () => midAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(midDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    midAllowed = true;
    expect(await midHost.sendTest({ destination: 'azure' }, () => midAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });

    // 3. Post-commit revocation -> finishes broadcastSnapshotRefresh and returns 409 committed.
    let postAllowed = true;
    const postDeps = makeDeps({
      deleteLocalData: vi.fn(async (precondition) => {
        precondition?.check();
        precondition?.atomicCommitted?.('{}');
        postAllowed = false;
        return okAction();
      }),
    });
    const postHost = createAnnexTelemetryParityHost(postDeps);
    expect(await postHost.deleteLocalData({}, () => postAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(postDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);
  });

  it('redactTelemetryText strips URLs, paths, and connection string parameters cleanly', () => {
    const out = redactTelemetryText('Failed https://collector.example:4318/v1/logs InstrumentationKey=abc123 /Users/bob/app.log');
    expect(out).not.toContain('collector.example');
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('/Users/bob');
  });

  it('extractAzureConnectionStringHost lets the last IngestionEndpoint win, matching parseConnectionString', () => {
    const cs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://first.applicationinsights.azure.com/;IngestionEndpoint=https://last.applicationinsights.azure.com/';
    expect(extractAzureConnectionStringHost(cs)).toBe('last.applicationinsights.azure.com');
  });

  it('stores and clears Azure and OTLP credentials without echoing secrets, endpoints, hosts, or header names', async () => {
    const placeholderCs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://example.applicationinsights.azure.com/';
    const placeholderEndpoint = 'https://collector.example.test:4318/otlp';
    const placeholderHeaderValue = 'PLACEHOLDER_OTLP_HEADER_VAL';
    const deps = makeDeps();
    const host = createAnnexTelemetryParityHost(deps);

    const azureSave = await host.saveAzure({ connectionString: placeholderCs }, () => true);
    expect(azureSave.status).toBe(200);
    expect(azureSave.committed).toBe(true);
    const azureJson = JSON.stringify(azureSave.body);
    expect(azureJson).not.toContain('00000000-0000-4000-8000-000000000000');
    expect(azureJson).not.toContain('example.applicationinsights.azure.com');
    expect(azureJson).not.toContain('dc.services.visualstudio.com');
    expect(azureJson).not.toContain('ikeyLast4');
    expect((azureSave.body as { ok: true; status: { azure: unknown } }).status.azure).toEqual({ configured: true });

    const otlpSave = await host.saveOtlp(
      {
        endpoint: placeholderEndpoint,
        headers: [{ name: 'x-placeholder-auth', value: placeholderHeaderValue }],
        ack: { host: 'collector.example.test:4318', weakStorage: true },
      },
      () => true,
    );
    expect(otlpSave.status).toBe(200);
    expect(otlpSave.committed).toBe(true);
    const otlpJson = JSON.stringify(otlpSave.body);
    expect(otlpJson).not.toContain(placeholderEndpoint);
    expect(otlpJson).not.toContain('collector.example.test');
    expect(otlpJson).not.toContain('x-placeholder-auth');
    expect(otlpJson).not.toContain(placeholderHeaderValue);
    expect(otlpJson).not.toContain('last4');
    expect((otlpSave.body as { ok: true; status: { otlp: unknown } }).status.otlp).toEqual({ configured: true, temporality: 'delta' });

    // needs_confirmation never echoes host, hosts, or followHost.
    const confirmHost = createAnnexTelemetryParityHost(makeDeps({
      saveOtlp: vi.fn(async () => ({
        ok: false as const,
        reason: 'needs_confirmation' as const,
        needs: ['destination' as const],
        host: 'collector.example.test:4318',
        hosts: ['collector.example.test:4318'],
        status: SAMPLE_STATUS,
      })),
    }));
    const confirmReply = await confirmHost.saveOtlp(
      { endpoint: placeholderEndpoint, headers: [] },
      () => true,
    );
    expect(confirmReply.status).toBe(200);
    expect(confirmReply.committed).toBeUndefined();
    const confirmBody = confirmReply.body as Record<string, unknown>;
    expect(confirmBody).toMatchObject({ ok: false, reason: 'needs_confirmation', needs: ['destination'] });
    expect('host' in confirmBody).toBe(false);
    expect('hosts' in confirmBody).toBe(false);
    expect('followHost' in confirmBody).toBe(false);
    expect(JSON.stringify(confirmBody)).not.toContain('collector.example.test');

    // Dynamic local header-name error messages collapse to static allowlisted strings (never echoing input).
    const badHeaderHost = createAnnexTelemetryParityHost(makeDeps({
      saveOtlp: vi.fn(async () => ({
        ok: false as const,
        reason: 'invalid_header_name',
        message: '"SECRET_TYPED_INTO_NAME" is not a valid header name.',
        status: SAMPLE_STATUS,
      })),
    }));
    const badHeaderReply = await badHeaderHost.saveOtlp(
      { endpoint: placeholderEndpoint, headers: [{ name: 'SECRET_TYPED_INTO_NAME', value: 'v' }] },
      () => true,
    );
    expect(badHeaderReply.status).toBe(200);
    expect(JSON.stringify(badHeaderReply.body)).not.toContain('SECRET_TYPED_INTO_NAME');
    expect((badHeaderReply.body as { message: string }).message).toBe('A header name is not a valid HTTP token.');

    // Clear routes succeed with empty bodies and presence-only status.
    const azureClear = await host.clearAzure({}, () => true);
    expect(azureClear).toMatchObject({ status: 200, committed: true, body: { ok: true } });
    const otlpClear = await host.clearOtlp({}, () => true);
    expect(otlpClear).toMatchObject({ status: 200, committed: true, body: { ok: true } });

    // Strict body validation: reject extra keys, missing header value (prevents header-name existence oracle), oversized UTF-8.
    expect(await host.saveAzure({ connectionString: placeholderCs, extra: 1 }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.saveAzure({ connectionString: '   ' }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.saveAzure({ connectionString: 'a'.repeat(4097) }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.saveOtlp({ endpoint: placeholderEndpoint, headers: [{ name: 'x-api-key' }] }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.saveOtlp({ endpoint: placeholderEndpoint, headers: [], ack: { consent: true } }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.clearAzure({ extra: true }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.clearOtlp({ extra: true }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });

  it('enforces pre-commit 403 and post-commit 409 revocation on credential saves, clears, and backfill start', async () => {
    const placeholderCs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://example.applicationinsights.azure.com/';
    const activeStatus: TelemetryStatus = {
      ...SAMPLE_STATUS,
      exportPaused: false,
      consentAccepted: true,
      enabled: true,
      running: true,
      destinations: SAMPLE_STATUS.destinations.map((d) => (d.id === 'azure' ? { ...d, enabled: true, active: true } : d)),
    };

    // Mid-await pre-commit revocation -> 403, zero broadcast.
    let allowed = true;
    const preDeps = makeDeps({
      getStatus: vi.fn(async () => activeStatus),
      saveAzure: vi.fn(async (_cs, _ack, preconditions) => {
        await Promise.resolve();
        allowed = false;
        preconditions?.secret.check();
        return okAction(activeStatus);
      }),
      startBackfill: vi.fn(async (_dest, _range, precondition) => {
        await Promise.resolve();
        allowed = false;
        precondition?.check();
        return { ok: true };
      }),
    });
    const preHost = createAnnexTelemetryParityHost(preDeps);
    expect(await preHost.saveAzure({ connectionString: placeholderCs }, () => allowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(preDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    allowed = true;
    expect(await preHost.startBackfill('azure', { range: 7 }, () => allowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });

    // Post-commit revocation -> finishes follow-through and returns 409 { committed: true }.
    let postAllowed = true;
    let settingsFollowThroughRan = false;
    const postDeps = makeDeps({
      getStatus: vi.fn(async () => activeStatus),
      saveOtlp: vi.fn(async (_input, _ack, preconditions) => {
        preconditions?.secret.check();
        preconditions?.secret.committed?.();
        postAllowed = false;
        // Post-commit settings follow-through must not abort once secret committed.
        preconditions?.settings.check();
        settingsFollowThroughRan = true;
        return okAction(activeStatus);
      }),
      startBackfill: vi.fn(async (_dest, _range, precondition) => {
        precondition?.check();
        precondition?.committed?.();
        postAllowed = false;
        return { ok: true };
      }),
    });
    const postHost = createAnnexTelemetryParityHost(postDeps);
    expect(await postHost.saveOtlp({ endpoint: 'https://collector.example.test', headers: [] }, () => postAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(settingsFollowThroughRan).toBe(true);
    expect(postDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    postAllowed = true;
    expect(await postHost.startBackfill('azure', { range: 'all' }, () => postAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
  });

  it('enforces local consent, active destination, and strict range validation on backfill-start', async () => {
    const startMock = vi.fn(async () => ({ ok: true }));
    // Unconsented / paused / inactive -> returns { ok: false, reason: 'no_offer' } without invoking backfill.startBackfill.
    const gatedHost = createAnnexTelemetryParityHost(makeDeps({ startBackfill: startMock }));
    expect(await gatedHost.startBackfill('azure', { range: 7 }, () => true)).toEqual({
      status: 200,
      body: { ok: false, reason: 'no_offer' },
    });
    expect(startMock).not.toHaveBeenCalled();

    // Framebriar is never offered.
    expect(await gatedHost.startBackfill('framebriar', { range: 7 }, () => true)).toEqual({
      status: 200,
      body: { ok: false, reason: 'no_offer' },
    });

    // Invalid destination or range -> 400.
    expect(await gatedHost.startBackfill('bad-dest', { range: 7 }, () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await gatedHost.startBackfill('azure', { range: 99 }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await gatedHost.startBackfill('azure', { range: 7, extra: true }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });

    // Active consented destination -> delegates to startBackfill and preserves safe reason codes.
    const activeStatus: TelemetryStatus = {
      ...SAMPLE_STATUS,
      exportPaused: false,
      consentAccepted: true,
      enabled: true,
      running: true,
      destinations: SAMPLE_STATUS.destinations.map((d) => (d.id === 'otlp' ? { ...d, enabled: true, active: true } : d)),
    };
    const activeHost = createAnnexTelemetryParityHost(makeDeps({
      getStatus: vi.fn(async () => activeStatus),
      startBackfill: vi.fn(async () => ({ ok: false, reason: 'not_reachable' })),
    }));
    expect(await activeHost.startBackfill('otlp', { range: 30 }, () => true)).toEqual({
      status: 200,
      body: { ok: false, reason: 'not_reachable' },
    });
  });
});

describe('annex-telemetry-parity: every route', () => {
  type Host = ReturnType<typeof createAnnexTelemetryParityHost>;
  type Ask = (host: Host, authorized: () => boolean, destination?: string) => Promise<{ status: number; body: unknown }>;
  type Route = [string, keyof AnnexTelemetryParityDeps, Ask];
  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
  const MADE = { status: 409, body: { error: 'authorization_revoked_after_commit', committed: true }, committed: true };
  const refused = (error: string) => ({ status: 400, body: { error } });
  const yes = () => true;
  const READY: TelemetryStatus = { ...SAMPLE_STATUS, consentAccepted: true, exportPaused: false, destinations: SAMPLE_STATUS.destinations.map((d) => ({ ...d, enabled: true, active: true })) };
  const ready = (overrides: Partial<AnnexTelemetryParityDeps> = {}) => makeDeps({ getStatus: vi.fn(async () => READY), ...overrides });

  const READS: Route[] = [
    ['readStatus', 'getStatus', (h, ok) => h.readStatus(ok)],
    ['readPreview', 'getPreview', (h, ok) => h.readPreview(ok)],
    ['readBackfillOffer', 'getBackfillOffer', (h, ok, to = 'azure') => h.readBackfillOffer(to, ok)],
    ['readBackfillStatus', 'getBackfillStatus', (h, ok, to = 'azure') => h.readBackfillStatus(to, ok)],
  ];
  const SETTINGS: Route[] = [
    ['saveAzure', 'saveAzure', (h, ok) => h.saveAzure({ connectionString: 'c' }, ok)],
    ['clearAzure', 'clearAzure', (h, ok) => h.clearAzure({}, ok)],
    ['saveOtlp', 'saveOtlp', (h, ok) => h.saveOtlp({ endpoint: 'e', headers: [] }, ok)],
    ['clearOtlp', 'clearOtlp', (h, ok) => h.clearOtlp(undefined, ok)],
    ['setFilter', 'setFilter', (h, ok) => h.setFilter({ destination: 'azure', level: 'standard', preset: 'all' }, ok)],
    ['setAdvanced', 'setAdvanced', (h, ok) => h.setAdvanced({ sampleRate: 0.5 }, ok)],
    ['resetInstallId', 'resetInstallId', (h, ok) => h.resetInstallId({}, ok)],
    ['clearOfflineQueue', 'clearOfflineQueue', (h, ok) => h.clearOfflineQueue({}, ok)],
    ['deleteLocalData', 'deleteLocalData', (h, ok) => h.deleteLocalData({}, ok)],
    ['resumeExport', 'resumeExport', (h, ok) => h.resumeExport({}, ok)],
  ];
  /** Changes no other computer has to be shown. */
  const QUIET: Route[] = [
    ['sendTest', 'sendTest', (h, ok) => h.sendTest({ destination: 'azure' }, ok)],
    ['startBackfill', 'startBackfill', (h, ok, to = 'azure') => h.startBackfill(to, { range: 'all' }, ok)],
    ['cancelBackfill', 'cancelBackfill', (h, ok, to = 'azure') => h.cancelBackfill(to, {}, ok)],
    ['dismissBackfill', 'dismissBackfill', (h, ok, to = 'azure') => h.dismissBackfill(to, {}, ok)],
  ];
  const isSettings = (name: string) => SETTINGS.some(([route]) => route === name);

  /** What the route handed its service to check access with, and to say that something is saved. */
  function guardsOf(args: unknown[]): { checks: Array<() => unknown>; saved: Array<() => void> } {
    const checks: Array<() => unknown> = [];
    const saved: Array<() => void> = [];
    const look = (value: unknown): void => {
      for (const [name, part] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        if (typeof part === 'function' && name !== 'isPreconditionError') (['check', 'prepare'].includes(name) ? checks : saved).push(part as () => void);
        else if (part && typeof part === 'object') look(part);
      }
    };
    for (const arg of args) if (typeof arg === 'function') checks.push(arg as () => unknown); else if (arg && typeof arg === 'object') look(arg);
    return { checks, saved };
  }

  it.each(READS)('%s says nothing once access has ended', async (_name, service, ask) => {
    const paired = makeDeps();
    expect((await ask(createAnnexTelemetryParityHost(paired), yes)).status).toBe(200);
    expect(paired[service]).toHaveBeenCalledTimes(1);
    const never = makeDeps();
    expect(await ask(createAnnexTelemetryParityHost(never), () => false)).toEqual(REVOKED);
    expect(never[service]).not.toHaveBeenCalled();
    for (const fails of [false, true]) {
      let still = true;
      const host = createAnnexTelemetryParityHost(makeDeps({ [service]: vi.fn(async () => { still = false; if (fails) throw new Error('/private/path'); return null; }) }));
      expect(await ask(host, () => still)).toEqual(REVOKED);
    }
  });

  it.each([...SETTINGS, ...QUIET])('%s lets its service change nothing once access has ended', async (_name, service, ask) => {
    const never = ready();
    expect(await ask(createAnnexTelemetryParityHost(never), () => false)).toEqual(REVOKED);
    expect(never[service]).not.toHaveBeenCalled();
    let handed: unknown[] = [];
    await ask(createAnnexTelemetryParityHost(ready({ [service]: vi.fn(async (...args: unknown[]) => { handed = args; return { ok: false, reason: 'x', status: READY }; }) })), yes);
    const count = guardsOf(handed).checks.length;
    expect(count).toBeGreaterThan(0);
    for (let at = 0; at < count; at++) {
      let still = true;
      const changed = vi.fn();
      const deps = ready({ [service]: vi.fn(async (...args: unknown[]) => { still = false; await guardsOf(args).checks[at](); changed(); }) });
      expect(await ask(createAnnexTelemetryParityHost(deps), () => still)).toEqual(REVOKED);
      expect(changed).not.toHaveBeenCalled();
      expect(deps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
    }
  });

  it.each([...SETTINGS, ...QUIET])('%s says it was made when access ends after that, also when the rest fails', async (name, service, ask) => {
    for (const fails of [false, true]) {
      let still = true;
      const deps = ready({ [service]: vi.fn(async (...args: unknown[]) => {
        const { checks, saved } = guardsOf(args);
        for (const check of checks) await check();
        for (const save of saved) save();
        still = false;
        if (fails) throw new Error('/private/path');
        return { ok: true, status: READY };
      }) });
      // These two hand over nothing to say it with: only their success tells.
      const knows = !fails || !['clearOfflineQueue', 'cancelBackfill', 'dismissBackfill'].includes(name);
      expect(await ask(createAnnexTelemetryParityHost(deps), () => still)).toEqual(knows ? MADE : REVOKED);
      expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(knows && isSettings(name) ? 1 : 0);
    }
  });

  it.each(SETTINGS)('%s shows a change that was saved before the rest failed, and throws the failure on', async (name, service, ask) => {
    const deps = ready({ [service]: vi.fn(async (...args: unknown[]) => { for (const save of guardsOf(args).saved) save(); throw new Error('EIO'); }) });
    await expect(ask(createAnnexTelemetryParityHost(deps), yes)).rejects.toThrow('EIO');
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(name === 'clearOfflineQueue' ? 0 : 1);
  });

  it.each(SETTINGS)('%s does not claim a change when it was refused', async (_name, service, ask) => {
    const deps = ready({ [service]: vi.fn(async () => ({ ok: false, reason: 'no_destination', message: 'No destination is configured.', status: READY })) });
    const reply = await ask(createAnnexTelemetryParityHost(deps), yes);
    expect(reply).toMatchObject({ status: 200, body: { ok: false, reason: 'no_destination' } });
    expect(reply).not.toHaveProperty('committed');
    expect(deps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });

  it.each(['saveAzure', 'clearAzure', 'saveOtlp', 'clearOtlp'])('%s finishes saving a secret and its settings once one of them is saved', async (name) => {
    const [, service, ask] = SETTINGS.find(([route]) => route === name)!;
    for (const first of ['secret', 'settings'] as const) {
      let still = true;
      const finished = vi.fn();
      const deps = ready({ [service]: vi.fn(async (...args: unknown[]) => {
        const guards = args.at(-1) as { secret: { check: () => void; committed: () => void }; settings: { check: () => void; prepare: () => Promise<void>; atomicCommitted: (raw: string) => void } };
        guards[first].check();
        if (first === 'secret') guards.secret.committed(); else guards.settings.atomicCommitted('{}');
        still = false;
        guards.secret.check();
        await guards.settings.prepare();
        guards.settings.check();
        finished();
        return { ok: true, status: READY };
      }) });
      expect(await ask(createAnnexTelemetryParityHost(deps), () => still)).toEqual(MADE);
      expect(finished).toHaveBeenCalledTimes(1);
    }
  });

  it('resumes export that was not paused without claiming a change, and knows its own refusal', async () => {
    let still = true;
    const deps = ready({ resumeExport: vi.fn(async (preconditions) => {
      expect(preconditions?.isPreconditionError(new Error('authorization_revoked'))).toBe(false);
      try { still = false; preconditions?.optIn.check(); } catch (error) {
        expect(preconditions?.isPreconditionError(error)).toBe(true);
        still = true;
      }
      return { ok: true as const, status: READY };
    }) });
    const reply = await createAnnexTelemetryParityHost(deps).resumeExport({}, () => still);
    expect(reply).toMatchObject({ status: 200, body: { ok: true } });
    expect(reply).not.toHaveProperty('committed');
    expect(deps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });

  it('refuses a destination it does not know, and a body it cannot read, before asking anything', async () => {
    const deps = ready();
    const host = createAnnexTelemetryParityHost(deps);
    for (const [name, , ask] of [...READS, ...QUIET]) {
      if (name.includes('Backfill')) for (const to of ['..', '%E0%A4%A', '', 'toString']) expect(await ask(host, yes, to)).toEqual(refused('invalid_id'));
    }
    const azure = { connectionString: 'c' };
    for (const body of [null, {}, { connectionString: ' ' }, { connectionString: 5 }, { ...azure, x: 1 }, { ...azure, ack: null }, { ...azure, ack: { host: '' } }, { ...azure, ack: { host: 5 } }, { ...azure, ack: { weakStorage: 'yes' } }, { ...azure, ack: { x: 1 } }, { connectionString: 'é'.repeat(MAX_AZURE_CONNECTION_STRING_BYTES / 2 + 1) }]) {
      expect(await host.saveAzure(body, yes)).toEqual(refused('invalid_body'));
    }
    const otlp = { endpoint: 'e', headers: [] as unknown[] };
    for (const body of [null, { endpoint: 'e' }, { ...otlp, endpoint: '' }, { ...otlp, headers: {} }, { ...otlp, headers: Array(200).fill({ name: 'n', value: 'v' }) }, { ...otlp, headers: [null] }, { ...otlp, headers: [{ name: 'n' }] }, { ...otlp, headers: [{ name: 'n', value: 'v', x: 1 }] }, { ...otlp, headers: [{ name: 'n'.repeat(20_000), value: 'v' }] }, { ...otlp, headers: [{ name: 'n', value: 'é'.repeat(20_000) }] }, { ...otlp, ack: 1 }]) {
      expect(await host.saveOtlp(body, yes)).toEqual(refused('invalid_body'));
    }
    const filter = { destination: 'azure', level: 'standard', preset: 'all' };
    for (const body of [{ ...filter, destination: 'x' }, { ...filter, level: 'x' }, { ...filter, preset: 5 }, { ...filter, x: 1 }, {}]) expect(await host.setFilter(body, yes)).toEqual(refused('invalid_body'));
    for (const body of [{}, { sampleRate: 0 }, { sampleRate: 1.01 }, { sampleRate: NaN }, { sampleRate: '1' }, { otlpTemporality: 'x' }, { otlpTemporality: null }, { sampleRate: 1, x: 1 }]) expect(await host.setAdvanced(body, yes)).toEqual(refused('invalid_body'));
    for (const body of [{}, { destination: 'x' }, { destination: 'azure', x: 1 }]) expect(await host.sendTest(body, yes)).toEqual(refused('invalid_body'));
    for (const body of [{}, { range: 'x' }, { range: 'all', x: 1 }]) expect(await host.startBackfill('azure', body, yes)).toEqual(refused('invalid_body'));
    for (const route of ['clearAzure', 'clearOtlp', 'resetInstallId', 'clearOfflineQueue', 'deleteLocalData', 'resumeExport'] as const) expect(await host[route]({ x: 1 }, yes)).toEqual(refused('invalid_body'));
    for (const route of ['cancelBackfill', 'dismissBackfill'] as const) expect(await host[route]('azure', { x: 1 }, yes)).toEqual(refused('invalid_body'));
    for (const service of Object.values(deps)) expect(service).not.toHaveBeenCalled();
  });

  it('hands on what it was given', async () => {
    const deps = ready();
    const host = createAnnexTelemetryParityHost(deps);
    await host.saveAzure({ connectionString: ' c ', ack: { host: 'h', weakStorage: false } }, yes);
    expect(vi.mocked(deps.saveAzure).mock.calls[0].slice(0, 2)).toEqual([' c ', { host: 'h', weakStorage: false }]);
    await host.saveOtlp({ endpoint: 'e', headers: [{ name: '', value: '' }], ack: {} }, yes);
    expect(vi.mocked(deps.saveOtlp).mock.calls[0].slice(0, 2)).toEqual([{ endpoint: 'e', headers: [{ name: '', value: '' }] }, {}]);
    await host.setAdvanced({ sampleRate: 1, otlpTemporality: 'delta' }, yes);
    expect(vi.mocked(deps.setAdvanced).mock.calls[0][0]).toEqual({ sampleRate: 1, otlpTemporality: 'delta' });
    await host.setAdvanced({ otlpTemporality: 'cumulative' }, yes);
    expect(vi.mocked(deps.setAdvanced).mock.calls[1][0]).toEqual({ otlpTemporality: 'cumulative' });
  });

  it('starts no backfill where history was not offered, and names only reasons it knows', async () => {
    const off = async (status: TelemetryStatus, to = 'azure') => {
      const deps = makeDeps({ getStatus: vi.fn(async () => status) });
      expect(await createAnnexTelemetryParityHost(deps).startBackfill(to, { range: 'all' }, yes)).toEqual({ status: 200, body: { ok: false, reason: 'no_offer' } });
      expect(deps.startBackfill).not.toHaveBeenCalled();
    };
    const but = (part: object) => ({ ...READY, destinations: READY.destinations.map((d) => ({ ...d, ...part })) });
    for (const status of [{ ...READY, consentAccepted: false }, { ...READY, exportPaused: true }, { ...READY, destinations: [] }, but({ enabled: false }), but({ active: false })]) await off(status);
    await off(READY, 'framebriar');
    for (const [reason, told] of [['already_running', 'already_running'], ['connect ETIMEDOUT 192.0.2.1', 'unknown'], [undefined, 'unknown']]) {
      const host = createAnnexTelemetryParityHost(ready({ startBackfill: vi.fn(async () => ({ ok: false, reason })) }));
      expect(await host.startBackfill('azure', { range: 'all' }, yes)).toEqual({ status: 200, body: { ok: false, reason: told } });
    }
  });

  it('counts what a service only reports as done, or says is saved, as made', async () => {
    const started = createAnnexTelemetryParityHost(ready({ startBackfill: vi.fn(async () => ({ ok: true })) }));
    expect(await started.startBackfill('azure', { range: 'all' }, yes)).toEqual({ status: 200, body: { ok: true }, committed: true });
    const resumed = createAnnexTelemetryParityHost(ready({ resumeExport: vi.fn(async (preconditions) => { preconditions?.onCommitted?.(); return { ok: true as const, status: READY }; }) }));
    expect(await resumed.resumeExport({}, yes)).toMatchObject({ status: 200, committed: true });
  });

  it('does not start a backfill when access ends while it looks at the status', async () => {
    let still = true;
    const deps = ready({ getStatus: vi.fn(async () => { still = false; return { ...READY, consentAccepted: false }; }) });
    expect(await createAnnexTelemetryParityHost(deps).startBackfill('azure', { range: 'all' }, () => still)).toEqual(REVOKED);
    still = true;
    const failing = ready({ getStatus: vi.fn(async () => { still = false; throw new Error('EIO'); }) });
    expect(await createAnnexTelemetryParityHost(failing).startBackfill('azure', { range: 'all' }, () => still)).toEqual(REVOKED);
  });

  it('says which confirmations a save still needs', async () => {
    const needs = vi.fn(async () => ({ ok: false as const, needs: ['consent' as const, 'other' as never], host: 'dc.example', status: READY }));
    const host = createAnnexTelemetryParityHost(ready({ saveAzure: needs as never, saveOtlp: needs as never }));
    for (const reply of [await host.saveAzure({ connectionString: 'c' }, yes), await host.saveOtlp({ endpoint: 'e', headers: [] }, yes)]) {
      expect(reply).toMatchObject({ status: 200, body: { ok: false, reason: 'needs_confirmation', needs: ['consent'] } });
      expect(JSON.stringify(reply)).not.toContain('dc.example');
    }
  });

  it('previews at most 200 items, without any it cannot read', async () => {
    const item: TelemetryPreviewItem = { signal: 'logs', name: 'n', time: 1, attributes: {} };
    const read = async (items: unknown[]) => (await createAnnexTelemetryParityHost(makeDeps({ getPreview: vi.fn(() => items as TelemetryPreviewItem[]) })).readPreview(yes)).body as { items: unknown[]; truncated?: boolean };
    expect(await read([null, item, { ...item, signal: 'x' }])).toEqual({ items: [item] });
    const cut = await read(Array(201).fill(item));
    expect([cut.items.length, cut.truncated]).toEqual([200, true]);
  });

  it('counts a test event as sent from right before it goes out', async () => {
    const report = { ok: false, message: 'Export failed.' };
    const sent = createAnnexTelemetryParityHost(makeDeps({ sendTest: vi.fn(async (_to, check) => { check?.(); return report; }) }));
    expect(await sent.sendTest({ destination: 'azure' }, yes)).toEqual({ status: 200, body: report, committed: true });
    const accepted = createAnnexTelemetryParityHost(makeDeps({ sendTest: vi.fn(async () => ({ ok: true, message: 'Accepted' })) }));
    expect(await accepted.sendTest({ destination: 'azure' }, yes)).toMatchObject({ committed: true });
    const unsent = createAnnexTelemetryParityHost(makeDeps({ sendTest: vi.fn(async () => report) }));
    expect(await unsent.sendTest({ destination: 'azure' }, yes)).toEqual({ status: 200, body: report });
  });
});
