import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExportResultCode } from '@opentelemetry/core';
import { InMemorySpanExporter, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace-base';
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { ATTR, type TelemetryLevel } from '../../shared/telemetry/attributes';
import type { TelemetryFilterPreset } from '../../shared/telemetry/settings-types';
import { compileFilter, recordingLevel, USER_ACTIVITY } from './filters';
import { startSdk } from './sdk';
import { createScrubber } from './scrubber';
import type { SdkDestination } from './destinations/types';
import { createOtlpExporters } from './destinations/otlp';
import type { TelemetryRuntime } from './types';
import { abortPending, beginPending, setLocalSink, setRuntime, tel } from './facade';
import { passThroughSink } from './__test-utils__/producing-runtime';

const salt = Buffer.alloc(32, 9);

interface Sink {
  spans: InMemorySpanExporter;
  logs: InMemoryLogRecordExporter;
  metrics: InMemoryMetricExporter;
}

function sink(temporality = AggregationTemporality.CUMULATIVE): Sink {
  return { spans: new InMemorySpanExporter(), logs: new InMemoryLogRecordExporter(), metrics: new InMemoryMetricExporter(temporality) };
}

function dest(id: string, kind: string, s: Sink, level: TelemetryLevel, preset: TelemetryFilterPreset = 'all', extra: Partial<SdkDestination> = {}): SdkDestination {
  return { id, kind, filter: { level, preset }, exporters: { spanExporter: s.spans, logExporter: s.logs, metricExporter: s.metrics }, ...extra };
}

let rt: TelemetryRuntime | null = null;
afterEach(async () => {
  setRuntime(null);
  setLocalSink(null);
  abortPending();
  await rt?.shutdown(1000);
  rt = null;
});

function start(destinations: SdkDestination[], extra: Partial<Parameters<typeof startSdk>[0]> = {}): TelemetryRuntime {
  rt = startSdk({
    level: recordingLevel(destinations.map((d) => d.filter.level)),
    sampleRate: 1,
    resourceAttributes: { 'service.name': 'clubhouse', 'service.version': '9.9.9', 'enduser.pseudo.id': 'install-1' },
    destinations,
    hashSalt: salt,
    scrub: createScrubber({ homeDir: '/home/test' }),
    metricExportIntervalMs: 60_000,
    batchDelayMs: 60_000,
    ...extra,
  });
  return rt;
}

/** A failing child under a root the filter drops. */
function failingChild(r: TelemetryRuntime, root: Parameters<TelemetryRuntime['flow']>[0], child: Parameters<TelemetryRuntime['step']>[0]): void {
  r.flow(root, {}, () => {
    try {
      r.step(child, () => {
        throw new Error('boom');
      });
    } catch {
      // The step records the error; the root ends ok.
    }
  });
}

const spanNames = (s: Sink) => s.spans.getFinishedSpans().map((x) => x.name).sort();
const eventNames = (s: Sink) => s.logs.getFinishedLogRecords().map((x) => x.eventName).sort();
const metricNames = (s: Sink) => [
  ...new Set(s.metrics.getMetrics().flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name)))),
].sort();

describe('multi-destination fan-out', () => {
  it('keeps new forecast identities, empirical bands and error reports local across buffered/live paths and destination filters', async () => {
    const azure = sink(), otlp = sink(), activity = sink();
    const recorded: string[] = [];
    setLocalSink({ ...passThroughSink('standard'), event: (name) => recorded.push(name) });
    const attrs = [
      ATTR.helperCalibrationRevisionHash('private-cell-generation'),
      ATTR.helperCalibrationModelHash('private-canonical-model'),
      ATTR.helperCalibrationIdentityReason('cached_catalog'),
      ATTR.helperForecastIntervalMethod('weighted_empirical'),
      ATTR.helperForecastNominalCoverageBp(8000),
      ATTR.helperForecastWeeklyLowerBp(100),
      ATTR.helperForecastWeeklyUpperBp(300),
      ATTR.helperForecastWeeklyMaeBp(25),
      ATTR.helperForecastQualification('shadow_proxy_only'),
    ];
    beginPending();
    tel.event('clubhouse.helper.forecast', attrs, { localOnly: true });
    const r = start([
      dest('azure', 'azure', azure, 'standard'),
      dest('otlp', 'otlp', otlp, 'detailed'),
      dest('activity', 'otlp', activity, 'detailed', 'user_activity'),
    ]);
    setRuntime(r);
    tel.event('clubhouse.helper.forecast', attrs, { localOnly: true });
    tel.event('clubhouse.ui.feature_used');
    await r.forceFlush(1000);
    expect(recorded).toEqual(['clubhouse.helper.forecast', 'clubhouse.helper.forecast', 'clubhouse.ui.feature_used']);
    for (const destination of [azure, otlp, activity]) {
      expect(eventNames(destination)).toEqual(['clubhouse.ui.feature_used']);
      expect(JSON.stringify(destination.logs.getFinishedLogRecords())).not.toContain('private-');
    }
  });

  it('sends a span to the destination whose filter takes it and not to the other', async () => {
    const a = sink();
    const b = sink();
    const r = start([dest('azure', 'azure', a, 'standard'), dest('otlp', 'otlp', b, 'standard', 'user_activity')]);
    r.flow('clubhouse.git.commit', {}, () => undefined);
    r.flow('clubhouse.agent.spawn', {}, () => undefined);
    await r.forceFlush(1000);
    expect(spanNames(a)).toEqual(['clubhouse.agent.spawn', 'clubhouse.git.commit']);
    expect(spanNames(b)).toEqual(['clubhouse.agent.spawn']);
  });

  it('keeps Detailed spans from a user-activity destination even at Detailed, and records at the most verbose level', async () => {
    const a = sink();
    const b = sink();
    const r = start([dest('azure', 'azure', a, 'detailed'), dest('otlp', 'otlp', b, 'detailed', 'user_activity')]);
    expect(r.level).toBe('detailed');
    r.flow('clubhouse.ipc.invoke', { attrs: [ATTR.ipcChannel('project:list')] }, () => undefined);
    r.flow('clubhouse.agent.tool_call', {}, () => undefined);
    await r.forceFlush(1000);
    expect(spanNames(a)).toEqual(['clubhouse.agent.tool_call', 'clubhouse.ipc.invoke']);
    expect(spanNames(b)).toEqual([]);
  });

  it('applies each destination its own level: an Errors destination only gets failing traces', async () => {
    const a = sink();
    const b = sink();
    const r = start([dest('azure', 'azure', a, 'standard'), dest('otlp', 'otlp', b, 'errors')]);
    r.flow('clubhouse.agent.spawn', {}, () => undefined);
    r.flow('clubhouse.agent.create', {}, () => undefined, { classify: () => ({ error: 'write_failed' }) });
    r.event('clubhouse.ui.feature_used');
    r.event('clubhouse.app.unclean_exit');
    await r.forceFlush(1000);
    expect(spanNames(a)).toEqual(['clubhouse.agent.create', 'clubhouse.agent.spawn']);
    expect(spanNames(b)).toEqual(['clubhouse.agent.create']);
    expect(eventNames(a)).toEqual(['clubhouse.app.unclean_exit', 'clubhouse.ui.feature_used']);
    expect(eventNames(b)).toEqual(['clubhouse.app.unclean_exit']);
  });

  it('routes the test event only to the destination it names', async () => {
    const a = sink();
    const b = sink();
    const r = start([dest('azure', 'azure', a, 'standard'), dest('otlp', 'otlp', b, 'standard')]);
    const attrs = [ATTR.telemetryDestination('otlp')];
    r.flow('clubhouse.telemetry.test', { attrs }, () => undefined);
    r.event('clubhouse.telemetry.test', attrs);
    await r.forceFlush(1000);
    expect(spanNames(a)).toEqual([]);
    expect(eventNames(a)).toEqual([]);
    expect(spanNames(b)).toEqual(['clubhouse.telemetry.test']);
    expect(eventNames(b)).toEqual(['clubhouse.telemetry.test']);
    expect(r.recentExports(0).map((x) => x.destination).every((d) => d === 'otlp')).toBe(true);
  });

  it('gives each destination its own metric reader: its temporality and its metric filter', async () => {
    const a = sink(AggregationTemporality.CUMULATIVE);
    const b = sink(AggregationTemporality.DELTA);
    const r = start([dest('azure', 'azure', a, 'standard'), dest('otlp', 'otlp', b, 'standard', 'user_activity')]);
    r.count('clubhouse.app.sessions', 1, [ATTR.startupKind('cold')]);
    r.count('clubhouse.agent.runs', 1);
    await r.forceFlush(1000);
    expect(metricNames(a)).toEqual(expect.arrayContaining(['clubhouse.agent.runs', 'clubhouse.app.sessions']));
    expect(metricNames(b)).toEqual(['clubhouse.app.sessions']);
    const temporality = (s: Sink) => s.metrics.getMetrics()[0].scopeMetrics[0].metrics[0].aggregationTemporality;
    expect(temporality(a)).toBe(AggregationTemporality.CUMULATIVE);
    expect(temporality(b)).toBe(AggregationTemporality.DELTA);
  });

  it('copies chosen resource attributes onto one destination only, without changing what others see', async () => {
    const a = sink();
    const b = sink();
    const r = start([dest('azure', 'azure', a, 'standard'), dest('otlp', 'otlp', b, 'standard', 'all', { copyResourceAttributes: ['service.version'] })]);
    r.flow('clubhouse.agent.spawn', {}, () => undefined);
    r.event('clubhouse.ui.feature_used');
    await r.forceFlush(1000);
    expect(b.spans.getFinishedSpans()[0].attributes['service.version']).toBe('9.9.9');
    expect(b.logs.getFinishedLogRecords()[0].attributes['service.version']).toBe('9.9.9');
    expect(a.spans.getFinishedSpans()[0].attributes['service.version']).toBeUndefined();
    expect(a.logs.getFinishedLogRecords()[0].attributes['service.version']).toBeUndefined();
  });

  it('drops chosen attributes for one destination only (#2526)', async () => {
    const a = sink();
    const b = sink();
    const installId = '0f1e2d3c-4b5a-4968-8776-655443322110';
    const r = start([dest('azure', 'azure', a, 'standard'), dest('fb', 'otlp', b, 'standard', 'all', { dropAttributes: ['enduser.pseudo.id'] })], {
      resourceAttributes: { 'service.name': 'clubhouse', 'enduser.pseudo.id': installId },
    });
    r.flow('clubhouse.agent.spawn', {}, () => undefined);
    r.event('clubhouse.ui.feature_used');
    await r.forceFlush(1000);
    expect(a.spans.getFinishedSpans()[0].attributes['enduser.pseudo.id']).toBe(installId);
    expect(a.logs.getFinishedLogRecords()[0].attributes['enduser.pseudo.id']).toBe(installId);
    expect(b.spans.getFinishedSpans()[0].attributes).not.toHaveProperty('enduser.pseudo.id');
    expect(b.logs.getFinishedLogRecords()[0].attributes).not.toHaveProperty('enduser.pseudo.id');
  });

  it('keeps the report id for the developer destination only, whatever the other kinds list (#2524)', async () => {
    const sinks = { azure: sink(), otlp: sink(), framebriar: sink(), other: sink() };
    const r = start(Object.entries(sinks).map(([kind, s]) => dest(kind, kind, s, 'standard')));
    const id = '0b5c6a2e-1f3d-4c8e-9a7b-2d4e6f8a0c1e';
    r.event('clubhouse.feedback.submitted', [ATTR.feedbackReportId(id)]);
    await r.forceFlush(1000);
    const reportId = (s: Sink) => s.logs.getFinishedLogRecords()[0].attributes['feedback.report.id'];
    expect(reportId(sinks.framebriar)).toBe(id);
    for (const s of [sinks.azure, sinks.otlp, sinks.other]) expect(reportId(s)).toBeUndefined();
  });

  it('emits an event under a given trace and span, linking it to them (#2524)', async () => {
    const a = sink();
    const r = start([dest('azure', 'azure', a, 'standard')]);
    const ids = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' };
    r.event('clubhouse.feedback.submitted', [], { trace: ids });
    r.event('clubhouse.feedback.delivered', [], { trace: { traceId: 'not-hex', spanId: 'x' } });
    await r.forceFlush(1000);
    const [linked, unlinked] = a.logs.getFinishedLogRecords();
    expect(linked.spanContext).toMatchObject(ids);
    expect(unlinked.spanContext).toBeUndefined();
  });

  it('drops them from span exception events too (#2526)', async () => {
    const a = sink();
    const b = sink();
    const installId = '0f1e2d3c-4b5a-4968-8776-655443322110';
    const r = start([dest('azure', 'azure', a, 'standard'), dest('fb', 'otlp', b, 'standard', 'all', { dropAttributes: ['enduser.pseudo.id'] })], {
      resourceAttributes: { 'service.name': 'clubhouse', 'enduser.pseudo.id': installId },
    });
    expect(() => r.flow('clubhouse.agent.spawn', {}, () => { throw new RangeError('boom'); })).toThrow('boom');
    await r.forceFlush(1000);
    const event = (s: Sink) => s.spans.getFinishedSpans()[0].events.find((e) => e.name === 'exception')!;
    expect(event(a).attributes?.['enduser.pseudo.id']).toBe(installId);
    expect(event(b).attributes).not.toHaveProperty('enduser.pseudo.id');
    expect(event(b).attributes?.['exception.type']).toBe('RangeError');
  });

  it('tracks health per destination: one failing does not stop or taint the other', async () => {
    const good = sink();
    const failing: SpanExporter = {
      export: (_spans: ReadableSpan[], cb) => cb({ code: ExportResultCode.FAILED, error: Object.assign(new Error('nope'), { code: 503 }) }),
      shutdown: async () => {},
    };
    const bad = sink();
    const r = start([
      dest('azure', 'azure', good, 'standard'),
      { ...dest('otlp', 'otlp', bad, 'standard'), exporters: { spanExporter: failing, logExporter: bad.logs, metricExporter: bad.metrics } },
    ]);
    r.flow('clubhouse.agent.spawn', {}, () => undefined);
    await r.forceFlush(1000);
    const health = r.destinationHealth();
    expect(health.azure.lastSuccessAt).toBeGreaterThan(0);
    expect(health.azure.lastFailure).toBeUndefined();
    expect(health.otlp.lastFailure).toMatchObject({ ok: false, destination: 'otlp', httpStatus: 503 });
    expect(spanNames(good)).toEqual(['clubhouse.agent.spawn']);
  });
});

describe('review fixes', () => {
  it('keeps a failing trace for an Errors destination even when its filter drops the root', async () => {
    const a = sink();
    const b = sink();
    const r = start([dest('azure', 'azure', a, 'detailed'), dest('otlp', 'otlp', b, 'errors')]);
    // Detailed root (Errors drops Detailed spans) with a failing standard child.
    failingChild(r, 'clubhouse.ipc.invoke', 'clubhouse.git.worktree_add');
    await r.forceFlush(1000);
    expect(spanNames(b)).toEqual(['clubhouse.git.worktree_add']);
    expect(spanNames(a)).toEqual(['clubhouse.git.worktree_add', 'clubhouse.ipc.invoke']);
  });

  it('keeps a failing child for a user-activity destination at Errors when the preset drops the root', async () => {
    const b = sink();
    const r = start([dest('otlp', 'otlp', b, 'errors', 'user_activity')]);
    failingChild(r, 'clubhouse.project.add', 'clubhouse.project.add.ensure_gitignore');
    r.flow('clubhouse.project.add', {}, () => undefined); // a healthy trace: nothing
    await r.forceFlush(1000);
    expect(spanNames(b)).toEqual(['clubhouse.project.add.ensure_gitignore']);
  });

  it('logs a destination signal once when it starts failing and once when it recovers', async () => {
    const s = sink();
    let fail = true;
    const flaky: SpanExporter = {
      export: (spans: ReadableSpan[], cb) => (fail
        ? cb({ code: ExportResultCode.FAILED, error: Object.assign(new Error('Feedback is not connected'), { code: 'no-token' }) })
        : s.spans.export(spans, cb)),
      shutdown: async () => {},
    };
    const logged: Array<[string, string, Record<string, unknown>]> = [];
    const r = start([{ ...dest('framebriar', 'framebriar', s, 'standard'), exporters: { spanExporter: flaky, logExporter: s.logs, metricExporter: s.metrics } }], {
      exportLog: (level, message, meta) => logged.push([level, message, meta]),
    });
    for (let i = 0; i < 2; i++) {
      r.flow('clubhouse.agent.spawn', {}, () => undefined);
      await r.forceFlush(1000);
    }
    fail = false;
    for (let i = 0; i < 2; i++) {
      r.flow('clubhouse.agent.spawn', {}, () => undefined);
      await r.forceFlush(1000);
    }
    const spans = logged.filter(([, m]) => m.endsWith('(traces)'));
    expect(spans.map(([l, m]) => [l, m])).toEqual([
      ['warn', 'Telemetry export to framebriar failing (traces)'],
      ['info', 'Telemetry export to framebriar recovered (traces)'],
    ]);
    expect(spans[0][2]).toMatchObject({ destination: 'framebriar', signal: 'traces', errorCode: 'no-token', errorMessage: 'Feedback is not connected' });
  });

  it('gives each destination its own session budget: one exhausting it never starves the other', async () => {
    const a = sink();
    const b = sink();
    const r = start([dest('azure', 'azure', a, 'standard'), dest('otlp', 'otlp', b, 'standard', 'user_activity')], {
      sessionCaps: { traces: 3, logs: 2 },
    });
    for (let i = 0; i < 10; i++) r.flow('clubhouse.git.commit', {}, () => undefined); // Azure only
    for (let i = 0; i < 10; i++) r.event('clubhouse.agent.session_capture'); // Azure only
    r.flow('clubhouse.agent.create', {}, () => undefined, { classify: () => ({ error: 'write_failed' }) });
    r.event('clubhouse.app.unclean_exit');
    await r.forceFlush(1000);
    expect(a.spans.getFinishedSpans()).toHaveLength(3);
    expect(a.logs.getFinishedLogRecords()).toHaveLength(2);
    expect(spanNames(b)).toEqual(['clubhouse.agent.create']);
    expect(eventNames(b)).toEqual(['clubhouse.app.unclean_exit']);
  });

  it('reports a hanging export as failing instead of leaving the destination ok', async () => {
    const hung: import('@opentelemetry/sdk-trace-base').SpanExporter = { export: () => {}, shutdown: async () => {} };
    const s = sink();
    const r = start([{ ...dest('otlp', 'otlp', s, 'standard'), exporters: { spanExporter: hung, logExporter: s.logs, metricExporter: s.metrics } }], {
      exportTimeoutMs: 20,
    });
    r.flow('clubhouse.agent.spawn', {}, () => undefined);
    const flush = r.forceFlush(50);
    await vi.waitFor(() => {
      expect(r.destinationHealth().otlp.lastFailure).toMatchObject({ ok: false, errorCode: 'ETIMEDOUT', signal: 'traces' });
    });
    await flush;
  });

  it('routes the test event by destination id, not kind', async () => {
    const a = sink();
    const b = sink();
    // Two destinations of one kind: only the named id gets the test.
    const r = start([dest('azure', 'otlp', a, 'standard'), dest('otlp', 'otlp', b, 'standard')]);
    r.event('clubhouse.telemetry.test', [ATTR.telemetryDestination('azure')]);
    await r.forceFlush(1000);
    expect(eventNames(a)).toEqual(['clubhouse.telemetry.test']);
    expect(eventNames(b)).toEqual([]);
  });

  it('stamps each destination its own level, and copied resource attributes survive the real OTLP/JSON serializer', async () => {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    try {
      const port = (server.address() as AddressInfo).port;
      const otlp = createOtlpExporters({ endpoint: `http://127.0.0.1:${port}` });
      const local = sink();
      const r = start([
        dest('azure', 'azure', local, 'detailed'),
        { id: 'otlp', kind: 'otlp', filter: { level: 'standard', preset: 'all' }, exporters: otlp, copyResourceAttributes: ['service.version'] },
      ]);
      r.flow('clubhouse.agent.spawn', {}, () => undefined);
      r.event('clubhouse.ui.feature_used');
      await r.forceFlush(2000);
      const sent = bodies.join('\n');
      expect(sent).toContain('"key":"service.version","value":{"stringValue":"9.9.9"}');
      expect(sent).toContain('"key":"clubhouse.telemetry.level","value":{"stringValue":"standard"}');
      // The other destination got its own level and no copied attribute.
      expect(local.spans.getFinishedSpans()[0].attributes).toMatchObject({ 'clubhouse.telemetry.level': 'detailed' });
      expect(local.spans.getFinishedSpans()[0].attributes['service.version']).toBeUndefined();
      // Previews are per destination and say where each item went.
      expect(new Set(r.preview().map((p) => p.destination))).toEqual(new Set(['azure', 'otlp']));
    } finally {
      await new Promise((res) => server.close(res));
    }
  });
});

describe('filters', () => {
  it('user activity keeps errors, crashes, feature use and the agent and chat lifecycle', () => {
    const f = compileFilter({ level: 'standard', preset: 'user_activity' }, 'otlp');
    for (const name of USER_ACTIVITY.spans) expect(f.span({ name, attributes: {} })).toBe(true);
    expect(f.span({ name: 'clubhouse.git.commit', attributes: {} })).toBe(false);
    expect(f.span({ name: 'clubhouse.git.commit', attributes: {}, isError: true })).toBe(true);
    expect(f.log({ name: 'clubhouse.exception', attributes: {} })).toBe(true);
    expect(f.log({ name: 'clubhouse.app.unclean_exit', attributes: {} })).toBe(true);
    expect(f.log({ name: 'clubhouse.ui.feature_used', attributes: {} })).toBe(true);
    expect(f.log({ name: 'clubhouse.ui.hang', attributes: {} })).toBe(true);
    expect(f.log({ name: 'clubhouse.agent.session_capture', attributes: {} })).toBe(false);
    expect(f.metric('clubhouse.app.sessions')).toBe(true);
    expect(f.metric('clubhouse.telemetry.dropped')).toBe(true);
    expect(f.metric('clubhouse.agent.runs')).toBe(false);
    expect(f.metric('clubhouse.annex.replays')).toBe(false);
    expect(f.log({ name: 'clubhouse.telemetry.enabled', attributes: {} })).toBe(true);
    expect(f.log({ name: 'clubhouse.telemetry.disabled', attributes: {} })).toBe(true);
  });

  it('user activity keeps what places a feedback report: runs, startup and the feedback lifecycle (#2524)', () => {
    const f = compileFilter({ level: 'standard', preset: 'user_activity' }, 'framebriar');
    expect(f.span({ name: 'clubhouse.agent.run', attributes: {} })).toBe(true);
    expect(f.span({ name: 'clubhouse.app.startup', attributes: {} })).toBe(true);
    for (const name of ['captured', 'submitted', 'delivered', 'connected', 'access']) {
      expect(f.log({ name: `clubhouse.feedback.${name}`, attributes: {} })).toBe(true);
    }
    expect(f.log({ name: 'clubhouse.feedback.request_refused', attributes: {} })).toBe(false);
    expect(f.metric('clubhouse.app.startup.duration')).toBe(true);
  });

  it('records at the most verbose enabled level', () => {
    expect(recordingLevel(['errors', 'standard'])).toBe('standard');
    expect(recordingLevel(['errors', 'detailed'])).toBe('detailed');
    expect(recordingLevel(['errors'])).toBe('errors');
  });
});
