import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExportResultCode } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { ATTR, type EventName, type TelemetryLevel } from '../../shared/telemetry/attributes';
import { TELEMETRY_DESTINATION_KINDS, TELEMETRY_FILTER_PRESETS } from '../../shared/telemetry/settings-types';
import { abortPending, beginPending, setLocalSink, setRuntime, tel } from './facade';
import { compileFilter } from './filters';
import { createLocalRecorder, type LocalRecorder, type LocalRecorderOptions } from './local-recorder';
import { convertRecordLines } from './replay';
import { startSdk } from './sdk';
import { createScrubber } from './scrubber';
import type { SdkDestination } from './destinations/types';
import type { EventOptions, TelemetryRuntime } from './types';

const scrub = createScrubber({ homeDir: '/synthetic/home' });
const resource = resourceFromAttributes({ 'service.name': 'clubhouse' });
const eventNames: EventName[] = [
  'clubhouse.helper.decision', 'clubhouse.helper.forecast', 'clubhouse.helper.decision.candidate',
  'clubhouse.helper.spawn_result', 'clubhouse.helper.reuse', 'clubhouse.helper.usage.sample',
  'clubhouse.helper.outcome', 'clubhouse.helper_quota.sample', 'clubhouse.agent.auto_routed', 'clubhouse.ui.feature_used',
];
const line = (extra: Record<string, unknown> = {}) => JSON.stringify({
  t: 'event', ts: '2026-11-01T10:00:01.000Z', name: 'clubhouse.ui.feature_used', attrs: {}, ...extra,
});
const convert = (lines: string[]) => convertRecordLines(lines, { resource: () => resource, scrub, temporality: 'delta' });
const recorders: LocalRecorder[] = [];
let runtime: TelemetryRuntime | undefined;

function recorder(extra: Partial<LocalRecorderOptions> = {}) {
  const files = new Map<string, string>();
  const append = (file: string, data: string) => { files.set(file, (files.get(file) ?? '') + data); };
  const rec = createLocalRecorder({
    dir: '/synthetic/telemetry', fileBase: '2026-11-01T10-00-00.000', level: 'detailed',
    hashSalt: Buffer.alloc(32, 3), scrub,
    session: { appVersion: '1.0.0', platform: 'darwin', arch: 'arm64', uiChrome: 'v2' },
    flushIntervalMs: 60_000, metricIntervalMs: 60_000,
    mkdir: async () => {}, mkdirSync: () => {},
    appendFile: async (file, data) => append(file, data), appendFileSync: append,
    unlink: async (file) => { files.delete(file); }, ...extra,
  });
  recorders.push(rec);
  return { rec, lines: () => [...files.values()].flatMap((text) => text.split('\n').filter(Boolean)) };
}

function start(destinations: SdkDestination[]) {
  runtime = startSdk({
    level: 'detailed', sampleRate: 1, resourceAttributes: { 'service.name': 'clubhouse' },
    hashSalt: Buffer.alloc(32, 3), scrub, destinations,
    metricExportIntervalMs: 60_000, batchDelayMs: 60_000,
  });
  return runtime;
}

afterEach(async () => {
  setRuntime(null);
  setLocalSink(null);
  abortPending();
  for (const rec of recorders.splice(0)) await rec.stop();
  await runtime?.shutdown(1000);
  runtime = undefined;
});

describe('event export policy', () => {
  it('withholds legacy unmarked event instances for every local producer name', () => {
    for (const name of eventNames) {
      const result = convert([line({ name })]);
      expect(result.logs.length, name).toBe(0);
      expect(result.skipped).toBe(1);
    }
  });

  it.each([undefined, null, true, false, 0, 1, '', 'unknown', 'EXPORTABLE', [], {}, { policy: 'exportable' }])(
    'withholds unknown or malformed recorded policy %j', (exportPolicy) => {
      const result = convert([line({ exportPolicy })]);
      expect(result.logs.length).toBe(0);
      expect(result.skipped).toBe(1);
    },
  );

  it('requires explicit exportable policy in a v5 run', () => {
    const session = JSON.stringify({ t: 'session', v: 5, scope: 'clubhouse', temporality: 'delta' });
    const result = convert([
      session, line({ exportPolicy: 'exportable' }), line(),
      line({ exportPolicy: 'local-only' }), line({ exportPolicy: 'unknown' }),
    ]);
    expect(result.logs.length).toBe(1);
    expect(result.skipped).toBe(3);
  });

  it('keeps instance policy through sync/async recording and reload, with an allowed control of the same name', async () => {
    for (const sync of [false, true]) {
      const h = recorder();
      h.rec.event('clubhouse.ui.feature_used', [], { localOnly: true });
      h.rec.event('clubhouse.ui.feature_used', []);
      if (sync) h.rec.flushSync(); else await h.rec.flushQueued();
      await h.rec.stop();
      const saved = h.lines();
      const events = saved.map((text) => JSON.parse(text) as Record<string, unknown>).filter((r) => r.t === 'event');
      expect(events.map((r) => r.exportPolicy)).toEqual(['local-only', 'exportable']);
      // A fresh conversion uses only the saved bytes, with no producer or recorder state.
      for (let reload = 0; reload < 2; reload++) {
        const result = convert([...saved]);
        expect(result.logs.length).toBe(1);
        expect(result.skipped).toBe(1);
        expect(result.logs[0].attributes).not.toHaveProperty('exportPolicy');
      }
    }
  });

  for (const kind of TELEMETRY_DESTINATION_KINDS) {
    for (const level of ['errors', 'standard', 'detailed'] as TelemetryLevel[]) {
      for (const preset of TELEMETRY_FILTER_PRESETS) {
        it(`applies instance policy before ${kind} ${level} ${preset} live and history filters`, async () => {
          const logs = new InMemoryLogRecordExporter();
          const r = start([{
            id: kind, kind, filter: { level, preset }, exporters: {
              spanExporter: new InMemorySpanExporter(), logExporter: logs,
              metricExporter: new InMemoryMetricExporter(AggregationTemporality.DELTA),
            },
          }]);
          const h = recorder();
          setLocalSink(h.rec);
          beginPending();
          tel.event('clubhouse.ui.feature_used', [], { localOnly: true });
          setRuntime(r);
          for (const name of eventNames) tel.event(name, [], { localOnly: true });
          // The direct runtime entry point must obey the same policy as the facade.
          r.event('clubhouse.ui.feature_used', [], { localOnly: true });
          tel.event('clubhouse.ui.feature_used');
          await r.forceFlush(1000);
          const allowed = level === 'errors' ? 0 : 1;
          expect(logs.getFinishedLogRecords().length).toBe(allowed);
          await h.rec.stop();
          const saved = h.lines();
          const converted = convert(saved);
          const filter = compileFilter({ level, preset }, kind);
          const eligible = converted.logs.filter((l) => filter.log({ name: String(l.eventName), attributes: l.attributes }));
          expect(eligible.length).toBe(allowed);
          expect(converted.skipped).toBe(eventNames.length + 1);
          const report = await r.replay!(kind, saved);
          expect(report.ok).toBe(kind !== 'framebriar');
          expect(logs.getFinishedLogRecords().length).toBe(allowed * (kind === 'framebriar' ? 1 : 2));
        });
      }
    }
  }

  it('refuses malformed live options and keeps local policy when local writes fail', async () => {
    const logs = new InMemoryLogRecordExporter();
    const r = start([{
      id: 'otlp', kind: 'otlp', filter: { level: 'standard', preset: 'all' }, exporters: {
        spanExporter: new InMemorySpanExporter(), logExporter: logs,
        metricExporter: new InMemoryMetricExporter(AggregationTemporality.DELTA),
      },
    }]);
    const appendFile = vi.fn(async () => { throw new Error('synthetic write failure'); });
    const h = recorder({ appendFile });
    setLocalSink(h.rec);
    setRuntime(r);
    for (const localOnly of [true, null, 'false', 0, {}]) {
      const opts = { localOnly } as EventOptions;
      tel.event('clubhouse.ui.feature_used', [], opts);
      r.event('clubhouse.ui.feature_used', [], opts);
    }
    await h.rec.flushQueued();
    expect(appendFile).toHaveBeenCalled();
    await r.forceFlush(1000);
    expect(logs.getFinishedLogRecords().length).toBe(0);
    setLocalSink({ ...h.rec, event: () => { throw new Error('synthetic sink failure'); } });
    tel.event('clubhouse.ui.feature_used', [], { localOnly: true });
    tel.event('clubhouse.ui.feature_used', [], { localOnly: false });
    await r.forceFlush(1000);
    expect(logs.getFinishedLogRecords().length).toBe(1);
  });

  it('counts rejected records quietly even when a permitted batch fails', async () => {
    let batches = 0;
    let received = 0;
    const r = start([{
      id: 'otlp', kind: 'otlp', filter: { level: 'standard', preset: 'all' }, exporters: {
        spanExporter: new InMemorySpanExporter(),
        logExporter: {
          export: (logs, cb) => { batches++; received += logs.length; cb({ code: ExportResultCode.FAILED }); },
          shutdown: async () => {}, forceFlush: async () => {},
        },
        metricExporter: new InMemoryMetricExporter(AggregationTemporality.DELTA),
      },
    }]);
    const withheld = [line(), line({ exportPolicy: 'local-only' }), line({ exportPolicy: 'unknown' }), '{'];
    expect(await r.replay!('otlp', withheld)).toMatchObject({ ok: true, logs: 0, skipped: 4 });
    expect(batches).toBe(0);
    expect(await r.replay!('otlp', [...withheld, line({ exportPolicy: 'exportable' })])).toMatchObject({ ok: false, reason: 'export_failed', logs: 0, skipped: 4 });
    expect(received).toBe(1);
  });

  it('still sanitizes permitted attributes and omits local detail', () => {
    const result = convert([line({ exportPolicy: 'exportable', attrs: {
      'clubhouse.helper_forecast.weekly_samples': 17, 'unregistered.sentinel': 'synthetic',
    }, detail: { value: 'synthetic-local-detail' } })]);
    expect(result.logs.length).toBe(1);
    expect(result.logs[0].attributes).toEqual({
      [ATTR.helperForecastWeeklySamples(17).key]: 17,
      'microsoft.custom_event.name': 'clubhouse.ui.feature_used',
    });
  });
});
