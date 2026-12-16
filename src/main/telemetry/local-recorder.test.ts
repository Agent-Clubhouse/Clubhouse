import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ATTR, type TelAttr } from '../../shared/telemetry/attributes';
import { createLocalRecorder, LOCAL_DIAG_PRIORITY_EVENTS, LOCAL_FORMAT_VERSION, LOCAL_GAUGE_HEARTBEAT_MS, type LocalRecorder, type LocalRecorderOptions } from './local-recorder';
import { createScrubber } from './scrubber';
import { tagError } from './types';

const SALT = Buffer.alloc(32, 7);
const HOME = '/Users/sam-tester';

interface Harness {
  rec: LocalRecorder;
  files: Map<string, string>;
  /** Every written record, in write order. */
  records: () => Array<Record<string, any>>;
  raw: () => string;
}

const recorders: LocalRecorder[] = [];

function harness(overrides: Partial<LocalRecorderOptions> = {}): Harness {
  const files = new Map<string, string>();
  const rec = createLocalRecorder({
    dir: '/logs',
    fileBase: 'run',
    level: 'standard',
    hashSalt: SALT,
    scrub: createScrubber({ homeDir: HOME, username: 'sam-tester', hostname: 'sams-laptop' }),
    session: { appVersion: '1.2.3', platform: 'darwin', arch: 'arm64', uiChrome: 'legacy' },
    flushIntervalMs: 60_000,
    appendFile: async (file, data) => {
      files.set(file, (files.get(file) ?? '') + data);
    },
    mkdir: async () => {},
    unlink: async (file) => {
      files.delete(file);
    },
    ...overrides,
  });
  recorders.push(rec);
  const raw = () => [...files.values()].join('');
  const records = () => raw().trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { rec, files, records, raw };
}

afterEach(async () => {
  for (const r of recorders.splice(0)) await r.stop();
});

const ok = (attrs: TelAttr[] = []) => ({ set: vi.fn(), attrs });

describe('local telemetry recorder', () => {
  it('flushSync writes queued lines, metrics and drops synchronously (#2335)', async () => {
    const synced = new Map<string, string>();
    const h = harness({
      maxPendingLines: 3,
      appendFileSync: (file, data) => {
        synced.set(file, (synced.get(file) ?? '') + data);
      },
      mkdirSync: () => {},
    });
    h.rec.count('clubhouse.app.startup.duration', 1.5, [ATTR.startupKind('cold')]);
    for (let i = 0; i < 5; i++) h.rec.event('clubhouse.app.config_snapshot', []);
    h.rec.flushSync();
    // Let the async path run: it must find nothing left to write.
    await h.rec.flush();
    const records = [...synced.values()].join('').trim().split('\n').map((l) => JSON.parse(l));
    expect(records.map((r) => r.t)).toEqual(expect.arrayContaining(['session', 'event', 'metric', 'dropped']));
    expect([...synced.keys()]).toEqual([path.join('/logs', 'telemetry-run.jsonl')]);
    expect(records.filter((r) => r.t === 'session')).toHaveLength(1);
    expect(records.filter((r) => r.t === 'event')).toHaveLength(2); // The session line takes one of the 3 slots.
    expect(h.rec.files()).toEqual([path.join('/logs', 'telemetry-run.jsonl')]);
    expect(h.records().filter((r) => ['session', 'event', 'metric'].includes(r.t))).toEqual([]);
  });

  it('starts each file with a versioned session line', async () => {
    const h = harness();
    await h.rec.flush();
    expect(h.records()[0]).toMatchObject({ t: 'session', v: LOCAL_FORMAT_VERSION, appVersion: '1.2.3', platform: 'darwin', level: 'standard' });
    expect([...h.files.keys()]).toEqual([path.join('/logs', 'telemetry-run.jsonl')]);
  });

  it.each(['legacy', 'v2'] as const)('says which shell the session ran in: %s', async (uiChrome) => {
    const h = harness({ session: { appVersion: '1.2.3', platform: 'darwin', arch: 'arm64', uiChrome } });
    await h.rec.flush();
    const lines = h.records();
    expect(lines[0]).toMatchObject({ t: 'session', v: LOCAL_FORMAT_VERSION, uiChrome });
    // The session line only: it isn't repeated on anything else.
    expect(lines.filter((r) => 'uiChrome' in r)).toHaveLength(1);
  });

  it('records flows and steps with durations, outcomes and parent links', async () => {
    let t = 1_000;
    const h = harness({ now: () => t });
    const outer = ok();
    const result = h.rec.wrap('clubhouse.agent.spawn', { attrs: [ATTR.orchestrator('claude-code')] }, (span) => {
      span.set(ATTR.outcome('ok'));
      t += 40;
      return h.rec.wrap('clubhouse.provider.resolve', {}, () => {
        t += 10;
        return 'done';
      })(ok());
    })(outer);
    expect(result).toBe('done');
    // The handle passed in (the SDK's, when exporting) still receives every attribute.
    expect(outer.set).toHaveBeenCalledWith(ATTR.outcome('ok'));
    await h.rec.flush();
    const spans = h.records().filter((r) => r.t === 'span');
    const step = spans.find((s) => s.name === 'clubhouse.provider.resolve')!;
    const flow = spans.find((s) => s.name === 'clubhouse.agent.spawn')!;
    expect(flow).toMatchObject({ startMs: 1_000, durationMs: 50, outcome: 'ok', attrs: { 'clubhouse.orchestrator': 'claude-code' } });
    expect(flow.parentSpanId).toBeUndefined();
    expect(step).toMatchObject({ durationMs: 10, outcome: 'ok', traceId: flow.traceId, parentSpanId: flow.spanId });
    expect(flow.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(flow.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('keeps async flow context, classification and cancellation', async () => {
    const h = harness();
    const ids: unknown[] = [];
    await h.rec.wrap('clubhouse.agent.spawn', {}, async () => {
      await Promise.resolve();
      ids.push(h.rec.activeTraceIds());
      return { exitCode: 1 };
    }, { classify: () => ({ error: 'timeout' }) })(ok());
    const ac = new AbortController();
    const p = h.rec.wrap('clubhouse.agent.run', { signal: ac.signal }, async () => {
      ac.abort();
      throw new Error('aborted');
    })(ok());
    await expect(p).rejects.toThrow('aborted');
    await h.rec.flush();
    const spans = h.records().filter((r) => r.t === 'span');
    expect(spans[0]).toMatchObject({ name: 'clubhouse.agent.spawn', outcome: 'error', errorType: 'timeout' });
    expect(ids[0]).toMatchObject({ traceId: spans[0].traceId, spanId: spans[0].spanId });
    expect(spans[1]).toMatchObject({ name: 'clubhouse.agent.run', outcome: 'cancelled' });
    expect(h.rec.activeTraceIds()).toBeUndefined();
  });

  it('records a thrown error as an error span plus a message-free, scrubbed exception', async () => {
    const h = harness();
    const err = tagError(new Error(`secret prompt text in ${HOME}/project/notes.md`), 'spawn_failed');
    err.stack = `Error: secret prompt text\n    at spawnAgent (${HOME}/src/Clubhouse/agent-system.ts:98:7)\n    at C:\\Users\\sam-tester\\app\\main.js:1:2`;
    expect(() => h.rec.wrap('clubhouse.agent.spawn', {}, () => {
      throw err;
    })(ok())).toThrow(err);
    await h.rec.flush();
    const [span] = h.records().filter((r) => r.t === 'span');
    const [ex] = h.records().filter((r) => r.t === 'exception');
    expect(span).toMatchObject({ outcome: 'error', errorType: 'spawn_failed' });
    expect(ex).toMatchObject({
      type: 'Error',
      traceId: span.traceId,
      spanId: span.spanId,
      attrs: { 'clubhouse.exception.origin': 'main', 'clubhouse.exception.handled': false },
    });
    expect(ex.stack).toBe('at spawnAgent (agent-system.ts:98:7)\nat main.js:1:2');
    const raw = h.raw();
    expect(raw).not.toContain('secret');
    expect(raw).not.toContain('sam-tester');
    expect(raw).not.toContain('/Users');
    expect(raw).not.toContain('notes.md');
  });

  it('applies the registry: unknown keys dropped, enums bounded, ids hashed', async () => {
    const h = harness();
    h.rec.event('clubhouse.telemetry.test', [
      ATTR.agentIdHash('agent-raw-id'),
      ATTR.orchestrator('not-a-real-cli' as never),
      { key: 'user.home', kind: 'enum', value: HOME } as TelAttr,
    ], { severity: 'warn' });
    await h.rec.flush();
    const [ev] = h.records().filter((r) => r.t === 'event');
    expect(ev).toMatchObject({ name: 'clubhouse.telemetry.test', severity: 'warn' });
    expect(ev.attrs['clubhouse.agent.id_hash']).toMatch(/^[0-9a-f]{16}$/);
    expect(ev.attrs['clubhouse.orchestrator']).toBe('other');
    expect(ev.attrs['user.home']).toBeUndefined();
    expect(h.raw()).not.toContain('agent-raw-id');
    expect(ev.traceId).toBeUndefined();
  });

  it('records an event under a given trace, else the active flow (#2524)', async () => {
    const h = harness();
    const given = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' };
    h.rec.event('clubhouse.feedback.submitted', [], { trace: given });
    h.rec.wrap('clubhouse.agent.spawn', {}, () => {
      h.rec.event('clubhouse.feedback.submitted', [], { trace: given });
      h.rec.event('clubhouse.feedback.delivered', [], { trace: { traceId: 'not-hex', spanId: 'x' } });
      return { exitCode: 0 };
    })(ok());
    h.rec.event('clubhouse.feedback.connected', [], { trace: { traceId: given.traceId, spanId: 'short' } });
    await h.rec.flush();
    const [span] = h.records().filter((r) => r.t === 'span');
    const events = h.records().filter((r) => r.t === 'event');
    expect(events.map((e) => [e.name, e.traceId, e.spanId])).toEqual([
      ['clubhouse.feedback.submitted', given.traceId, given.spanId],
      ['clubhouse.feedback.submitted', given.traceId, given.spanId],
      ['clubhouse.feedback.delivered', span.traceId, span.spanId],
      ['clubhouse.feedback.connected', undefined, undefined],
    ]);
  });

  it('skips Detailed-only spans at its Standard level', async () => {
    const h = harness();
    expect(h.rec.wrap('clubhouse.ipc.invoke', {}, () => 1)(ok())).toBe(1);
    await h.rec.flush();
    expect(h.records().some((r) => r.t === 'span')).toBe(false);
  });

  it('aggregates metrics per interval instead of writing each call', async () => {
    let t = 0;
    const h = harness({ now: () => t });
    for (let i = 0; i < 1_000; i++) h.rec.count('clubhouse.app.sessions', 1, [ATTR.startupKind('cold')]);
    h.rec.count('clubhouse.app.startup.duration', 2);
    h.rec.count('clubhouse.app.startup.duration', 5);
    h.rec.count('clubhouse.process.eventloop.delay.p99', 0.1);
    h.rec.count('clubhouse.process.eventloop.delay.p99', 0.3);
    // A dimension the metric doesn't declare is dropped, like the SDK's views.
    h.rec.count('clubhouse.app.sessions', 1, [ATTR.startupKind('cold'), ATTR.agentIdHash('a')]);
    t = 60_000;
    await h.rec.flush();
    const metrics = h.records().filter((r) => r.t === 'metric');
    expect(metrics).toHaveLength(3);
    expect(metrics.find((m) => m.name === 'clubhouse.app.sessions')).toMatchObject({
      kind: 'counter', sum: 1_001, attrs: { 'clubhouse.startup.kind': 'cold' }, startMs: 0, durationMs: 60_000,
    });
    expect(metrics.find((m) => m.name === 'clubhouse.app.startup.duration')).toMatchObject({ kind: 'histogram', unit: 's', count: 2, sum: 7, min: 2, max: 5 });
    expect(metrics.find((m) => m.name === 'clubhouse.process.eventloop.delay.p99')).toMatchObject({ kind: 'gauge', value: 0.3 });
  });

  it('writes a gauge only when its value changes, plus a heartbeat every 15 minutes, per series (#3125)', async () => {
    let t = 0;
    const h = harness({ now: () => t });
    const minute = (p99: number, browserCpu: number, rendererCpu: number) => {
      h.rec.count('clubhouse.process.eventloop.delay.p99', p99);
      h.rec.count('clubhouse.process.cpu', browserCpu, [ATTR.processType('browser')]);
      h.rec.count('clubhouse.process.cpu', rendererCpu, [ATTR.processType('renderer')]);
      h.rec.count('clubhouse.app.sessions', 1, [ATTR.startupKind('cold')]);
    };
    // 20 one-minute windows: p99 is 0.3 throughout except 0.5 in window 3; browser CPU never changes; renderer CPU changes every window.
    for (let w = 1; w <= 20; w++) {
      minute(w === 3 ? 0.5 : 0.3, 4, w);
      t = w * 60_000;
      await h.rec.flush();
    }
    const metrics = h.records().filter((r) => r.t === 'metric');
    const at = (name: string, type?: string) => metrics
      .filter((m) => m.name === name && (type === undefined || m.attrs['clubhouse.process.type'] === type))
      .map((m) => [Date.parse(m.ts) / 60_000, m.value ?? m.sum]);
    expect(at('clubhouse.process.eventloop.delay.p99')).toEqual([[1, 0.3], [3, 0.5], [4, 0.3], [19, 0.3]]);
    expect(at('clubhouse.process.cpu', 'browser')).toEqual([[1, 4], [16, 4]]);
    expect(at('clubhouse.process.cpu', 'renderer')).toHaveLength(20);
    // Counters keep one line per window with data.
    expect(at('clubhouse.app.sessions')).toHaveLength(20);
    // The heartbeat follows the constant, and the session line says what a gap means.
    expect(LOCAL_GAUGE_HEARTBEAT_MS).toBe(15 * 60_000);
    expect(h.records()[0]).toMatchObject({ t: 'session', gaugeHeartbeatMs: LOCAL_GAUGE_HEARTBEAT_MS });
  });

  it('writes a gauge again once a window passes with no observation and it comes back changed, and starts every run with each value (#3125)', async () => {
    let t = 0;
    const first = harness({ now: () => t, gaugeHeartbeatMs: 10 * 60_000 });
    first.rec.count('clubhouse.projects.count', 3);
    t = 60_000;
    await first.rec.flush();
    // A window with no observation writes nothing for the series.
    t = 120_000;
    await first.rec.flush();
    first.rec.count('clubhouse.projects.count', 3);
    t = 180_000;
    await first.rec.flush();
    first.rec.count('clubhouse.projects.count', 4);
    t = 240_000;
    await first.rec.flush();
    expect(first.records().filter((r) => r.t === 'metric').map((m) => m.value)).toEqual([3, 4]);
    // A new run knows nothing of the old one's lines, so its first window writes the value.
    const second = harness({ now: () => t, fileBase: 'run2' });
    second.rec.count('clubhouse.projects.count', 4);
    t = 300_000;
    await second.rec.flush();
    expect(second.records().filter((r) => r.t === 'metric').map((m) => m.value)).toEqual([4]);
  });

  it('rotates to a new chunk at the chunk size', async () => {
    const onRotate = vi.fn();
    const h = harness({ maxChunkBytes: 400, onRotate });
    for (let i = 0; i < 20; i++) h.rec.event('clubhouse.telemetry.test');
    await h.rec.flush();
    const names = [...h.files.keys()];
    expect(names[0]).toBe(path.join('/logs', 'telemetry-run.jsonl'));
    expect(names[1]).toBe(path.join('/logs', 'telemetry-run.1.jsonl'));
    for (const [, data] of h.files) expect(Buffer.byteLength(data)).toBeLessThanOrEqual(400);
    expect(onRotate).toHaveBeenCalled();
    expect(h.rec.files()).toEqual(names);
  });

  it('keeps recording past the run budget, evicting the oldest chunks (#2297)', async () => {
    const h = harness({ maxChunkBytes: 400, maxSessionBytes: 1_500 });
    for (let round = 0; round < 10; round++) {
      for (let i = 0; i < 10; i++) h.rec.event('clubhouse.telemetry.test', [], { severity: round === 9 ? 'fatal' : 'info' });
      await h.rec.flush();
    }
    const names = [...h.files.keys()];
    // The first chunks are gone, later ones remain, in order.
    expect(names).not.toContain(path.join('/logs', 'telemetry-run.jsonl'));
    expect(names).not.toContain(path.join('/logs', 'telemetry-run.1.jsonl'));
    expect(h.rec.files()).toEqual(names);
    // The total stays within the budget plus at most the chunk being written.
    const total = [...h.files.values()].reduce((sum, d) => sum + Buffer.byteLength(d), 0);
    expect(total).toBeLessThanOrEqual(1_500 + 400);
    const records = h.records();
    // The tail survived: the last round's events are all there.
    expect(records.filter((r) => r.severity === 'fatal')).toHaveLength(10);
    const evicted = records.filter((r) => r.t === 'evicted');
    expect(evicted.length).toBeGreaterThan(0);
    expect(evicted[0]).toMatchObject({ maxBytes: 1_500 });
    expect(evicted[0].files).toBeGreaterThan(0);
    expect(evicted[0].bytes).toBeGreaterThan(0);
    expect(records.some((r) => r.t === 'capped')).toBe(false);
  });

  it('never evicts the chunk being written, even when it alone passes the budget', async () => {
    const h = harness({ maxChunkBytes: 10_000, maxSessionBytes: 100 });
    for (let i = 0; i < 5; i++) h.rec.event('clubhouse.telemetry.test');
    await h.rec.flush();
    expect([...h.files.keys()]).toEqual([path.join('/logs', 'telemetry-run.jsonl')]);
    expect(h.records().filter((r) => r.t === 'event')).toHaveLength(5);
  });

  it('applies the item caps per window, so a long run keeps its tail', async () => {
    let t = 0;
    vi.useFakeTimers();
    try {
      const h = harness({ now: () => t, sessionCaps: { traces: 50_000, logs: 2 }, capsWindowMs: 1_000, flushIntervalMs: 500 });
      for (let i = 0; i < 4; i++) h.rec.event('clubhouse.telemetry.test');
      t = 1_000;
      await vi.advanceTimersByTimeAsync(500);
      h.rec.event('clubhouse.telemetry.test', [], { severity: 'fatal' });
      await h.rec.flush();
      const records = h.records();
      expect(records.filter((r) => r.t === 'event')).toHaveLength(3);
      expect(records.find((r) => r.severity === 'fatal')).toBeDefined();
      expect(records.find((r) => r.t === 'dropped')).toMatchObject({ logs: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps queued lines and per-run record counts, and reports drops on stop', async () => {
    const h = harness({ maxPendingLines: 1_000, sessionCaps: { traces: 2, logs: 3 } });
    for (let i = 0; i < 5; i++) h.rec.wrap('clubhouse.agent.spawn', {}, () => i)(ok());
    for (let i = 0; i < 5; i++) h.rec.event('clubhouse.telemetry.test');
    await h.rec.stop();
    const records = h.records();
    expect(records.filter((r) => r.t === 'span')).toHaveLength(2);
    expect(records.filter((r) => r.t === 'event')).toHaveLength(3);
    expect(records[records.length - 1]).toMatchObject({ t: 'dropped', traces: 3, logs: 2, lines: 0 });
  });

  it('drops lines past the pending limit rather than growing memory', async () => {
    const append = vi.fn(async () => {});
    const h = harness({ maxPendingLines: 5, appendFile: append });
    // The session line plus four events fill the queue; the rest are dropped.
    for (let i = 0; i < 3; i++) h.rec.event('clubhouse.telemetry.test');
    expect(append).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) h.rec.event('clubhouse.telemetry.test');
    await h.rec.flush();
    const written = append.mock.calls.map((c) => (c as unknown as [string, string])[1]).join('');
    const lines = written.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.filter((l) => l.t !== 'dropped')).toHaveLength(5);
    expect(lines[lines.length - 1]).toMatchObject({ t: 'dropped', lines: 2 });
  });

  it('records replayed spans and trees with the root as parent', async () => {
    const h = harness();
    h.rec.replayTree({
      root: { name: 'clubhouse.app.startup', startMs: 0, endMs: 900, attrs: [ATTR.startupKind('cold')], outcome: 'ok' },
      children: [{ name: 'clubhouse.app.startup.main_ready', startMs: 0, endMs: 300, attrs: [], outcome: 'ok' }],
    });
    h.rec.replaySpan({ name: 'clubhouse.agent.run', startMs: 10, endMs: 30, attrs: [], outcome: 'error', errorType: 'timeout' });
    await h.rec.flush();
    const spans = h.records().filter((r) => r.t === 'span');
    const root = spans.find((s) => s.name === 'clubhouse.app.startup')!;
    expect(spans.find((s) => s.name === 'clubhouse.app.startup.main_ready')).toMatchObject({ parentSpanId: root.spanId, traceId: root.traceId, durationMs: 300 });
    expect(spans.find((s) => s.name === 'clubhouse.agent.run')).toMatchObject({ durationMs: 20, outcome: 'error', errorType: 'timeout' });
  });

  it('reports drops on every flush, not only on stop, as deltas', async () => {
    const h = harness({ sessionCaps: { traces: 50_000, logs: 1 } });
    h.rec.event('clubhouse.telemetry.test');
    h.rec.event('clubhouse.telemetry.test');
    await h.rec.flush();
    h.rec.event('clubhouse.telemetry.test');
    await h.rec.flush();
    expect(h.records().filter((r) => r.t === 'dropped')).toEqual([
      expect.objectContaining({ logs: 1, traces: 0, lines: 0 }),
      expect.objectContaining({ logs: 1 }),
    ]);
  });

  it('writes a whole metric window even past the pending line limit', async () => {
    const h = harness({ maxPendingLines: 5 });
    for (let i = 0; i < 20; i++) h.rec.count('clubhouse.app.startup.duration', i, [ATTR.startupKind(i % 2 ? 'cold' : 'after_update')]);
    for (let i = 0; i < 20; i++) h.rec.count('clubhouse.app.sessions', 1, [ATTR.startupKind('cold')]);
    h.rec.count('clubhouse.process.eventloop.delay.p99', 1);
    h.rec.count('clubhouse.process.eventloop.delay.max', 1);
    await h.rec.flush();
    expect(h.records().filter((r) => r.t === 'metric')).toHaveLength(5);
  });

  it('survives out-of-range times from a renderer', async () => {
    const h = harness();
    expect(() => h.rec.replaySpan({ name: 'clubhouse.agent.kill', startMs: 9e15, endMs: 9e15, attrs: [], outcome: 'ok' })).not.toThrow();
    await h.rec.flush();
    expect(h.records().find((r) => r.t === 'span')?.ts).toMatch(/^\d{4}-/);
  });

  it('never throws when the disk write fails', async () => {
    const h = harness({ appendFile: async () => {
      throw new Error('EACCES');
    } });
    h.rec.event('clubhouse.telemetry.test');
    await expect(h.rec.flush()).resolves.toBeUndefined();
    await expect(h.rec.stop()).resolves.toBeUndefined();
  });

  it('stops recording after stop()', async () => {
    const h = harness();
    await h.rec.stop();
    const before = h.raw();
    h.rec.event('clubhouse.telemetry.test');
    expect(h.rec.wrap('clubhouse.agent.spawn', {}, () => 3)(ok())).toBe(3);
    await h.rec.flush();
    expect(h.raw()).toBe(before);
  });
});

describe('local recorder diag lines (#2299)', () => {
  const line = (msg: string, level: 'debug' | 'info' | 'warn' | 'error' = 'info') => ({ ns: 'core:pty', level, msg });

  it('writes diag lines to the same file as the signals', async () => {
    let t = Date.parse('2026-10-19T10:00:00.000Z');
    const h = harness({ now: () => t });
    h.rec.event('clubhouse.telemetry.test');
    t += 5;
    h.rec.writeDiag({ ...line('PTY exited', 'error'), meta: { exitCode: 1 } });
    h.rec.writeDiag({ ...line('renderer line'), window: 'popout' });
    await h.rec.flush();
    expect([...h.files.keys()]).toEqual([path.join('/logs', 'telemetry-run.jsonl')]);
    const records = h.records();
    expect(records.map((r) => r.t)).toEqual(['session', 'event', 'diag', 'diag']);
    expect(records[2]).toEqual({ t: 'diag', ts: '2026-10-19T10:00:00.005Z', ns: 'core:pty', level: 'error', msg: 'PTY exited', meta: { exitCode: 1 } });
    expect(records[3]).toMatchObject({ window: 'popout' });
  });

  it('adds traceId/spanId to a diag line only while a flow is active', async () => {
    const h = harness();
    h.rec.writeDiag(line('no span'));
    await h.rec.wrap('clubhouse.agent.spawn', {}, async () => {
      h.rec.writeDiag(line('in span'));
      return 'done';
    })(ok());
    await h.rec.flush();
    const flow = h.records().find((r) => r.t === 'span')!;
    const diag = h.records().filter((r) => r.t === 'diag');
    expect(diag[0]).not.toHaveProperty('traceId');
    expect(diag[1]).toMatchObject({ msg: 'in span', traceId: flow.traceId, spanId: flow.spanId });
  });

  it('rotates and evicts diag lines with the signals, under one run budget', async () => {
    const onRotate = vi.fn();
    const h = harness({ maxChunkBytes: 400, maxSessionBytes: 1_500, onRotate });
    for (let round = 0; round < 10; round++) {
      h.rec.event('clubhouse.telemetry.test');
      for (let i = 0; i < 4; i++) h.rec.writeDiag(line(`diag ${round}.${i} ${'x'.repeat(40)}`));
      await h.rec.flush();
    }
    expect(onRotate).toHaveBeenCalled();
    expect(h.rec.files().length).toBeGreaterThan(1);
    // Every chunk on disk is one of this run's, with mixed lines, and the oldest went.
    const records = h.records();
    expect(records.some((r) => r.t === 'evicted')).toBe(true);
    expect(records.some((r) => r.t === 'event')).toBe(true);
    expect(records.filter((r) => r.t === 'diag').at(-1)).toMatchObject({ msg: expect.stringContaining('diag 9.3') });
    expect(records.some((r) => r.t === 'diag' && r.msg.startsWith('diag 0.0'))).toBe(false);
    const total = [...h.files.values()].reduce((n, d) => n + Buffer.byteLength(d), 0);
    expect(total).toBeLessThanOrEqual(1_500 + 400 + 200);
  });

  it('drops debug first, then info, under its byte budget, and reports the drops', async () => {
    const h = harness({ diagWindowBytes: 1_000 });
    const msg = 'y'.repeat(40);
    const writeAll = (level: 'debug' | 'info' | 'warn') => {
      for (let i = 0; i < 20; i++) h.rec.writeDiag(line(`${level} ${msg}`, level));
    };
    writeAll('debug');
    writeAll('info');
    writeAll('warn');
    await h.rec.flush();
    const diag = h.records().filter((r) => r.t === 'diag');
    const bytes = (lvl: string) => diag.filter((r) => r.level === lvl).length;
    // ~90 bytes a line: debug stops near half the budget, info near 80 %, warn uses the rest.
    expect(bytes('debug')).toBeGreaterThan(0);
    expect(bytes('debug')).toBeLessThanOrEqual(6);
    expect(bytes('info')).toBeGreaterThan(0);
    expect(bytes('warn')).toBeGreaterThan(0);
    const written = h.records().filter((r) => r.t === 'diag').reduce((n, r) => n + JSON.stringify(r).length + 1, 0);
    expect(written).toBeLessThanOrEqual(1_000);
    expect(h.records().find((r) => r.t === 'dropped')).toMatchObject({ diag: 60 - diag.length, lines: 0 });
  });

  it('resets the diag budget with each cap window', async () => {
    let t = 0;
    const h = harness({ diagWindowBytes: 300, now: () => t, capsWindowMs: 1_000, flushIntervalMs: 10 });
    for (let i = 0; i < 10; i++) h.rec.writeDiag(line(`first window ${i}`, 'error'));
    t += 2_000;
    await vi.waitFor(() => expect(h.records().some((r) => r.t === 'dropped')).toBe(true));
    h.rec.writeDiag(line('second window', 'error'));
    await h.rec.flush();
    expect(h.records().some((r) => r.msg === 'second window')).toBe(true);
  });

  describe('priority events (#2662)', () => {
    const ACCEPTED = 'WebSocket upgrade accepted';
    const CLOSED = 'WebSocket client disconnected';
    const annex = (msg: string, level: 'info' | 'error' = 'info') => ({ ns: 'core:annex', level, msg, meta: { authType: 'mtls' } });
    const diagMsgs = (h: Harness, msg: string) => h.records().filter((r) => r.t === 'diag' && r.msg === msg);

    it('keeps a connection event after busy namespaces used the whole budget', async () => {
      const h = harness({ diagWindowBytes: 500 });
      for (let i = 0; i < 50; i++) h.rec.writeDiag(line(`noise ${i} ${'x'.repeat(40)}`, 'error'));
      h.rec.writeDiag(annex(ACCEPTED));
      h.rec.writeDiag(annex('Failed to send snapshot on connect', 'error'));
      h.rec.writeDiag(annex('Some other annex line'));
      h.rec.writeDiag(line(`still noise ${'x'.repeat(40)}`, 'error'));
      await h.rec.flush();
      expect(diagMsgs(h, ACCEPTED)).toHaveLength(1);
      expect(diagMsgs(h, 'Failed to send snapshot on connect')).toHaveLength(1);
      expect(diagMsgs(h, 'Some other annex line')).toHaveLength(0);
      expect(h.records().some((r) => r.t === 'diag' && r.msg.startsWith('still noise'))).toBe(false);
      const dropped = h.records().find((r) => r.t === 'dropped')!;
      expect(dropped.diag).toBeGreaterThan(0);
      expect(dropped).not.toHaveProperty('diagPriority');
    });

    it('only uses its reserve once the shared budget is out', async () => {
      const h = harness({ diagWindowBytes: 100_000, diagPriorityEventBytes: 200 });
      for (let i = 0; i < 20; i++) h.rec.writeDiag(annex(ACCEPTED));
      await h.rec.flush();
      expect(diagMsgs(h, ACCEPTED)).toHaveLength(20);
      expect(h.records().some((r) => r.t === 'dropped')).toBe(false);
    });

    it('bounds a storm of one event without touching the reserve of another, and counts the drops', async () => {
      const reserve = 1_000;
      const h = harness({ diagWindowBytes: 0, diagPriorityEventBytes: reserve });
      for (let i = 0; i < 500; i++) h.rec.writeDiag(annex(ACCEPTED));
      h.rec.writeDiag(annex(CLOSED));
      await h.rec.flush();
      const storm = diagMsgs(h, ACCEPTED);
      const written = storm.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r), 'utf-8') + 1, 0);
      expect(storm.length).toBeGreaterThan(0);
      expect(written).toBeLessThanOrEqual(reserve);
      expect(diagMsgs(h, CLOSED)).toHaveLength(1);
      expect(h.records().find((r) => r.t === 'dropped')).toMatchObject({ diag: 500 - storm.length, diagPriority: 500 - storm.length });
    });

    it('refills the reserve with each cap window', async () => {
      let t = 0;
      const now = vi.fn(() => t);
      const h = harness({ diagWindowBytes: 0, diagPriorityEventBytes: 200, now, capsWindowMs: 1_000, flushIntervalMs: 10 });
      for (let i = 0; i < 10; i++) h.rec.writeDiag(annex(ACCEPTED));
      await h.rec.flush();
      const first = diagMsgs(h, ACCEPTED).length;
      expect(first).toBeLessThan(10);
      t += 2_000;
      await vi.waitFor(() => expect(now.mock.results).toContainEqual({ type: 'return', value: 2_000 }));
      h.rec.writeDiag(annex(ACCEPTED));
      await h.rec.flush();
      expect(diagMsgs(h, ACCEPTED)).toHaveLength(first + 1);
    });

    it('passes the pending limit, which other diag lines may not', async () => {
      const h = harness({ maxPendingDiagLines: 1 });
      h.rec.writeDiag(line('fills the queue'));
      h.rec.writeDiag(line('over the limit'));
      h.rec.writeDiag(annex(ACCEPTED));
      await h.rec.flush();
      expect(diagMsgs(h, 'over the limit')).toHaveLength(0);
      expect(diagMsgs(h, ACCEPTED)).toHaveLength(1);
    });

    it('lists only messages Clubhouse still logs, so a reworded line loses its reserve visibly', () => {
      const sources: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) { if (entry.name !== 'vendor') walk(full); }
          else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && entry.name !== 'local-recorder.ts') sources.push(fs.readFileSync(full, 'utf-8'));
        }
      };
      walk(path.join(process.cwd(), 'src/main'));
      const all = sources.join('\n');
      const missing = Object.entries(LOCAL_DIAG_PRIORITY_EVENTS)
        .flatMap(([ns, msgs]) => msgs.map((msg) => [ns, msg]))
        .filter(([ns, msg]) => !new RegExp(`appLog\\('${ns}', '\\w+', '${msg}'`).test(all));
      expect(missing).toEqual([]);
    });
  });

  it('reports drops on each metric window, before the cap window rolls (#2662)', async () => {
    let t = 0;
    const now = vi.fn(() => t);
    const h = harness({ diagWindowBytes: 0, now, metricIntervalMs: 100, capsWindowMs: 1_000_000, flushIntervalMs: 10 });
    h.rec.writeDiag(line('dropped one', 'error'));
    t = 100;
    await vi.waitFor(() => expect(h.records().filter((r) => r.t === 'dropped')).toEqual([expect.objectContaining({ diag: 1 })]));
    // A quiet window adds nothing; the next drop is a delta.
    t = 200;
    await vi.waitFor(() => expect(now.mock.results).toContainEqual({ type: 'return', value: 200 }));
    await h.rec.flushQueued();
    expect(h.records().filter((r) => r.t === 'dropped')).toHaveLength(1);
    h.rec.writeDiag(line('dropped two', 'error'));
    h.rec.writeDiag(line('dropped three', 'error'));
    t = 300;
    await vi.waitFor(() => expect(h.records().filter((r) => r.t === 'dropped').at(-1)).toMatchObject({ diag: 2 }));
  });

  it('keeps separate pending limits, so diag and signals cannot starve each other', async () => {
    const h = harness({ maxPendingLines: 5, maxPendingDiagLines: 3 });
    for (let i = 0; i < 10; i++) h.rec.writeDiag(line(`d${i}`));
    for (let i = 0; i < 10; i++) h.rec.event('clubhouse.telemetry.test');
    await h.rec.flush();
    const records = h.records();
    expect(records.filter((r) => r.t === 'diag')).toHaveLength(3);
    // The session line counts toward the signal limit.
    expect(records.filter((r) => r.t === 'event')).toHaveLength(4);
    expect(records.find((r) => r.t === 'dropped')).toMatchObject({ diag: 7, lines: 6 });
  });

  it('counts diag lines lost to a failed write as diag drops, and dates the session at start', async () => {
    let t = Date.parse('2026-10-19T10:00:00.000Z');
    let fail = true;
    let out = '';
    const h = harness({
      signals: false,
      now: () => t,
      metricIntervalMs: 1,
      appendFile: async (_f, data) => {
        if (fail) throw new Error('EACCES');
        out += data;
      },
    });
    t += 60_000;
    h.rec.writeDiag(line('lost 1'));
    h.rec.writeDiag(line('lost 2'));
    await h.rec.flush();
    fail = false;
    h.rec.writeDiag(line('kept'));
    await h.rec.flush();
    const records = out.trim().split('\n').map((l) => JSON.parse(l));
    // The session line was lost with the first write; what reached the file reports it.
    expect(records.find((r) => r.t === 'dropped')).toMatchObject({ diag: 2, lines: 1 });
    expect(records.find((r) => r.t === 'diag')).toMatchObject({ msg: 'kept' });
  });

  it('dates a lazy session line at recorder start, not at the last metric window', async () => {
    let t = Date.parse('2026-10-19T10:00:00.000Z');
    const h = harness({ signals: false, now: () => t });
    t += 120_000;
    await h.rec.flush();
    h.rec.writeDiag(line('late first line'));
    await h.rec.flush();
    expect(h.records()[0]).toMatchObject({ t: 'session', ts: '2026-10-19T10:00:00.000Z' });
  });

  it('counts diag lines dropped upstream (renderer rate limit)', async () => {
    const h = harness();
    h.rec.noteDiagDropped(4);
    await h.rec.flush();
    expect(h.records().find((r) => r.t === 'dropped')).toMatchObject({ diag: 4, traces: 0, logs: 0, lines: 0 });
  });

  it('with signals off, writes no file until the first diag line, then marks the session', async () => {
    const h = harness({ signals: false });
    await h.rec.flush();
    expect(h.files.size).toBe(0);
    h.rec.writeDiag(line('only diag'));
    await h.rec.flush();
    expect(h.records().map((r) => r.t)).toEqual(['session', 'diag']);
    expect(h.records()[0]).toMatchObject({ v: LOCAL_FORMAT_VERSION, signals: false });
    expect(h.rec.signals).toBe(false);
  });

  it('writes nothing after stop', async () => {
    const h = harness();
    await h.rec.stop();
    const before = h.raw();
    h.rec.writeDiag(line('late'));
    await h.rec.flush();
    expect(h.raw()).toBe(before);
  });
});

describe('local-only distributed tracing', () => {
  it('continues nested request work, closes leaked request scope, and replays causal work', async () => {
    const h = harness();
    const tc = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    let late!: () => void;
    const { AsyncResource } = await import('async_hooks');
    await h.rec.withRemoteParent!(tc, async () => {
      await h.rec.wrap('clubhouse.annex.rest', {}, async () => {
        const resource = new AsyncResource('late-request');
        late = () => resource.runInAsyncScope(() => {
          expect(h.rec.activeTraceIds()).toBeUndefined();
          h.rec.wrap('clubhouse.agent.spawn', {}, () => {})(ok());
        });
        h.rec.wrap('clubhouse.agent.spawn', {}, () => {})(ok());
      })(ok());
    }, true);
    late();
    h.rec.replaySpan({ name: 'clubhouse.agent.turn', startMs: 1, endMs: 2, attrs: [], outcome: 'ok', traceparent: tc });
    await h.rec.flush();
    const spans = h.records().filter((r) => r.t === 'span');
    expect(spans).toHaveLength(4);
    expect(spans[0].traceId).toBe(tc.slice(3, 35));
    expect(spans[1].traceId).toBe(tc.slice(3, 35));
    expect(spans[2].traceId).not.toBe(tc.slice(3, 35));
    expect(spans[3].traceId).toBe(tc.slice(3, 35));
    expect(spans[3].parentSpanId).toBe(tc.slice(36, 52));
  });
});

describe('audit events (#2920)', () => {
  it('records an audit event at every level and past the event cap, with its detail and hashed ids', async () => {
    const h = harness({ level: 'errors', sessionCaps: { traces: 50_000, logs: 1 } });
    h.rec.event('clubhouse.app.safe_mode', []);
    for (let i = 0; i < 3; i++) {
      h.rec.event('clubhouse.audit.dispatcher_control', [ATTR.auditTool('connect_orchestrators'), ATTR.auditOutcome('ok'), ATTR.auditActorIdHash('dispatcher')], {
        detail: { tool: 'connect_orchestrators', requested: { two_way: true, note: 'a sentence with spaces' }, code: 'ok' },
        detailIds: { targets: ['agent-a', 'agent-b'] },
      });
    }
    // A plain standard event at level errors is still left out.
    h.rec.event('clubhouse.ui.feature_used', []);
    await h.rec.flush();
    const audits = h.records().filter((r) => r.name === 'clubhouse.audit.dispatcher_control');
    expect(audits).toHaveLength(3);
    expect(h.records().some((r) => r.name === 'clubhouse.ui.feature_used')).toBe(false);
    const [first] = audits;
    expect(first.attrs['clubhouse.audit.actor.id_hash']).toMatch(/^[0-9a-f]{16}$/);
    expect(first.detail).toEqual({ tool: 'connect_orchestrators', requested: { two_way: true }, code: 'ok', targets: [expect.stringMatching(/^[0-9a-f]{16}$/), expect.stringMatching(/^[0-9a-f]{16}$/)] });
    expect(h.raw()).not.toContain('agent-a');
    expect(h.raw()).not.toContain('a sentence');
  });

  it('flushQueued writes queued lines without ending the metric window, and exposes its salt', async () => {
    const h = harness();
    h.rec.count('clubhouse.app.sessions', 1);
    h.rec.event('clubhouse.audit.setting', [ATTR.auditOutcome('ok')], { detail: { key: 'theme' } });
    await h.rec.flushQueued();
    expect(h.records().some((r) => r.name === 'clubhouse.audit.setting')).toBe(true);
    expect(h.records().some((r) => r.t === 'metric')).toBe(false);
    expect(h.rec.hashSalt.equals(SALT)).toBe(true);
  });

  it('bounds queued audit lines at twice the pending limit, counting the rest as dropped', async () => {
    const h = harness({ maxPendingLines: 3, flushIntervalMs: 60_000 });
    // Keep the queue from draining while the burst arrives.
    for (let i = 0; i < 20; i++) h.rec.event('clubhouse.audit.setting', [ATTR.auditOutcome('refused')], { detail: { key: 'theme' } });
    await h.rec.flush();
    const audits = h.records().filter((r) => r.name === 'clubhouse.audit.setting').length;
    // The session line shares the queue: twice the limit (6) holds it and five audit lines.
    expect(audits).toBeGreaterThan(3);
    expect(audits).toBeLessThan(20);
  });

  it('scrubs detail strings: a username or hostname is left out', async () => {
    const h = harness();
    h.rec.event('clubhouse.audit.setting', [], { detail: { key: 'theme', who: 'sam-tester', host: 'sams-laptop', fine: 'light' } });
    await h.rec.flush();
    const [event] = h.records().filter((r) => r.name === 'clubhouse.audit.setting');
    expect(event.detail).toEqual({ key: 'theme', fine: 'light' });
  });
});

