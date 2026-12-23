import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { type EventName, type TelemetryLevel } from '../../shared/telemetry/attributes';
import { TELEMETRY_DESTINATION_KINDS, TELEMETRY_FILTER_PRESETS } from '../../shared/telemetry/settings-types';
import { abortPending, beginPending, setLocalSink, setRuntime, tel } from './facade';
import { createLocalRecorder, type LocalRecorder, type LocalRecorderOptions } from './local-recorder';
import { startSdk } from './sdk';
import { createScrubber } from './scrubber';
import type { SdkDestination } from './destinations/types';
import type { EventOptions, TelemetryRuntime } from './types';

const scrub = createScrubber({ homeDir: '/synthetic/home' });
const eventNames: EventName[] = [
  'clubhouse.helper.decision', 'clubhouse.helper.forecast', 'clubhouse.helper.decision.candidate',
  'clubhouse.helper.spawn_result', 'clubhouse.helper.reuse', 'clubhouse.helper.usage.sample',
  'clubhouse.helper.outcome', 'clubhouse.helper_quota.sample', 'clubhouse.agent.auto_routed', 'clubhouse.ui.feature_used',
];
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
  it('records the policy of each event instance, with an allowed control of the same name', async () => {
    for (const sync of [false, true]) {
      const h = recorder();
      h.rec.event('clubhouse.ui.feature_used', [], { localOnly: true });
      h.rec.event('clubhouse.ui.feature_used', []);
      if (sync) h.rec.flushSync(); else await h.rec.flushQueued();
      await h.rec.stop();
      const saved = h.lines();
      const events = saved.map((text) => JSON.parse(text) as Record<string, unknown>).filter((r) => r.t === 'event');
      expect(events.map((r) => r.exportPolicy)).toEqual(['local-only', 'exportable']);
    }
  });

  for (const kind of TELEMETRY_DESTINATION_KINDS) {
    for (const level of ['errors', 'standard', 'detailed'] as TelemetryLevel[]) {
      for (const preset of TELEMETRY_FILTER_PRESETS) {
        it(`applies instance policy before ${kind} ${level} ${preset} live filters`, async () => {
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
          const saved = h.lines().map((text) => JSON.parse(text) as Record<string, unknown>).filter((record) => record.t === 'event');
          expect(saved.filter((record) => record.exportPolicy === 'local-only').length).toBe(eventNames.length + 1);
          expect(saved.filter((record) => record.exportPolicy === 'exportable').length).toBe(1);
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
});
