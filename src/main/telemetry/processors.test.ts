import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { context, ROOT_CONTEXT, SpanKind, SpanStatusCode, type Context, type ContextManager, type SpanContext } from '@opentelemetry/api';
import { ExportResultCode, isTracingSuppressed, type ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, Span, SpanExporter, SpanProcessor, TimedEvent } from '@opentelemetry/sdk-trace-base';
import type { LogRecordExporter, LogRecordProcessor, ReadableLogRecord, SdkLogRecord } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, type PushMetricExporter, type ResourceMetrics } from '@opentelemetry/sdk-metrics';
import {
  DEFAULT_EXPORT_TIMEOUT_MS,
  ErrorTailSpanProcessor,
  FanOutLogProcessor,
  FanOutSpanProcessor,
  FilteredMetricExporter,
  FilterLogProcessor,
  FilterSpanProcessor,
  ObservedLogExporter,
  ObservedMetricExporter,
  ObservedSpanExporter,
  RedactionLogProcessor,
  RedactionSpanProcessor,
  SessionCapLogProcessor,
  SessionCapSpanProcessor,
  StampLogExporter,
  StampSpanExporter,
  type DestinationStamp,
  type ObserveHooks,
  type PipelineHooks,
} from './processors';
import { SessionCaps } from './caps';
import { PreviewTee } from './preview-tee';
import { createScrubber } from './scrubber';
import type { CompiledFilter } from './filters';

const KNOWN_SPAN = 'clubhouse.app.startup';
const KNOWN_EVENT = 'clubhouse.ui.feature_used';
const KNOWN_METRIC = 'clubhouse.app.sessions';

function makeSpanContext(traceId = '11111111111111111111111111111111', spanId = '2222222222222222', isRemote?: boolean): SpanContext {
  return {
    traceId,
    spanId,
    traceFlags: 1,
    ...(isRemote !== undefined ? { isRemote } : {}),
  };
}

function makeSpan(overrides: Partial<{
  name: string;
  traceId: string;
  spanId: string;
  parentSpanContext: SpanContext;
  status: { code: SpanStatusCode; message?: string };
  attributes: Record<string, unknown>;
  links: Array<{ context: SpanContext; attributes?: Record<string, unknown> }>;
  events: TimedEvent[];
  startTime: [number, number];
  endTime: [number, number];
  duration: [number, number];
  ended: boolean;
  resourceAttributes: Record<string, unknown>;
  droppedAttributesCount: number;
  droppedEventsCount: number;
  droppedLinksCount: number;
}> = {}): ReadableSpan {
  const sc = makeSpanContext(overrides.traceId, overrides.spanId);
  return {
    name: overrides.name ?? KNOWN_SPAN,
    kind: SpanKind.SERVER,
    spanContext: () => sc,
    parentSpanContext: overrides.parentSpanContext,
    startTime: overrides.startTime ?? [1700000000, 500_000_000],
    endTime: overrides.endTime ?? [1700000001, 0],
    status: overrides.status ?? { code: SpanStatusCode.OK },
    attributes: (overrides.attributes ?? {}) as ReadableSpan['attributes'],
    links: (overrides.links ?? []) as ReadableSpan['links'],
    events: overrides.events ?? [],
    duration: overrides.duration ?? [0, 500_000_000],
    ended: overrides.ended ?? true,
    resource: { attributes: overrides.resourceAttributes ?? {} } as ReadableSpan['resource'],
    instrumentationScope: { name: 'clubhouse' },
    droppedAttributesCount: overrides.droppedAttributesCount ?? 0,
    droppedEventsCount: overrides.droppedEventsCount ?? 0,
    droppedLinksCount: overrides.droppedLinksCount ?? 0,
  };
}

function makeSdkLogRecord(overrides: Partial<{
  eventName: string | undefined;
  body: unknown;
  attributes: Record<string, unknown>;
  hrTime: [number, number];
  hrTimeObserved: [number, number];
  severityText: string;
  severityNumber: number;
  resourceAttributes: Record<string, unknown>;
  droppedAttributesCount: number;
}> = {}): SdkLogRecord & { setBody: ReturnType<typeof vi.fn> } {
  let body: unknown = overrides.body ?? 'raw-secret-message';
  const setBody = vi.fn((next: unknown) => {
    body = next;
  });
  return {
    eventName: 'eventName' in overrides ? overrides.eventName : KNOWN_EVENT,
    get body() {
      return body;
    },
    setBody,
    attributes: { ...(overrides.attributes ?? {}) },
    hrTime: overrides.hrTime ?? [1700000002, 250_000_000],
    hrTimeObserved: overrides.hrTimeObserved ?? [1700000002, 300_000_000],
    spanContext: makeSpanContext(),
    severityText: overrides.severityText ?? 'INFO',
    severityNumber: overrides.severityNumber ?? 9,
    resource: { attributes: overrides.resourceAttributes ?? {} },
    instrumentationScope: { name: 'clubhouse' },
    droppedAttributesCount: overrides.droppedAttributesCount ?? 0,
  } as unknown as SdkLogRecord & { setBody: ReturnType<typeof vi.fn> };
}

function makeSpanProcessorStub(): SpanProcessor & {
  started: Array<{ span: Span; ctx: Context }>;
  ended: ReadableSpan[];
  forceFlush: ReturnType<typeof vi.fn>;
  shutdown: ReturnType<typeof vi.fn>;
} {
  const started: Array<{ span: Span; ctx: Context }> = [];
  const ended: ReadableSpan[] = [];
  return {
    started,
    ended,
    onStart: vi.fn((span: Span, ctx: Context) => { started.push({ span, ctx }); }),
    onEnd: vi.fn((span: ReadableSpan) => { ended.push(span); }),
    forceFlush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
}

function makeLogProcessorStub(): LogRecordProcessor & {
  emitted: Array<{ record: SdkLogRecord; ctx?: Context; bodyAtEmit: unknown; attributesAtEmit: Record<string, unknown> }>;
  forceFlush: ReturnType<typeof vi.fn>;
  shutdown: ReturnType<typeof vi.fn>;
} {
  const emitted: Array<{ record: SdkLogRecord; ctx?: Context; bodyAtEmit: unknown; attributesAtEmit: Record<string, unknown> }> = [];
  return {
    emitted,
    onEmit: vi.fn((record: SdkLogRecord, ctx?: Context) => {
      emitted.push({
        record,
        ctx,
        bodyAtEmit: record.body,
        attributesAtEmit: structuredClone(record.attributes as Record<string, unknown>),
      });
    }),
    forceFlush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
}

function makeResourceMetrics(scopes: Array<{ name: string; metrics: Array<{ name: string; dataPoints?: Array<{ attributes: Record<string, unknown>; value: unknown; endTime: [number, number] }> }> }>): ResourceMetrics {
  return {
    resource: { attributes: { 'service.name': 'clubhouse' } },
    scopeMetrics: scopes.map((s) => ({
      scope: { name: s.name },
      metrics: s.metrics.map((m) => ({
        descriptor: { name: m.name },
        dataPoints: m.dataPoints ?? [{ attributes: {}, value: 1, endTime: [1700000005, 100_000_000] }],
      })),
    })),
  } as unknown as ResourceMetrics;
}

function installTestContextManager(): void {
  let current: Context = ROOT_CONTEXT;
  const manager: ContextManager = {
    active: () => current,
    with: <A extends unknown[], F extends (...args: A) => ReturnType<F>>(ctx: Context, fn: F, thisArg?: ThisParameterType<F>, ...args: A): ReturnType<F> => {
      const prev = current;
      current = ctx;
      try {
        return fn.apply(thisArg as ThisParameterType<F>, args);
      } finally {
        current = prev;
      }
    },
    bind: <T>(_ctx: Context, target: T): T => target,
    enable() { return this; },
    disable() { current = ROOT_CONTEXT; return this; },
  };
  context.setGlobalContextManager(manager);
}

beforeEach(() => {
  installTestContextManager();
});

afterEach(() => {
  context.disable();
  vi.useRealTimers();
});

describe('RedactionSpanProcessor', () => {
  const scrub = createScrubber({ homeDir: '/Users/alice', username: 'alice', hostname: 'workbox' });

  it('drops spans with unknown names and reports the drop without forwarding', () => {
    const next = makeSpanProcessorStub();
    const onDropped = vi.fn();
    const proc = new RedactionSpanProcessor(next, { scrub, onDropped });

    proc.onEnd(makeSpan({ name: 'unregistered.custom.span' }));

    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith('traces', 1);
    expect(next.ended).toHaveLength(0);
  });

  it('redacts attributes, status messages, non-exception events, link attributes, and dropped counts without mutating the source span', () => {
    const next = makeSpanProcessorStub();
    const hooks: PipelineHooks = { scrub, onDropped: vi.fn() };
    const proc = new RedactionSpanProcessor(next, hooks);

    const linkCtx = makeSpanContext('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb');
    const source = makeSpan({
      name: KNOWN_SPAN,
      status: { code: SpanStatusCode.ERROR, message: 'secret /Users/alice/token=abc' },
      attributes: {
        'clubhouse.outcome': 'ok',
        'clubhouse.startup.kind': 'unrecognized-kind',
        'exception.stacktrace': 'at top /Users/alice/top.ts user alice@example.com',
        'secret.key': 'alice@example.com',
        'process.exit.code': 2,
      },
      links: [{ context: linkCtx, attributes: { leaked: 'yes' } }],
      events: [
        {
          name: 'custom.debug.event',
          time: [100, 0],
          droppedAttributesCount: 3,
          attributes: { 'clubhouse.outcome': 'ok' },
        },
        {
          name: 'exception',
          time: [200, 50],
          droppedAttributesCount: 7,
          attributes: {
            'exception.type': 'TypeError',
            'exception.message': 'TypeError',
            'exception.stacktrace': 'at run /Users/alice/secret/file.ts user alice@example.com',
            'unregistered.secret': 'drop-me',
          },
        },
      ],
      droppedAttributesCount: 5,
      droppedEventsCount: 4,
      droppedLinksCount: 3,
    });

    proc.onEnd(source);

    expect(hooks.onDropped).not.toHaveBeenCalled();
    expect(next.ended).toHaveLength(1);
    const out = next.ended[0];
    expect(out.name).toBe(KNOWN_SPAN);
    expect(out.kind).toBe(source.kind);
    expect(out.spanContext()).toEqual(source.spanContext());
    expect(out.parentSpanContext).toBe(source.parentSpanContext);
    expect(out.startTime).toEqual(source.startTime);
    expect(out.endTime).toEqual(source.endTime);
    expect(out.duration).toEqual(source.duration);
    expect(out.ended).toBe(true);
    expect(out.resource).toBe(source.resource);
    expect(out.instrumentationScope).toBe(source.instrumentationScope);

    // Status message is stripped; only code survives.
    expect(out.status).toEqual({ code: SpanStatusCode.ERROR });
    expect('message' in out.status).toBe(false);

    // Attributes filtered, coerced, and scrubbed through registry (including top-level PII stacktrace).
    expect(out.attributes).toEqual({
      'clubhouse.outcome': 'ok',
      'clubhouse.startup.kind': 'other',
      'exception.stacktrace': 'at top <home><path> user <email>',
      'process.exit.code': 2,
    });

    // Links retain only context (link attributes removed).
    expect(out.links).toEqual([{ context: linkCtx }]);

    // Only exception events survive, with sanitized & scrubbed attributes.
    expect(out.events).toHaveLength(1);
    expect(out.events[0]).toEqual({
      name: 'exception',
      time: [200, 50],
      droppedAttributesCount: 0,
      attributes: {
        'exception.type': 'TypeError',
        'exception.message': 'TypeError',
        'exception.stacktrace': 'at run <home><path> user <email>',
      },
    });

    // Dropped counts reset to 0.
    expect(out.droppedAttributesCount).toBe(0);
    expect(out.droppedEventsCount).toBe(0);
    expect(out.droppedLinksCount).toBe(0);

    // Source span untouched.
    expect(source.status.message).toBe('secret /Users/alice/token=abc');
    expect(source.events).toHaveLength(2);
    expect((source.attributes as Record<string, unknown>)['secret.key']).toBe('alice@example.com');
  });

  it('delegates onStart, forceFlush, and shutdown to the next processor', async () => {
    const next = makeSpanProcessorStub();
    const proc = new RedactionSpanProcessor(next, { scrub, onDropped: vi.fn() });
    const span = {} as Span;
    const ctx = context.active();

    proc.onStart(span, ctx);
    await proc.forceFlush();
    await proc.shutdown();

    expect(next.started).toEqual([{ span, ctx }]);
    expect(next.forceFlush).toHaveBeenCalledTimes(1);
    expect(next.shutdown).toHaveBeenCalledTimes(1);
  });
});

describe('SessionCapSpanProcessor', () => {
  it('forwards spans until the trace cap is exhausted and drops subsequent spans', () => {
    const next = makeSpanProcessorStub();
    const onDrop = vi.fn();
    const caps = new SessionCaps({ traces: 2, logs: 10 }, onDrop);
    const proc = new SessionCapSpanProcessor(next, caps);

    proc.onEnd(makeSpan({ spanId: '0000000000000001' }));
    proc.onEnd(makeSpan({ spanId: '0000000000000002' }));
    proc.onEnd(makeSpan({ spanId: '0000000000000003' }));

    expect(next.ended).toHaveLength(2);
    expect(caps.count('traces')).toBe(2);
    expect(caps.dropped('traces')).toBe(1);
    expect(onDrop).toHaveBeenCalledWith('traces');
  });
});

describe('ErrorTailSpanProcessor', () => {
  it('drops a trace when its local root ends and no span ended in ERROR', () => {
    const next = makeSpanProcessorStub();
    const proc = new ErrorTailSpanProcessor(next);
    const traceId = '10000000000000000000000000000001';
    const rootCtx = makeSpanContext(traceId, '1000000000000001');

    proc.onEnd(makeSpan({ traceId, spanId: '1000000000000002', parentSpanContext: rootCtx, status: { code: SpanStatusCode.OK } }));
    proc.onEnd(makeSpan({ traceId, spanId: '1000000000000001', status: { code: SpanStatusCode.UNSET } }));

    expect(next.ended).toHaveLength(0);
  });

  it('buffers non-root spans and flushes the whole trace in order when any child ended in ERROR', () => {
    const next = makeSpanProcessorStub();
    const proc = new ErrorTailSpanProcessor(next);
    const traceId = '20000000000000000000000000000002';
    const rootCtx = makeSpanContext(traceId, '2000000000000001', false);

    const childOk = makeSpan({ traceId, spanId: '2000000000000002', parentSpanContext: rootCtx, status: { code: SpanStatusCode.OK } });
    const childErr = makeSpan({ traceId, spanId: '2000000000000003', parentSpanContext: rootCtx, status: { code: SpanStatusCode.ERROR } });
    const rootOk = makeSpan({ traceId, spanId: '2000000000000001', status: { code: SpanStatusCode.OK } });

    proc.onEnd(childOk);
    proc.onEnd(childErr);
    expect(next.ended).toHaveLength(0);

    proc.onEnd(rootOk);
    expect(next.ended).toEqual([childOk, childErr, rootOk]);

    // Buffer was cleared on root completion: a subsequent OK root with same traceId does not re-export.
    proc.onEnd(makeSpan({ traceId, spanId: '2000000000000004', status: { code: SpanStatusCode.OK } }));
    expect(next.ended).toHaveLength(3);
  });

  it('treats a span with a remote parentSpanContext as a local root and flushes when it ends in ERROR', () => {
    const next = makeSpanProcessorStub();
    const proc = new ErrorTailSpanProcessor(next);
    const traceId = '30000000000000000000000000000003';
    const remoteParent = makeSpanContext(traceId, '3000000000000000', true);
    const localRoot = makeSpan({ traceId, spanId: '3000000000000001', parentSpanContext: remoteParent, status: { code: SpanStatusCode.ERROR } });

    proc.onEnd(localRoot);
    expect(next.ended).toEqual([localRoot]);
  });

  it('caps buffered non-root spans at maxSpansPerTrace - 1 while still reserving room for the local root', () => {
    const next = makeSpanProcessorStub();
    const proc = new ErrorTailSpanProcessor(next, 3, 10);
    const traceId = '40000000000000000000000000000004';
    const localParent = makeSpanContext(traceId, '4000000000000001');

    const c1 = makeSpan({ traceId, spanId: '4000000000000002', parentSpanContext: localParent, status: { code: SpanStatusCode.ERROR } });
    const c2 = makeSpan({ traceId, spanId: '4000000000000003', parentSpanContext: localParent, status: { code: SpanStatusCode.OK } });
    const c3Dropped = makeSpan({ traceId, spanId: '4000000000000004', parentSpanContext: localParent, status: { code: SpanStatusCode.OK } });
    const root = makeSpan({ traceId, spanId: '4000000000000001', status: { code: SpanStatusCode.OK } });

    proc.onEnd(c1);
    proc.onEnd(c2);
    proc.onEnd(c3Dropped);
    proc.onEnd(root);

    expect(next.ended).toEqual([c1, c2, root]);
  });

  it('evicts the oldest open trace when maxOpenTraces is reached', () => {
    const next = makeSpanProcessorStub();
    const proc = new ErrorTailSpanProcessor(next, 10, 2);
    const t1 = '50000000000000000000000000000001';
    const t2 = '50000000000000000000000000000002';
    const t3 = '50000000000000000000000000000003';

    const t1ErrChild = makeSpan({ traceId: t1, spanId: '5000000000000011', parentSpanContext: makeSpanContext(t1, '5000000000000001'), status: { code: SpanStatusCode.ERROR } });
    const t2ErrChild = makeSpan({ traceId: t2, spanId: '5000000000000012', parentSpanContext: makeSpanContext(t2, '5000000000000002'), status: { code: SpanStatusCode.ERROR } });
    const t3ErrChild = makeSpan({ traceId: t3, spanId: '5000000000000013', parentSpanContext: makeSpanContext(t3, '5000000000000003'), status: { code: SpanStatusCode.ERROR } });

    proc.onEnd(t1ErrChild);
    proc.onEnd(t2ErrChild);
    // Opening t3 evicts t1.
    proc.onEnd(t3ErrChild);

    const t1RootOk = makeSpan({ traceId: t1, spanId: '5000000000000001', status: { code: SpanStatusCode.OK } });
    const t2RootOk = makeSpan({ traceId: t2, spanId: '5000000000000002', status: { code: SpanStatusCode.OK } });
    const t3RootOk = makeSpan({ traceId: t3, spanId: '5000000000000003', status: { code: SpanStatusCode.OK } });

    // t2 and t3 were retained and flush completely.
    proc.onEnd(t2RootOk);
    proc.onEnd(t3RootOk);
    expect(next.ended).toEqual([t2ErrChild, t2RootOk, t3ErrChild, t3RootOk]);

    // t1's error child was evicted when t3 opened, so t1's OK root exports nothing.
    proc.onEnd(t1RootOk);
    expect(next.ended).toHaveLength(4);
  });

  it('enforces default caps (64 spans per trace and 256 open traces) when constructed with defaults', () => {
    // 1. Default maxSpansPerTrace = 64: keeps at most 63 non-root spans + local root; 64th non-root is dropped.
    const nextSpans = makeSpanProcessorStub();
    const procSpans = new ErrorTailSpanProcessor(nextSpans);
    const traceFull = '60000000000000000000000000000001';
    const parentFull = makeSpanContext(traceFull, '6000000000000000');

    // Feed 63 OK non-root spans, then a 64th non-root span with ERROR (must be dropped by default 64 cap).
    for (let i = 0; i < 63; i++) {
      procSpans.onEnd(makeSpan({
        traceId: traceFull,
        spanId: `600000000000${String(i + 1).padStart(4, '0')}`,
        parentSpanContext: parentFull,
        status: { code: SpanStatusCode.OK },
      }));
    }
    procSpans.onEnd(makeSpan({
      traceId: traceFull,
      spanId: '6000000000000064',
      parentSpanContext: parentFull,
      status: { code: SpanStatusCode.ERROR },
    }));
    procSpans.onEnd(makeSpan({ traceId: traceFull, spanId: '6000000000000000', status: { code: SpanStatusCode.OK } }));
    // Because the 64th non-root ERROR span was dropped, the OK root sees no ERROR and flushes nothing.
    expect(nextSpans.ended).toHaveLength(0);

    // When the 63rd non-root span IS an error (and a 64th OK span is dropped), exactly 64 spans (63 non-root + root) flush.
    const traceErr = '60000000000000000000000000000002';
    const parentErr = makeSpanContext(traceErr, '6000000000009000');
    for (let i = 0; i < 62; i++) {
      procSpans.onEnd(makeSpan({
        traceId: traceErr,
        spanId: `600000000001${String(i + 1).padStart(4, '0')}`,
        parentSpanContext: parentErr,
        status: { code: SpanStatusCode.OK },
      }));
    }
    procSpans.onEnd(makeSpan({
      traceId: traceErr,
      spanId: '6000000000010063',
      parentSpanContext: parentErr,
      status: { code: SpanStatusCode.ERROR },
    }));
    procSpans.onEnd(makeSpan({
      traceId: traceErr,
      spanId: '6000000000010064',
      parentSpanContext: parentErr,
      status: { code: SpanStatusCode.OK },
    }));
    procSpans.onEnd(makeSpan({ traceId: traceErr, spanId: '6000000000009000', status: { code: SpanStatusCode.OK } }));
    expect(nextSpans.ended).toHaveLength(64);

    // 2. Default maxOpenTraces = 256: opening a 257th open trace evicts trace #0 while retaining trace #1..#256.
    const nextOpen = makeSpanProcessorStub();
    const procOpen = new ErrorTailSpanProcessor(nextOpen);
    const traceIdFor = (i: number) => `7000000000000000000000000000${String(i).padStart(4, '0')}`;
    for (let i = 0; i < 257; i++) {
      const tid = traceIdFor(i);
      procOpen.onEnd(makeSpan({
        traceId: tid,
        spanId: `700000000001${String(i).padStart(4, '0')}`,
        parentSpanContext: makeSpanContext(tid, `700000000000${String(i).padStart(4, '0')}`),
        status: { code: SpanStatusCode.ERROR },
      }));
    }
    // Trace #1 survived eviction and flushes (child + root = 2 spans).
    procOpen.onEnd(makeSpan({ traceId: traceIdFor(1), spanId: '7000000000000001', status: { code: SpanStatusCode.OK } }));
    expect(nextOpen.ended).toHaveLength(2);
    // Trace #0 was evicted when trace #256 opened, so its OK root exports nothing.
    procOpen.onEnd(makeSpan({ traceId: traceIdFor(0), spanId: '7000000000000000', status: { code: SpanStatusCode.OK } }));
    expect(nextOpen.ended).toHaveLength(2);
  });
});

describe('FanOutSpanProcessor & FilterSpanProcessor', () => {
  it('fans out onStart, onEnd, forceFlush, and shutdown to every child even if one rejects', async () => {
    const a = makeSpanProcessorStub();
    const b = makeSpanProcessorStub();
    a.forceFlush.mockRejectedValueOnce(new Error('flush-boom'));
    a.shutdown.mockRejectedValueOnce(new Error('shutdown-boom'));

    const fan = new FanOutSpanProcessor([a, b]);
    const span = makeSpan();
    const liveSpan = {} as Span;
    const ctx = context.active();

    fan.onStart(liveSpan, ctx);
    fan.onEnd(span);
    await expect(fan.forceFlush()).resolves.toBeUndefined();
    await expect(fan.shutdown()).resolves.toBeUndefined();

    expect(a.started).toEqual([{ span: liveSpan, ctx }]);
    expect(b.started).toEqual([{ span: liveSpan, ctx }]);
    expect(a.ended).toEqual([span]);
    expect(b.ended).toEqual([span]);
    expect(b.forceFlush).toHaveBeenCalledTimes(1);
    expect(b.shutdown).toHaveBeenCalledTimes(1);
  });

  it('FilterSpanProcessor evaluates filter with name, attributes, and isError boolean', () => {
    const next = makeSpanProcessorStub();
    const filter: CompiledFilter = {
      errorTail: false,
      span: vi.fn((item) => item.isError === true),
      log: vi.fn(() => false),
      metric: vi.fn(() => false),
    };
    const proc = new FilterSpanProcessor(next, filter);

    const okSpan = makeSpan({ attributes: { 'clubhouse.outcome': 'ok' }, status: { code: SpanStatusCode.OK } });
    const errSpan = makeSpan({ attributes: { 'clubhouse.outcome': 'error' }, status: { code: SpanStatusCode.ERROR } });

    proc.onEnd(okSpan);
    proc.onEnd(errSpan);

    expect(filter.span).toHaveBeenNthCalledWith(1, { name: KNOWN_SPAN, attributes: okSpan.attributes, isError: false });
    expect(filter.span).toHaveBeenNthCalledWith(2, { name: KNOWN_SPAN, attributes: errSpan.attributes, isError: true });
    expect(next.ended).toEqual([errSpan]);
  });
});

describe('Log processors', () => {
  const scrub = createScrubber({ homeDir: '/Users/bob', username: 'bob', hostname: 'laptop' });

  it('RedactionLogProcessor drops records with missing or unknown eventName and counts drops', () => {
    const next = makeLogProcessorStub();
    const onDropped = vi.fn();
    const proc = new RedactionLogProcessor(next, { scrub, onDropped });

    proc.onEmit(makeSdkLogRecord({ eventName: undefined }));
    proc.onEmit(makeSdkLogRecord({ eventName: '' }));
    proc.onEmit(makeSdkLogRecord({ eventName: 'unknown.event' }));

    expect(onDropped).toHaveBeenCalledTimes(3);
    expect(onDropped).toHaveBeenNthCalledWith(1, 'logs', 1);
    expect(onDropped).toHaveBeenNthCalledWith(2, 'logs', 1);
    expect(onDropped).toHaveBeenNthCalledWith(3, 'logs', 1);
    expect(next.emitted).toHaveLength(0);
  });

  it('RedactionLogProcessor rewrites attributes in place, replaces body with eventName, and forwards ctx', async () => {
    const next = makeLogProcessorStub();
    const onDropped = vi.fn();
    const proc = new RedactionLogProcessor(next, { scrub, onDropped });
    const record = makeSdkLogRecord({
      eventName: KNOWN_EVENT,
      body: 'sensitive user prompt',
      attributes: {
        'clubhouse.outcome': 'ok',
        'exception.stacktrace': 'at fn /Users/bob/app.ts line 1',
        'secret.field': 'should-be-deleted',
      },
    });
    const bagRef = record.attributes;
    const ctx = context.active();

    proc.onEmit(record, ctx);
    await proc.forceFlush();
    await proc.shutdown();

    expect(onDropped).not.toHaveBeenCalled();
    expect(next.emitted).toHaveLength(1);
    expect(next.emitted[0].record).toBe(record);
    expect(next.emitted[0].ctx).toBe(ctx);
    // Snapshot taken synchronously inside next.onEmit proves sanitization happened BEFORE forwarding.
    expect(next.emitted[0].bodyAtEmit).toBe(KNOWN_EVENT);
    expect(next.emitted[0].attributesAtEmit).toEqual({
      'clubhouse.outcome': 'ok',
      'exception.stacktrace': 'at fn <home><path> line 1',
    });
    expect('secret.field' in next.emitted[0].attributesAtEmit).toBe(false);
    expect(record.attributes).toBe(bagRef);
    expect(record.attributes).toEqual({
      'clubhouse.outcome': 'ok',
      'exception.stacktrace': 'at fn <home><path> line 1',
    });
    expect('secret.field' in record.attributes).toBe(false);
    expect(record.setBody).toHaveBeenCalledWith(KNOWN_EVENT);
    expect(record.body).toBe(KNOWN_EVENT);
    expect(next.forceFlush).toHaveBeenCalledTimes(1);
    expect(next.shutdown).toHaveBeenCalledTimes(1);
  });

  it('FanOutLogProcessor forwards emit, forceFlush, and shutdown to all children even when one rejects', async () => {
    const a = makeLogProcessorStub();
    const b = makeLogProcessorStub();
    a.forceFlush.mockRejectedValueOnce(new Error('err'));
    a.shutdown.mockRejectedValueOnce(new Error('err'));
    const fan = new FanOutLogProcessor([a, b]);
    const record = makeSdkLogRecord();
    const ctx = context.active();

    fan.onEmit(record, ctx);
    await expect(fan.forceFlush()).resolves.toBeUndefined();
    await expect(fan.shutdown()).resolves.toBeUndefined();

    expect(a.emitted).toMatchObject([{ record, ctx }]);
    expect(b.emitted).toMatchObject([{ record, ctx }]);
    expect(b.forceFlush).toHaveBeenCalledTimes(1);
    expect(b.shutdown).toHaveBeenCalledTimes(1);
  });

  it('FilterLogProcessor passes eventName (or empty string) and attributes and forwards only allowed logs', () => {
    const next = makeLogProcessorStub();
    const filter: CompiledFilter = {
      errorTail: false,
      span: vi.fn(() => false),
      log: vi.fn((item) => item.name === KNOWN_EVENT),
      metric: vi.fn(() => false),
    };
    const proc = new FilterLogProcessor(next, filter);
    const keep = makeSdkLogRecord({ eventName: KNOWN_EVENT, attributes: { 'clubhouse.outcome': 'ok' } });
    const drop = makeSdkLogRecord({ eventName: undefined, attributes: {} });
    const ctx = context.active();

    proc.onEmit(keep, ctx);
    proc.onEmit(drop, ctx);

    expect(filter.log).toHaveBeenNthCalledWith(1, { name: KNOWN_EVENT, attributes: keep.attributes });
    expect(filter.log).toHaveBeenNthCalledWith(2, { name: '', attributes: drop.attributes });
    expect(next.emitted).toMatchObject([{ record: keep, ctx }]);
  });

  it('SessionCapLogProcessor enforces the log session cap', () => {
    const next = makeLogProcessorStub();
    const caps = new SessionCaps({ traces: 10, logs: 1 });
    const proc = new SessionCapLogProcessor(next, caps);
    const r1 = makeSdkLogRecord();
    const r2 = makeSdkLogRecord();
    const ctx = context.active();

    proc.onEmit(r1, ctx);
    proc.onEmit(r2, ctx);

    expect(next.emitted).toMatchObject([{ record: r1, ctx }]);
    expect(caps.dropped('logs')).toBe(1);
  });
});

describe('Observed exporters', () => {
  it('ObservedSpanExporter tees scalar attributes with hrTime ms, suppresses tracing, clears timer on success, and classifies failures', async () => {
    vi.useFakeTimers();
    const tee = new PreviewTee();
    const onFailure = vi.fn();
    const onResult = vi.fn();
    let suppressedDuringExport = false;
    let capturedCb: ((r: ExportResult) => void) | undefined;

    const inner: SpanExporter = {
      export: vi.fn((_spans, cb) => {
        suppressedDuringExport = isTracingSuppressed(context.active());
        capturedCb = cb;
      }),
      shutdown: vi.fn(async () => {}),
    };
    const exporter = new ObservedSpanExporter(inner, {
      tee,
      destination: 'azure-1',
      exportTimeoutMs: 5000,
      onFailure,
      onResult,
    });

    const span = makeSpan({
      name: KNOWN_SPAN,
      startTime: [100, 250_000_000],
      attributes: {
        str: 'ok',
        num: 42,
        bool: true,
        arr: ['skip'],
        obj: { skip: true },
        nil: null,
        undef: undefined,
      },
    });
    const cb = vi.fn();
    exporter.export([span], cb);

    expect(suppressedDuringExport).toBe(true);
    expect(tee.snapshot()).toEqual([
      {
        signal: 'traces',
        destination: 'azure-1',
        name: KNOWN_SPAN,
        time: 100_250,
        attributes: { str: 'ok', num: 42, bool: true },
      },
    ]);

    const okResult: ExportResult = { code: ExportResultCode.SUCCESS };
    capturedCb!(okResult);
    expect(cb).toHaveBeenCalledWith(okResult);
    expect(onResult).toHaveBeenCalledWith('traces', okResult);
    expect(onFailure).not.toHaveBeenCalled();

    // Advancing past timeout must not trigger timeout failure after success cleared the timer.
    vi.advanceTimersByTime(10_000);
    expect(onFailure).not.toHaveBeenCalled();

    // Failure classification (HTTP 503 -> 5xx).
    const failCb = vi.fn();
    exporter.export([span], failCb);
    const err503 = Object.assign(new Error('unavailable'), { statusCode: 503 });
    const failResult: ExportResult = { code: ExportResultCode.FAILED, error: err503 };
    capturedCb!(failResult);
    expect(onFailure).toHaveBeenCalledWith('traces', '5xx');
    expect(onResult).toHaveBeenCalledWith('traces', failResult);
    expect(failCb).toHaveBeenCalledWith(failResult);

    // forceFlush when inner lacks forceFlush resolves cleanly; shutdown delegates.
    await expect(exporter.forceFlush()).resolves.toBeUndefined();
    await exporter.shutdown();
    expect(inner.shutdown).toHaveBeenCalledTimes(1);
  });

  it('records a timeout failure at DEFAULT_EXPORT_TIMEOUT_MS and still reports a late real result', () => {
    vi.useFakeTimers();
    expect(DEFAULT_EXPORT_TIMEOUT_MS).toBe(30_000);
    const onFailure = vi.fn();
    const onResult = vi.fn();
    let capturedCb: ((r: ExportResult) => void) | undefined;

    const inner: LogRecordExporter = {
      export: vi.fn((_logs, cb) => { capturedCb = cb; }),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const hooks: ObserveHooks = { onFailure, onResult };
    const exporter = new ObservedLogExporter(inner, hooks);
    const callerCb = vi.fn();

    exporter.export([makeSdkLogRecord({ eventName: undefined, hrTime: [50, 500_000_000] })], callerCb);

    vi.advanceTimersByTime(DEFAULT_EXPORT_TIMEOUT_MS - 1);
    expect(onFailure).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith('logs', 'timeout');
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult.mock.calls[0][0]).toBe('logs');
    expect(onResult.mock.calls[0][1]).toMatchObject({
      code: ExportResultCode.FAILED,
      error: expect.objectContaining({ message: 'Export timed out', code: 'ETIMEDOUT' }),
    });
    expect(callerCb).not.toHaveBeenCalled();

    // Late result still fires onResult and callerCb.
    const lateResult: ExportResult = { code: ExportResultCode.SUCCESS };
    capturedCb!(lateResult);
    expect(onResult).toHaveBeenCalledTimes(2);
    expect(onResult).toHaveBeenLastCalledWith('logs', lateResult);
    expect(callerCb).toHaveBeenCalledWith(lateResult);

    // Custom exportTimeoutMs overrides DEFAULT_EXPORT_TIMEOUT_MS.
    const customFailure = vi.fn();
    const customExporter = new ObservedLogExporter(inner, { exportTimeoutMs: 1_500, onFailure: customFailure });
    customExporter.export([makeSdkLogRecord()], vi.fn());
    vi.advanceTimersByTime(1_499);
    expect(customFailure).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(customFailure).toHaveBeenCalledWith('logs', 'timeout');
  });

  it('ObservedLogExporter tees logs (both named and unnamed eventName) and suppresses tracing', () => {
    const tee = new PreviewTee();
    let suppressedDuringExport = false;
    const inner: LogRecordExporter = {
      export: vi.fn((_logs, cb) => {
        suppressedDuringExport = isTracingSuppressed(context.active());
        cb({ code: ExportResultCode.SUCCESS });
      }),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const exporter = new ObservedLogExporter(inner, { tee, destination: 'otlp-1', onFailure: vi.fn() });
    const namedLog = makeSdkLogRecord({
      eventName: KNOWN_EVENT,
      hrTime: [10, 5_000_000],
      attributes: { a: 'x', b: [1, 2] },
    });
    const unnamedLog = makeSdkLogRecord({
      eventName: undefined,
      hrTime: [11, 0],
      attributes: { flag: true },
    });

    exporter.export([namedLog, unnamedLog], vi.fn());

    expect(suppressedDuringExport).toBe(true);
    expect(tee.snapshot()).toEqual([
      {
        signal: 'logs',
        destination: 'otlp-1',
        name: KNOWN_EVENT,
        time: 10_005,
        attributes: { a: 'x' },
      },
      {
        signal: 'logs',
        destination: 'otlp-1',
        name: '',
        time: 11_000,
        attributes: { flag: true },
      },
    ]);
  });

  it('ObservedMetricExporter tees scalar & non-scalar data points, suppresses tracing, and preserves bound temporality/aggregation selectors', async () => {
    const tee = new PreviewTee();
    let suppressedDuringExport = false;
    const onFailure = vi.fn();

    const inner = {
      marker: 'azure-inner',
      selectAggregationTemporality(this: { marker: string }) {
        expect(this.marker).toBe('azure-inner');
        return AggregationTemporality.DELTA;
      },
      selectAggregation(this: { marker: string }) {
        expect(this.marker).toBe('azure-inner');
        return { type: 'default' } as never;
      },
      export: vi.fn((_metrics: ResourceMetrics, cb: (r: ExportResult) => void) => {
        suppressedDuringExport = isTracingSuppressed(context.active());
        cb({ code: ExportResultCode.FAILED, error: Object.assign(new Error('bad'), { statusCode: 400 }) });
      }),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    } as unknown as PushMetricExporter;

    const exporter = new ObservedMetricExporter(inner, { tee, destination: 'azure-1', onFailure });
    const metrics = makeResourceMetrics([
      {
        name: 'scope-a',
        metrics: [
          {
            name: KNOWN_METRIC,
            dataPoints: [
              { attributes: { k: 'v', bad: { nested: 1 } }, value: 7, endTime: [20, 125_000_000] },
              { attributes: { flag: false }, value: { count: 3, sum: 12 }, endTime: [21, 0] },
            ],
          },
        ],
      },
    ]);

    const cb = vi.fn();
    exporter.export(metrics, cb);

    expect(suppressedDuringExport).toBe(true);
    expect(onFailure).toHaveBeenCalledWith('metrics', '4xx');
    expect(cb).toHaveBeenCalledWith(expect.objectContaining({ code: ExportResultCode.FAILED }));
    expect(tee.snapshot()).toEqual([
      { signal: 'metrics', destination: 'azure-1', name: KNOWN_METRIC, time: 20_125, attributes: { k: 'v' }, value: 7 },
      { signal: 'metrics', destination: 'azure-1', name: KNOWN_METRIC, time: 21_000, attributes: { flag: false }, value: undefined },
    ]);

    // Bound method keeps `this` even when called detached.
    const selectTemp = exporter.selectAggregationTemporality;
    const selectAgg = exporter.selectAggregation;
    expect(selectTemp?.(0 as never)).toBe(AggregationTemporality.DELTA);
    expect(selectAgg?.(0 as never)).toEqual({ type: 'default' });

    await exporter.forceFlush();
    await exporter.shutdown();
    expect(inner.forceFlush).toHaveBeenCalledTimes(1);
    expect(inner.shutdown).toHaveBeenCalledTimes(1);
  });

  it('ForwardingMetricExporter leaves optional selectors undefined when inner exporter does not implement them', () => {
    const inner: PushMetricExporter = {
      export: vi.fn(),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const exporter = new ObservedMetricExporter(inner, { onFailure: vi.fn() });
    expect(exporter.selectAggregationTemporality).toBeUndefined();
    expect(exporter.selectAggregation).toBeUndefined();
  });
});

describe('StampSpanExporter & StampLogExporter', () => {
  const stamp: DestinationStamp = {
    attributes: {
      'clubhouse.telemetry.level': 'standard',
      'service.version': 'from-stamp-should-not-overwrite-resource',
      'clubhouse.outcome': 'from-stamp-should-not-overwrite-item',
    },
    copyResourceAttributes: ['service.version', 'enduser.pseudo.id', 'missing.resource.key', 'clubhouse.outcome'],
    dropAttributes: ['feedback.report.id', 'drop.from.stamp'],
  };

  it('StampSpanExporter copies missing resource attrs, adds missing stamp attrs, drops configured attrs on span and events without mutating original', async () => {
    const exported: ReadableSpan[][] = [];
    const inner: SpanExporter = {
      export: vi.fn((spans, cb) => {
        exported.push(spans);
        cb({ code: ExportResultCode.SUCCESS });
      }),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const exporter = new StampSpanExporter(inner, {
      ...stamp,
      attributes: { ...stamp.attributes, 'drop.from.stamp': 'gone' },
    });

    const eventWithDrop: TimedEvent = {
      name: 'exception',
      time: [1, 0],
      droppedAttributesCount: 0,
      attributes: { 'exception.type': 'Error', 'feedback.report.id': '1234' },
    };
    const eventWithoutDrop: TimedEvent = {
      name: 'exception',
      time: [2, 0],
      droppedAttributesCount: 0,
      attributes: { 'exception.type': 'RangeError' },
    };
    const span = makeSpan({
      attributes: {
        'clubhouse.outcome': 'ok',
        'feedback.report.id': 'should-be-dropped',
      },
      resourceAttributes: {
        'service.version': '1.2.3',
        'enduser.pseudo.id': '00000000-0000-4000-8000-000000000001',
        'clubhouse.outcome': 'resource-should-not-overwrite-item',
      },
      events: [eventWithDrop, eventWithoutDrop],
    });

    const cb = vi.fn();
    exporter.export([span], cb);

    expect(cb).toHaveBeenCalledWith({ code: ExportResultCode.SUCCESS });
    const out = exported[0][0];
    expect(out.attributes).toEqual({
      'clubhouse.outcome': 'ok',
      'service.version': '1.2.3',
      'enduser.pseudo.id': '00000000-0000-4000-8000-000000000001',
      'clubhouse.telemetry.level': 'standard',
    });
    expect('missing.resource.key' in out.attributes).toBe(false);
    expect('feedback.report.id' in out.attributes).toBe(false);
    expect('drop.from.stamp' in out.attributes).toBe(false);

    // Event with dropped key gets cloned & filtered; event without dropped key kept intact.
    expect(out.events[0].attributes).toEqual({ 'exception.type': 'Error' });
    expect(out.events[1]).toBe(eventWithoutDrop);

    // Original span & event are untouched (safe for other destinations).
    expect((span.attributes as Record<string, unknown>)['feedback.report.id']).toBe('should-be-dropped');
    expect((eventWithDrop.attributes as Record<string, unknown>)['feedback.report.id']).toBe('1234');

    await exporter.forceFlush();
    await exporter.shutdown();
    expect(inner.forceFlush).toHaveBeenCalledTimes(1);
    expect(inner.shutdown).toHaveBeenCalledTimes(1);
  });

  it('StampSpanExporter keeps events array untouched when dropAttributes is absent or empty', () => {
    const exported: ReadableSpan[][] = [];
    const inner: SpanExporter = {
      export: vi.fn((spans, cb) => { exported.push(spans); cb({ code: ExportResultCode.SUCCESS }); }),
      shutdown: vi.fn(async () => {}),
    };
    const exporter = new StampSpanExporter(inner, { attributes: { level: 'errors' }, copyResourceAttributes: [] });
    const events: TimedEvent[] = [{ name: 'exception', time: [1, 0], droppedAttributesCount: 0, attributes: { a: '1' } }];
    const span = makeSpan({ events });

    exporter.export([span], vi.fn());
    expect(exported[0][0].events).toBe(events);
  });

  it('StampLogExporter stamps a clean copy of every ReadableLogRecord field without mutating the original', async () => {
    const exported: ReadableLogRecord[][] = [];
    const inner: LogRecordExporter = {
      export: vi.fn((logs, cb) => {
        exported.push(logs);
        cb({ code: ExportResultCode.SUCCESS });
      }),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const exporter = new StampLogExporter(inner, stamp);
    const log = makeSdkLogRecord({
      eventName: KNOWN_EVENT,
      body: KNOWN_EVENT,
      attributes: {
        'clubhouse.outcome': 'ok',
        'feedback.report.id': 'secret-report-id',
      },
      resourceAttributes: {
        'service.version': '2.0.0',
      },
      droppedAttributesCount: 2,
    });

    const cb = vi.fn();
    exporter.export([log], cb);

    expect(cb).toHaveBeenCalledWith({ code: ExportResultCode.SUCCESS });
    const out = exported[0][0];
    expect(out).not.toBe(log);
    expect(out.hrTime).toEqual(log.hrTime);
    expect(out.hrTimeObserved).toEqual(log.hrTimeObserved);
    expect(out.spanContext).toEqual(log.spanContext);
    expect(out.severityText).toBe(log.severityText);
    expect(out.severityNumber).toBe(log.severityNumber);
    expect(out.body).toBe(KNOWN_EVENT);
    expect(out.eventName).toBe(KNOWN_EVENT);
    expect(out.resource).toBe(log.resource);
    expect(out.instrumentationScope).toBe(log.instrumentationScope);
    expect(out.droppedAttributesCount).toBe(2);
    expect(out.attributes).toEqual({
      'clubhouse.outcome': 'ok',
      'service.version': '2.0.0',
      'clubhouse.telemetry.level': 'standard',
    });
    // Original untouched.
    expect((log.attributes as Record<string, unknown>)['feedback.report.id']).toBe('secret-report-id');

    await exporter.shutdown();
    expect(inner.shutdown).toHaveBeenCalledTimes(1);
  });
});

describe('FilteredMetricExporter', () => {
  it('filters metrics per scope, drops empty scopes, and forwards remaining scopes to inner exporter', () => {
    const exported: ResourceMetrics[] = [];
    const inner: PushMetricExporter = {
      selectAggregationTemporality: vi.fn(() => AggregationTemporality.CUMULATIVE),
      export: vi.fn((metrics, cb) => {
        exported.push(metrics);
        cb({ code: ExportResultCode.SUCCESS });
      }),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const filter: CompiledFilter = {
      errorTail: false,
      span: vi.fn(() => false),
      log: vi.fn(() => false),
      metric: vi.fn((name) => name === KNOWN_METRIC),
    };
    const exporter = new FilteredMetricExporter(inner, filter);
    const input = makeResourceMetrics([
      { name: 'dropped-scope', metrics: [{ name: 'clubhouse.process.cpu' }] },
      { name: 'mixed-scope', metrics: [{ name: 'clubhouse.process.memory' }, { name: KNOWN_METRIC }] },
    ]);

    const cb = vi.fn();
    exporter.export(input, cb);

    expect(cb).toHaveBeenCalledWith({ code: ExportResultCode.SUCCESS });
    expect(exported).toHaveLength(1);
    expect(exported[0].resource).toBe(input.resource);
    expect(exported[0].scopeMetrics).toHaveLength(1);
    expect(exported[0].scopeMetrics[0].scope.name).toBe('mixed-scope');
    expect(exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name)).toEqual([KNOWN_METRIC]);
    expect(exporter.selectAggregationTemporality?.(0 as never)).toBe(AggregationTemporality.CUMULATIVE);
  });

  it('succeeds immediately without calling inner.export when all metrics are filtered out', () => {
    const inner: PushMetricExporter = {
      export: vi.fn(),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const filter: CompiledFilter = {
      errorTail: false,
      span: vi.fn(() => false),
      log: vi.fn(() => false),
      metric: vi.fn(() => false),
    };
    const exporter = new FilteredMetricExporter(inner, filter);
    const cb = vi.fn();

    exporter.export(makeResourceMetrics([{ name: 's', metrics: [{ name: KNOWN_METRIC }] }]), cb);

    expect(inner.export).not.toHaveBeenCalled();
    expect(cb).toHaveBeenCalledWith({ code: ExportResultCode.SUCCESS });
  });
});
