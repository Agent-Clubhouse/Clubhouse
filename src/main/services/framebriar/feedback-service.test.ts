import { skipFsyncInThisFile } from '../../../../test/skip-fsync';
import { removeTestTempDir } from '../../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTestPhaseDiagnostic, traceTestPhase, type TestPhaseDiagnostic } from '../../../../test/test-phase-diagnostic';
import { createFramebriar } from '../../vendor/framebriar/adapters/node/index.mjs';
import type { Framebriar, FramebriarAccessView, FramebriarOutboxView, FramebriarIncident } from '../../vendor/framebriar/adapters/node/index.mjs';
import incidentFixture from './fixtures/incident-report-v1.json';
import { ATTR, FEEDBACK_ACCESS_STATES } from '../../../shared/telemetry/attributes';
import { setProducingRuntime } from '../../telemetry/__test-utils__/producing-runtime';
import { asyncOnlySafeStorage, bothApisSafeStorage, fakeKeychain, syncOnlySafeStorage } from '../../telemetry/__test-utils__/fake-safe-storage';
import type { TelemetryRuntime } from '../../telemetry/types';
import type { FeedbackStatus } from '../../../shared/feedback-types';
import { createDiagRedactor } from '../../telemetry/diag-redaction';
import { connectFailureClass, connectFailureText, FeedbackService, type FeedbackLog, pngSize, sdkVersion, toFeedbackStatus } from './feedback-service';

const ACCESS: FramebriarAccessView = { state: 'connected', connected: true, enrolled: true, canCapture: true, notice: null, expiresAt: '2026-11-15T00:00:00.000Z' };
const OUTBOX: FramebriarOutboxView = { state: 'available', items: 2, bytes: 1234, maxItems: 10, maxBytes: 33554432, blocked: 1, heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0, heldUnreadableBytes: 0, releaseToken: null, clearToken: null, retention: 'until-delivered-or-cleared' };
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('fake-image-bytes')]);

/** A PNG header with a real IHDR chunk (the body is never decoded). */
function pngOf(width: number, height: number, body = 'pixels'): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ihdr, Buffer.from(body)]);
}

describe('pngSize', () => {
  it('reads width and height from IHDR', () => {
    expect(pngSize(pngOf(2880, 1800))).toEqual({ width: 2880, height: 1800 });
  });
  it('returns null for anything that is not a PNG with an IHDR', () => {
    expect(pngSize(Buffer.from('GIF89a-not-a-png-at-all-really'))).toBeNull();
    expect(pngSize(PNG)).toBeNull();
    expect(pngSize(Buffer.alloc(0))).toBeNull();
  });
});

/** In-memory safeStorage with only the async API, like Electron 46 (Linux reports a real keyring). */
const safeStorage = asyncOnlySafeStorage(fakeKeychain());

describe('toFeedbackStatus', () => {
  it('maps access and outbox views', () => {
    expect(toFeedbackStatus(true, { available: true }, ACCESS, OUTBOX, ['r2', 'r1'])).toEqual({
      started: true,
      state: 'connected',
      connected: true,
      enrolled: true,
      canCapture: true,
      notice: null,
      expiresAt: '2026-11-15T00:00:00.000Z',
      storage: { available: true },
      outbox: { state: 'available', pending: 2, blocked: 1, heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0, heldUnreadableBytes: 0, releaseToken: null, clearToken: null, bytes: 1234, maxItems: 10, maxBytes: 33554432 },
      received: ['r2', 'r1'],
    });
  });

  it('never allows capture when secure storage is unavailable', () => {
    const s = toFeedbackStatus(true, { available: false, reason: 'plaintext-backend' }, ACCESS, OUTBOX, []);
    expect(s.canCapture).toBe(false);
    expect(s.storage).toEqual({ available: false, reason: 'plaintext-backend' });
    const viaAccess = toFeedbackStatus(true, { available: true }, { ...ACCESS, state: 'storage-unavailable' }, OUTBOX, []);
    expect(viaAccess).toMatchObject({ canCapture: false, storage: { available: false, reason: 'storage-unavailable' } });
  });

  it('surfaces incident capability holds without labelling them permanently rejected', () => {
    expect(toFeedbackStatus(true, { available: true }, ACCESS, { ...OUTBOX, blocked: 0, correlationWaiting: 2 }, [])).toMatchObject({
      outbox: { pending: 2, blocked: 0, correlationWaiting: 2 },
    });
  });

  it('keeps notices and expiry for a lapsed enrollment', () => {
    const s = toFeedbackStatus(true, { available: true }, { state: 'expired', connected: false, enrolled: true, canCapture: true, notice: 'expired', expiresAt: null }, OUTBOX, []);
    expect(s).toMatchObject({ connected: false, canCapture: true, notice: 'expired' });
  });

  it('hides the release token during a rejected connection, and never the clear token', () => {
    const rejected = { ...ACCESS, state: 'enrollment-response-rejected' as const, connected: false, notice: 'enrollment-response-rejected' as const };
    const held = { ...OUTBOX, heldForEnrollment: 1, heldBytes: 512, heldUnreadable: 1, heldUnreadableBytes: 512, releaseToken: 'release', clearToken: 'clear' };
    expect(toFeedbackStatus(true, { available: true }, rejected, held, []).outbox).toMatchObject({ releaseToken: null, clearToken: 'clear', heldUnreadable: 1, heldUnreadableBytes: 512 });
    expect(toFeedbackStatus(true, { available: true }, ACCESS, held, []).outbox).toMatchObject({ releaseToken: 'release', clearToken: 'clear', heldUnreadable: 1, heldUnreadableBytes: 512 });
  });

  it('passes only SDK-safe versions', () => {
    expect(sdkVersion('0.42.0-beta.1')).toBe('0.42.0-beta.1');
    expect(sdkVersion('0.42.0 beta')).toBeUndefined();
  });
});

describe('FeedbackService (fake SDK)', () => {
  function fakeSdk() {
    let access = { ...ACCESS };
    const calls: Array<[string, unknown?]> = [];
    let options: Parameters<typeof createFramebriar>[0] | undefined;
    const fb = {
      // No sync probe(): it reports safe-storage-missing on Electron 46.
      store: { probeAsync: vi.fn(async (): Promise<{ available: boolean; reason?: string }> => ({ available: true })) },
      access: {
        endpoint: 'https://fb.example', gameId: 'clubhouse',
        status: () => access,
        enrollmentState: vi.fn(async () => ({ enrollmentRef: 'ref-a', active: true })),
        onEnrollmentChange: vi.fn(() => () => {}),
        connect: vi.fn(async (inv: string) => { calls.push(['connect', inv]); access = { ...ACCESS }; return true; }),
        disconnect: vi.fn(async () => { access = { ...ACCESS, state: 'disconnected', connected: false, enrolled: false, canCapture: false }; return { forgotten: true, revoked: true }; }),
      },
      outbox: { status: () => OUTBOX },
      feedback: {
        open: vi.fn(async () => ({ png: (await options!.capture!()) as Buffer | null, capturedAt: '2026-10-17T10:00:00.000Z', enrollmentRef: 'ref-a' })),
        prepare: vi.fn(async (input: Record<string, unknown>) => ({ report: { id: 'rep-1' }, png: (input.png as Buffer | null) ?? null, input })),
        submit: vi.fn(async (_prepared: unknown) => ({ id: 'rep-1', gameId: 'clubhouse', status: 'saved-local' as const, sent: false as const, diagnostics: 'unavailable' as const })),
      },
      start: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const create = vi.fn((opts: Parameters<typeof createFramebriar>[0]) => { options = opts; return fb as unknown as Framebriar; });
    return { fb, create, calls, opts: () => options! };
  }

  function service(create: ReturnType<typeof fakeSdk>['create'], log?: FeedbackLog) {
    return new FeedbackService({ safeStorage, dataDir: '/data', appVersion: '0.42.0-beta.1', isOnline: () => true, create: create as never, now: () => Date.parse('2026-10-17T10:00:00.000Z'), log });
  }

  it('starts once with the app id, version, window capture and telemetry off', async () => {
    const { create, fb, opts } = fakeSdk();
    const s = service(create);
    await Promise.all([s.start(), s.start()]);
    await s.start();
    expect(create).toHaveBeenCalledTimes(1);
    expect(fb.start).toHaveBeenCalledTimes(1);
    expect(opts()).toMatchObject({ appId: 'clubhouse', appVersion: '0.42.0-beta.1', dataDir: '/data', telemetry: 'off' });
    expect(s.status().started).toBe(true);
  });

  it('passes the build commit to the SDK, and null when there is none (#2098)', async () => {
    const withSha = fakeSdk();
    await new FeedbackService({ safeStorage, dataDir: '/data', appVersion: '0.42.0-beta.1', buildSha: '71b4bc9d', isOnline: () => true, create: withSha.create as never }).start();
    expect(withSha.opts()).toMatchObject({ buildSha: '71b4bc9d' });
    const without = fakeSdk();
    await service(without.create).start();
    expect(without.opts()).toMatchObject({ buildSha: null });
  });

  it('sends the recent breadcrumbs with the report, at most 40 (#2098)', async () => {
    const { create, fb } = fakeSdk();
    const crumbs = Array.from({ length: 45 }, (_, i) => ({ kind: 'event' as const, atMs: 1_000 - i, code: 'view.agent' }));
    const s = new FeedbackService({ safeStorage, dataDir: '/data', appVersion: '0.42.0-beta.1', isOnline: () => true, create: create as never, breadcrumbs: () => crumbs });
    await s.send({ draftId: (await s.captureDraft(async () => PNG)).draftId, notes: 'it froze', includeScreenshot: false, scene: 'agents' });
    const context = (fb.feedback.prepare.mock.lastCall![0] as { context: { breadcrumbs: unknown[] } }).context;
    expect(context.breadcrumbs).toHaveLength(40);
    expect(context.breadcrumbs[1]).toEqual({ kind: 'event', atMs: 1_000, code: 'view.agent' });
  });

  it('reports a stopped status before start', () => {
    const { create } = fakeSdk();
    expect(service(create).status()).toMatchObject({ started: false, canCapture: false, state: 'disconnected' });
  });

  it('connects with a trimmed invitation and disconnects', async () => {
    const { create, calls } = fakeSdk();
    const s = service(create);
    expect(await s.connect('  invite-token  ')).toMatchObject({ connected: true, status: { connected: true } });
    expect(calls).toEqual([['connect', 'invite-token']]);
    expect(await s.disconnect()).toMatchObject({ forgotten: true, revoked: true, status: { connected: false, canCapture: false } });
  });

  it('captures through the given window grab and returns a data URL preview', async () => {
    const { create, fb, opts } = fakeSdk();
    const s = service(create);
    const grab = vi.fn(async () => PNG);
    const draft = await s.captureDraft(grab);
    expect(grab).toHaveBeenCalledTimes(1);
    expect(fb.feedback.open).toHaveBeenCalledTimes(1);
    expect(draft.preview).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
    expect(draft.draftId).toMatch(/^[0-9a-f-]{36}$/);
    // The SDK never captures on its own: the caller's window is the only source.
    expect(await opts().capture!()).toBeNull();
  });

  it('keeps concurrent captures from different windows apart', async () => {
    const { create, fb } = fakeSdk();
    const s = service(create);
    const other = Buffer.concat([PNG, Buffer.from('other-window')]);
    const [a, b] = await Promise.all([s.captureDraft(async () => PNG), s.captureDraft(async () => other)]);
    await s.send({ draftId: b.draftId, notes: '', includeScreenshot: true });
    expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ png: other }));
    await s.send({ draftId: a.draftId, notes: '', includeScreenshot: true });
    expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ png: PNG }));
  });

  it('rejects a failed, oversized or non-PNG capture', async () => {
    const { create } = fakeSdk();
    const s = service(create);
    await expect(s.captureDraft(async () => { throw new Error('gpu'); })).rejects.toThrow('Screenshot capture failed');
    await expect(s.captureDraft(async () => Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]))).rejects.toThrow(/too large/);
    await expect(s.captureDraft(async () => Buffer.from('not a png at all'))).rejects.toThrow(/not a PNG/);
    expect((await s.captureDraft(async () => null)).preview).toBeNull();
  });

  it('keeps at most five open drafts, dropping the oldest', async () => {
    const { create } = fakeSdk();
    const s = service(create);
    const drafts = [];
    for (let i = 0; i < 6; i++) drafts.push(await s.captureDraft(async () => PNG));
    await expect(s.send({ draftId: drafts[0].draftId, notes: 'n', includeScreenshot: true })).rejects.toThrow(/expired/);
    await expect(s.send({ draftId: drafts[5].draftId, notes: 'n', includeScreenshot: true })).resolves.toMatchObject({ status: 'saved-local' });
  });

  it('freezes the app trace at capture, including text-only review and failed-submit retry', async () => {
    const facade = await import('../../telemetry/facade');
    const trace = vi.spyOn(facade, 'currentTraceparent');
    const active = vi.spyOn(facade, 'isTelemetryActive').mockReturnValue(true);
    const original = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    trace.mockReturnValue(original);
    const { fb, create } = fakeSdk();
    const svc = service(create);
    try {
      const draft = await svc.captureDraft(async () => PNG);
      trace.mockReturnValue('00-abcdef0123456789abcdef0123456789-abcdef0123456789-01');
      fb.feedback.submit.mockRejectedValueOnce(new Error('outbox unavailable'));
      await expect(svc.send({ draftId: draft.draftId, notes: 'reviewed', includeScreenshot: false })).rejects.toThrow();
      await svc.send({ draftId: draft.draftId, notes: 'reviewed', includeScreenshot: false });
      for (const [input] of fb.feedback.prepare.mock.calls) expect(input).toMatchObject({
        traceId: original.slice(3, 35), spanId: original.slice(36, 52), png: null,
      });
    } finally { trace.mockRestore(); active.mockRestore(); await svc.shutdown(); }
  });

  it('sends with the captured screenshot, or text-only without it', async () => {
    const { create, fb } = fakeSdk();
    const s = service(create);
    const draft = await s.captureDraft(async () => PNG);
    await s.send({ draftId: draft.draftId, notes: 'broken', includeScreenshot: true, scene: 'agents' });
    expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ notes: 'broken', png: PNG, context: { scene: 'agents', breadcrumbs: [expect.objectContaining({ code: 'diagnostics.none.no_lines' })] } }));
    expect(fb.feedback.submit).toHaveBeenLastCalledWith(expect.anything(), { includeDiagnostics: false });

    const second = await s.captureDraft(async () => PNG);
    await s.send({ draftId: second.draftId, notes: 'just text', includeScreenshot: false, scene: 'Not A Code!' });
    expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ png: null, capturedAt: '2026-10-17T10:00:00.000Z', context: { scene: 'app', breadcrumbs: [expect.objectContaining({ code: 'diagnostics.none.no_lines' })] } }));
  });

  it('snapshots incident context before asynchronous startup and honors removal in text-only review', async () => {
    const { create, fb } = fakeSdk();
    let resume!: () => void;
    fb.start.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    const captureCorrelation = vi.fn(() => ({ data: {
      capturedAt: incidentFixture.incident.capturedAt, traceId: incidentFixture.traceId, spanId: incidentFixture.spanId,
      incident: structuredClone(incidentFixture.incident) as FramebriarIncident,
    }, summary: { scope: 'incident' as const, capturedAt: incidentFixture.incident.capturedAt, traceCount: 1, hostCount: 1, phoneCount: 1, connectionCount: 1 } }));
    const svc = new FeedbackService({ safeStorage, dataDir: '/data', appVersion: '1.0.0', isOnline: () => true, create: create as never, captureCorrelation });
    const opening = svc.captureDraft(async () => PNG);
    expect(captureCorrelation).toHaveBeenCalledTimes(1);
    // Start probes secure storage before it restores the enrollment.
    await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
    resume();
    const draft = await opening;
    expect(draft.correlation?.scope).toBe('incident');
    await svc.send({ draftId: draft.draftId, notes: 'reviewed', includeScreenshot: false, includeCorrelation: false });
    expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ incident: null, traceId: undefined, spanId: undefined, png: null }));
    expect(captureCorrelation).toHaveBeenCalledTimes(1);
    await svc.shutdown();
  });

  describe('several windows (#2100)', () => {
    const main = pngOf(2880, 1800, 'main');
    const popout = pngOf(1600, 1000, 'popout');

    it('captures each window with its label, the starting window first', async () => {
      const { create } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft([
        { label: 'Agent: faithful-urchin', grab: async () => popout },
        { label: 'Main window', grab: async () => main },
      ]);
      expect(draft.shots.map((x) => [x.shotId, x.label])).toEqual([['s0', 'Agent: faithful-urchin'], ['s1', 'Main window']]);
      expect(draft.preview).toBe(draft.shots[0].preview);
      expect(draft.shots[1].preview).toBe(`data:image/png;base64,${main.toString('base64')}`);
    });

    it('leaves out other windows that fail or are not PNGs, but fails when the starting window does', async () => {
      const { create } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft([
        { label: 'Main window', grab: async () => main },
        { label: 'Broken', grab: async () => { throw new Error('gone'); } },
        { label: 'Not a PNG', grab: async () => Buffer.from('nope') },
        { label: 'Blank', grab: async () => null },
        { label: 'Pop-out', grab: async () => popout },
      ]);
      expect(draft.shots.map((x) => x.label)).toEqual(['Main window', 'Pop-out']);
      expect(draft.shots.map((x) => x.shotId)).toEqual(['s0', 's4']);
      await expect(s.captureDraft([{ label: 'Main window', grab: async () => { throw new Error('gone'); } }, { label: 'Pop-out', grab: async () => popout }])).rejects.toThrow(/capture failed/);
    });

    it('sends the chosen window, and the annotated check uses that window', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft([{ label: 'Main window', grab: async () => main }, { label: 'Pop-out', grab: async () => popout }]);
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true, shotId: 's1', annotatedPng: pngOf(2880, 1800).toString('base64') })).rejects.toThrow(/doesn't match/);
      const drawn = pngOf(1600, 1000, 'popout-ink');
      await s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true, shotId: 's1', annotatedPng: drawn.toString('base64') });
      expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ png: drawn }));
    });

    it('sends the starting window without a shotId, and refuses an unknown one', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft([{ label: 'Main window', grab: async () => main }, { label: 'Pop-out', grab: async () => popout }]);
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true, shotId: 's9' })).rejects.toThrow(/no longer available/);
      await s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true });
      expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ png: main }));
    });
  });

  describe('a screenshot with the user\'s drawing (#2099)', () => {
    const captured = pngOf(2880, 1800, 'captured');
    const drawn = pngOf(2880, 1800, 'captured-with-ink');

    it('uploads the annotated PNG in place of the capture', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => captured);
      await s.send({ draftId: draft.draftId, notes: 'see the circle', includeScreenshot: true, annotatedPng: drawn.toString('base64') });
      expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ png: drawn, capturedAt: '2026-10-17T10:00:00.000Z' }));
    });

    it('leaves the drawing out of a text-only report', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => captured);
      await s.send({ draftId: draft.draftId, notes: 'text only', includeScreenshot: false, annotatedPng: drawn.toString('base64') });
      expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ png: null }));
    });

    it.each([
      ['a different shape', pngOf(1440, 1000).toString('base64'), /doesn't match/],
      ['larger', pngOf(5760, 3600).toString('base64'), /doesn't match/],
      ['not a PNG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'), /not a PNG/],
      ['over the decoded size cap', Buffer.concat([pngOf(2880, 1800), Buffer.alloc(8 * 1024 * 1024)]).toString('base64'), /too large/],
    ])('refuses a drawing that is %s, keeps the draft for a retry, and never falls back to the capture', async (_label, annotatedPng, error) => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => captured);
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true, annotatedPng })).rejects.toThrow(error);
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toMatchObject({ code: 'flattened-required' });
      expect(fb.feedback.prepare).not.toHaveBeenCalled();
      await s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true, annotatedPng: drawn.toString('base64') });
      expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ png: drawn }));
    });
  });

  it('refuses a send with no draft id or an expired one, and saves nothing', async () => {
    const { create, fb } = fakeSdk();
    const s = service(create);
    await expect(s.send({ notes: 'x', includeScreenshot: false } as never)).rejects.toMatchObject({ code: 'draft-required' });
    for (const includeScreenshot of [true, false]) {
      await expect(s.send({ draftId: '00000000-0000-4000-8000-000000000000', notes: 'x', includeScreenshot })).rejects.toMatchObject({ code: 'screenshot-expired' });
    }
    expect(fb.feedback.open).not.toHaveBeenCalled();
    expect(fb.feedback.prepare).not.toHaveBeenCalled();
    expect(fb.feedback.submit).not.toHaveBeenCalled();
  });

  describe('enrollment binding', () => {
    const changed = () => Object.assign(new Error('The enrollment changed after this report was opened'), { code: 'enrollment-changed' });

    it('passes the ref from open() to prepare() by the draft, never to the review hash or renderer', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => PNG);
      expect(JSON.stringify(draft)).not.toContain('ref-a');
      await s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: false });
      expect(fb.feedback.prepare).toHaveBeenCalledWith(expect.objectContaining({ enrollmentRef: 'ref-a', png: null }));
    });

    it.each(['prepare', 'submit'] as const)('enrollment-changed at %s: nothing cached survives, and a new draft needs a new Send', async (step) => {
      const { create, fb } = fakeSdk();
      const log = vi.fn();
      const s = new FeedbackService({ safeStorage, dataDir: '/data', appVersion: '0.42.0-beta.1', isOnline: () => true, create: create as never, log, now: () => Date.parse('2026-10-17T10:00:00.000Z') });
      const draft = await s.captureDraft(async () => PNG);
      fb.feedback.open.mockClear();
      fb.feedback[step].mockRejectedValueOnce(changed());
      const result = await s.send({ draftId: draft.draftId, notes: 'kept in the renderer', includeScreenshot: true });
      if (result.status !== 'enrollment-changed') throw new Error(`Expected a reopen, got ${result.status}`);
      expect(result.draft.draftId).not.toBe(draft.draftId);
      expect(result.draft.shots.map((shot) => shot.preview)).toEqual([draft.preview]);
      expect(fb.feedback.open).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain('kept in the renderer');
      // Only the first prepare (and submit, when it got that far) ran: no second Send was made for the user.
      expect(fb.feedback.prepare).toHaveBeenCalledTimes(1);
      expect(fb.feedback.submit).toHaveBeenCalledTimes(step === 'submit' ? 1 : 0);
      await expect(s.send({ draftId: draft.draftId, notes: 'x', includeScreenshot: true })).rejects.toMatchObject({ code: 'screenshot-expired' });
      await expect(s.send({ draftId: result.draft.draftId, notes: 'edited for the new report', includeScreenshot: true })).resolves.toMatchObject({ status: 'saved-local' });
      expect(fb.feedback.prepare).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(log.mock.calls)).not.toContain('ref-a');
    });

    it('an open() that fails keeps the draft, with nothing cached, for the next Send', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => PNG);
      fb.feedback.submit.mockRejectedValueOnce(changed());
      fb.feedback.open.mockRejectedValueOnce(changed());
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toThrow(/Choose Send again/);
      fb.feedback.prepare.mockRejectedValueOnce(changed());
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).resolves.toMatchObject({ status: 'enrollment-changed' });
      expect(fb.feedback.prepare).toHaveBeenCalledTimes(2);
    });

    it('a status read that throws while adding the held hint leaves the real error', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => PNG);
      const full = Object.assign(new Error('Local feedback storage is full'), { code: 'storage-full' });
      fb.feedback.submit.mockRejectedValueOnce(full);
      const status = vi.fn(() => { throw new Error('status broke'); });
      fb.outbox.status = status as never;
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toBe(full);
      expect(status).toHaveBeenCalled();
      expect(full.message).toBe('Local feedback storage is full');
    });

    it('adds the held hint to a full queue only', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => PNG);
      fb.outbox.status = (() => ({ ...OUTBOX, heldForEnrollment: 1 })) as never;
      fb.feedback.prepare.mockRejectedValueOnce(Object.assign(new Error('Invalid'), { code: 'invalid-input' }));
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toThrow(/^This report couldn't be saved/);
      fb.feedback.submit.mockRejectedValueOnce(Object.assign(new Error('Full.'), { code: 'storage-full' }));
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toThrow('Full. 1 held report takes up space.');
      fb.outbox.status = (() => ({ ...OUTBOX, heldForEnrollment: 2, heldUnreadable: 1 })) as never;
      fb.feedback.submit.mockRejectedValueOnce(Object.assign(new Error('Full.'), { code: 'storage-full' }));
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toThrow('Full. 2 held reports (1 with unreadable saved state) take up space.');
      fb.outbox.status = (() => ({ ...OUTBOX, heldForEnrollment: 1, heldUnreadable: 1 })) as never;
      fb.feedback.submit.mockRejectedValueOnce(Object.assign(new Error('Full.'), { code: 'storage-full' }));
      await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toThrow('Full. 1 held report (saved state unreadable) takes up space.');
    });

    it('logs an enrollment change without the ref', async () => {
      const { create, fb } = fakeSdk();
      const log = vi.fn();
      await new FeedbackService({ safeStorage, dataDir: '/data', appVersion: '0.42.0-beta.1', isOnline: () => true, create: create as never, log }).start();
      const hook = (fb.access.onEnrollmentChange.mock.calls as unknown as Array<[(change: { enrollmentRef: string | null }) => void]>)[0][0];
      hook({ enrollmentRef: 'secret-ref' });
      hook({ enrollmentRef: null });
      expect(log).toHaveBeenCalledWith('info', 'Feedback enrollment changed', { enrolled: true });
      expect(log).toHaveBeenCalledWith('info', 'Feedback enrollment changed', { enrolled: false });
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret-ref');
    });
  });

  it('refuses text-only without notes', async () => {
    const { create } = fakeSdk();
    const s = service(create);
    const draft = await s.captureDraft(async () => PNG);
    await expect(s.send({ draftId: draft.draftId, notes: '   ', includeScreenshot: false })).rejects.toThrow(/Add a note/);
  });

  it('keeps the reviewed draft when saving fails, so the user can retry', async () => {
    const { create, fb } = fakeSdk();
    const s = service(create);
    const draft = await s.captureDraft(async () => PNG);
    fb.feedback.submit.mockRejectedValueOnce(Object.assign(new Error('Local feedback storage is full'), { code: 'storage-full' }));
    await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toThrow(/full/);
    const original = fb.feedback.submit.mock.calls[0][0];
    await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).resolves.toMatchObject({ status: 'saved-local' });
    expect(fb.feedback.prepare).toHaveBeenCalledTimes(1);
    expect(fb.feedback.submit.mock.calls[1][0]).toBe(original);
    // Consumed now.
    await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: true })).rejects.toThrow(/already sent/);
    await expect(s.send({ draftId: draft.draftId, notes: 'n', includeScreenshot: false })).rejects.toThrow(/already sent/);
  });

  it('allows correcting a draft when preparation failed before any save', async () => {
    const { create, fb } = fakeSdk();
    const s = service(create);
    const draft = await s.captureDraft(async () => PNG);
    fb.feedback.prepare.mockRejectedValueOnce(new Error('Invalid reviewed input'));
    await expect(s.send({ draftId: draft.draftId, notes: 'before', includeScreenshot: true })).rejects.toThrow(/Invalid/);
    await expect(s.send({ draftId: draft.draftId, notes: 'corrected', includeScreenshot: true })).resolves.toMatchObject({ status: 'saved-local' });
    expect(fb.feedback.submit).toHaveBeenCalledTimes(1);
    expect(fb.feedback.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ notes: 'corrected' }));
  });

  it('tracks receipts as received and notifies listeners', async () => {
    const { create, opts } = fakeSdk();
    const s = service(create);
    await s.start();
    const seen: string[][] = [];
    s.onChange((st) => seen.push(st.received));
    opts().onReceipt!({ id: 'a' });
    opts().onReceipt!({ id: 'b' });
    opts().onReceipt!({ id: 'a' });
    expect(s.status().received).toEqual(['a', 'b']);
    expect(seen.at(-1)).toEqual(['a', 'b']);
  });

  describe('diagnostics log', () => {
    const INVITE = 'A'.repeat(43);
    type Entry = [string, string, Record<string, unknown> | undefined];

    function logged(create: ReturnType<typeof fakeSdk>['create'], clock = { t: 0 }) {
      const entries: Entry[] = [];
      const s = new FeedbackService({
        safeStorage, dataDir: '/data', appVersion: '0.42.0', isOnline: () => true, create: create as never,
        now: () => clock.t, log: (level, msg, meta) => entries.push([level, msg, meta]),
      });
      return { s, entries, clock, find: (msg: string | RegExp) => entries.find(([, m]) => (typeof msg === 'string' ? m === msg : msg.test(m))) };
    }

    it('logs a connect that timed out with the likely cause, never the invitation', async () => {
      const { create, fb } = fakeSdk();
      const { s, entries, clock, find } = logged(create);
      let access = { ...ACCESS, state: 'disconnected' as const, connected: false, enrolled: false, canCapture: false };
      fb.access.status = () => access as never;
      fb.access.connect.mockImplementationOnce(async () => {
        clock.t += 142_050;
        access = { ...access, state: 'connection-uncertain' as never, notice: 'connection-uncertain' };
        return false;
      });
      expect((await s.connect(`  ${INVITE}  `)).connected).toBe(false);
      expect(find('Feedback connect started')?.[2]).toEqual({ from: 'disconnected' });
      const [level, , meta] = find('Feedback connect failed')!;
      expect(level).toBe('warn');
      expect(meta).toMatchObject({ durationMs: 142_050, state: 'connection-uncertain', notice: 'connection-uncertain' });
      expect(meta!.reason).toMatch(/timed out.*retry the same one/);
      expect(JSON.stringify(entries)).not.toContain(INVITE);
    });

    it('logs a successful connect and a disconnect', async () => {
      const { create } = fakeSdk();
      const { s, find } = logged(create);
      await s.connect(INVITE);
      expect(find('Feedback connected')).toEqual(['info', 'Feedback connected', { durationMs: 0, expiresAt: ACCESS.expiresAt }]);
      await s.disconnect();
      expect(find('Feedback disconnect')).toEqual(['info', 'Feedback disconnect', { forgotten: true, revoked: true }]);
    });

    it('logs a connect that threw, and rethrows', async () => {
      const { create, fb } = fakeSdk();
      const { s, find } = logged(create);
      fb.access.connect.mockRejectedValueOnce(new Error('keychain locked'));
      await expect(s.connect(INVITE)).rejects.toThrow('keychain locked');
      expect(find('Feedback connect threw')).toEqual(['error', 'Feedback connect threw', { error: 'keychain locked', durationMs: 0 }]);
    });

    it('logs start, and a start that failed', async () => {
      const ok = fakeSdk();
      const started = logged(ok.create);
      await started.s.start();
      expect(started.find('Feedback started')).toEqual(['info', 'Feedback started', { state: 'connected', notice: null, pending: 2, blocked: 1, durationMs: 0 }]);

      const bad = fakeSdk();
      bad.fb.start.mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'busy' }));
      const failed = logged(bad.create);
      await expect(failed.s.start()).rejects.toThrow('Feedback is busy');
      expect(failed.find('Feedback start failed')).toEqual(['warn', 'Feedback start failed', { error: 'locked', code: 'busy' }]);
    });

    it('logs access transitions once each, problems at warn and in-between states at debug', async () => {
      const { create, opts } = fakeSdk();
      const { s, entries } = logged(create);
      await s.start();
      const view = (state: string, notice: string | null = null) => ({ ...ACCESS, state, notice, connected: state === 'connected' }) as FramebriarAccessView;
      opts().onAccessChange!(view('checking'));
      opts().onAccessChange!(view('connected'));
      opts().onAccessChange!(view('connected'));
      opts().onAccessChange!(view('offline'));
      opts().onAccessChange!(view('access-required', 'access-required'));
      const access = entries.filter(([, m]) => m.startsWith('Feedback access:')).map(([l, m, meta]) => [l, m, meta?.from]);
      expect(access).toEqual([
        ['debug', 'Feedback access: checking', null],
        ['info', 'Feedback access: connected', 'checking'],
        ['warn', 'Feedback access: offline', 'connected'],
        ['warn', 'Feedback access: access-required', 'offline'],
      ]);
    });

    it('logs the outbox: state, queueing, delivery, blocked reports and receipts', async () => {
      const { create, opts } = fakeSdk();
      const { s, entries } = logged(create);
      await s.start();
      const box = (over: Partial<FramebriarOutboxView>) => ({ ...OUTBOX, items: 0, blocked: 0, ...over });
      opts().onOutboxChange!(box({ state: 'available' }));
      opts().onOutboxChange!(box({ items: 1 }));
      opts().onOutboxChange!(box({ items: 0 }));
      opts().onOutboxChange!(box({ items: 1, blocked: 1 }));
      opts().onOutboxChange!(box({ state: 'storage-unavailable', items: 1, blocked: 1 }));
      opts().onReceipt!({ id: 'rep-9', status: 'accepted' });
      expect(entries.map(([l, m]) => [l, m])).toEqual(expect.arrayContaining([
        ['info', 'Feedback outbox: available'],
        ['debug', 'Feedback report queued'],
        ['debug', 'Feedback report left the outbox'],
        ['warn', 'Feedback report can\'t be delivered and stays on this computer'],
        ['warn', 'Feedback outbox: storage-unavailable'],
        ['info', 'Feedback delivered'],
      ]));
      expect(entries.find(([, m]) => m === 'Feedback delivered')?.[2]).toEqual({ id: 'rep-9', status: 'accepted' });
    });

    it('logs capture and send outcomes with sizes, never the notes', async () => {
      const { create, fb } = fakeSdk();
      const { s, entries, find } = logged(create);
      const draft = await s.captureDraft(async () => PNG);
      expect(find('Feedback screenshot captured')).toEqual(['info', 'Feedback screenshot captured', { draftId: draft.draftId, hasScreenshot: true, shots: 1, windows: 1, drafts: 1 }]);
      await expect(s.captureDraft(async () => { throw new Error('gpu'); })).rejects.toThrow();
      expect(find('Feedback capture failed')).toEqual(['warn', 'Feedback capture failed', { error: 'Screenshot capture failed', code: 'capture-failed' }]);

      await s.send({ draftId: draft.draftId, notes: 'secret words', includeScreenshot: true });
      expect(find('Feedback saved for delivery')?.[2]).toEqual({
        diagnostics: 'diagnostics.none.no_lines', draftId: draft.draftId, includeScreenshot: true, notesLength: 12, annotated: false, shotId: null, id: 'rep-1', status: 'saved-local', state: 'connected',
      });
      fb.feedback.submit.mockRejectedValueOnce(Object.assign(new Error('Local feedback storage is full'), { code: 'storage-full' }));
      await expect(s.send({ draftId: (await s.captureDraft(async () => PNG)).draftId, notes: 'more secret words', includeScreenshot: false })).rejects.toThrow();
      expect(find('Feedback send failed')?.[2]).toMatchObject({ error: 'Local feedback storage is full', code: 'storage-full', notesLength: 17 });
      expect(JSON.stringify(entries)).not.toMatch(/secret words/);
    });
  });

  describe('telemetry (#2309)', () => {
    const INVITE = 'A'.repeat(43);
    const NOTES = 'my private feedback words';
    let rt: TelemetryRuntime;
    beforeEach(() => {
      rt = { level: 'detailed', event: vi.fn(), count: vi.fn() } as unknown as TelemetryRuntime;
      setProducingRuntime(rt);
    });
    afterEach(() => setProducingRuntime(null));
    const events = () => vi.mocked(rt.event).mock.calls.map(([name, attrs]) => [name, attrs ?? []]);
    const named = (name: string) => events().filter(([n]) => n === name).map(([, a]) => a);

    it('records a capture: screenshot, shot and window counts, trigger', async () => {
      const { create } = fakeSdk();
      const s = service(create);
      await s.captureDraft([{ label: 'Main window', grab: async () => PNG }, { label: 'Pop-out', grab: async () => PNG }], 'shortcut');
      await s.captureDraft(async () => null);
      expect(named('clubhouse.feedback.captured')).toEqual([
        [ATTR.feedbackScreenshot(true), ATTR.feedbackShots(2), ATTR.feedbackWindows(2), ATTR.feedbackTrigger('shortcut')],
        [ATTR.feedbackScreenshot(false), ATTR.feedbackShots(0), ATTR.feedbackWindows(1), ATTR.feedbackTrigger('button')],
      ]);
    });

    it('records a failed capture with its error class', async () => {
      const { create } = fakeSdk();
      const s = service(create);
      await expect(s.captureDraft(async () => { throw new Error('gpu at /Users/someone'); })).rejects.toThrow();
      await expect(s.captureDraft(async () => Buffer.from('not a png at all'))).rejects.toThrow();
      expect(named('clubhouse.feedback.failed')).toEqual([
        [ATTR.feedbackStage('capture'), ATTR.feedbackError('capture-failed')],
        [ATTR.feedbackStage('capture'), ATTR.feedbackError('invalid-media')],
      ]);
    });

    it('records a submit: screenshot, annotated, shot count, access state and the report id (#2524)', async () => {
      const { create } = fakeSdk();
      const s = service(create);
      const shot = pngOf(4, 3, 'shot');
      const draft = await s.captureDraft([{ label: 'Main window', grab: async () => shot }, { label: 'Pop-out', grab: async () => shot }]);
      await s.send({ draftId: draft.draftId, notes: NOTES, includeScreenshot: true, annotatedPng: pngOf(4, 3, 'ink').toString('base64') });
      await s.send({ draftId: (await s.captureDraft(async () => null)).draftId, notes: NOTES, includeScreenshot: false });
      expect(named('clubhouse.feedback.submitted')).toEqual([
        [ATTR.feedbackScreenshot(true), ATTR.feedbackAnnotated(true), ATTR.feedbackShots(2), ATTR.feedbackAccessState('connected'), ATTR.feedbackReportId('rep-1')],
        [ATTR.feedbackScreenshot(false), ATTR.feedbackAnnotated(false), ATTR.feedbackShots(0), ATTR.feedbackAccessState('connected'), ATTR.feedbackReportId('rep-1')],
      ]);
      // A report with no trace (the fake's) emits with no event options.
      expect(vi.mocked(rt.event).mock.calls.filter(([n]) => n === 'clubhouse.feedback.submitted').map(([, , opts]) => opts)).toEqual([undefined, undefined]);
    });

    it('emits each submit under its own report trace, concurrent sends included (#2524)', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const traces = {
        first: { traceId: 'a'.repeat(32), spanId: '1'.repeat(16) },
        second: { traceId: 'b'.repeat(32), spanId: '2'.repeat(16) },
      };
      const gates = {} as Record<keyof typeof traces, () => void>;
      const opened = Object.fromEntries((Object.keys(traces) as Array<keyof typeof traces>).map((k) => [k, new Promise<void>((r) => { gates[k] = r; })]));
      fb.feedback.prepare.mockImplementation(async (input: Record<string, unknown>) => {
        const which = String(input.notes).endsWith('first') ? 'first' : 'second';
        await opened[which];
        const report = { id: `rep-${which}`, ...traces[which] };
        return { report, png: null, input };
      });
      fb.feedback.submit.mockImplementation(async (prepared: unknown) => ({
        id: (prepared as { report: { id: string } }).report.id, gameId: 'clubhouse', status: 'saved-local' as const, sent: false as const, diagnostics: 'unavailable' as const,
      }));
      const [a, b] = [await s.captureDraft(async () => null), await s.captureDraft(async () => null)];
      const first = s.send({ draftId: a.draftId, notes: `${NOTES} first`, includeScreenshot: false });
      const second = s.send({ draftId: b.draftId, notes: `${NOTES} second`, includeScreenshot: false });
      // The second finishes first, so a shared "last trace" would mislabel one of them.
      gates.second();
      await second;
      gates.first();
      await first;
      const submitted = vi.mocked(rt.event).mock.calls.filter(([n]) => n === 'clubhouse.feedback.submitted');
      expect(submitted.map(([, attrs, opts]) => [attrs?.at(-1), opts])).toEqual([
        [ATTR.feedbackReportId('rep-second'), { trace: traces.second }],
        [ATTR.feedbackReportId('rep-first'), { trace: traces.first }],
      ]);
    });

    it('records failed submits with an error class, never the message', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => PNG);
      await expect(s.send({ draftId: draft.draftId, notes: '  ', includeScreenshot: false })).rejects.toThrow();
      await expect(s.send({ draftId: (await s.captureDraft(async () => null)).draftId, notes: NOTES, includeScreenshot: true })).rejects.toThrow();
      await expect(s.send({ draftId: draft.draftId, notes: NOTES, includeScreenshot: true, shotId: 's9' })).rejects.toThrow();
      fb.feedback.submit.mockRejectedValueOnce(Object.assign(new Error('Local feedback storage is full'), { code: 'storage-full' }));
      await expect(s.send({ draftId: draft.draftId, notes: NOTES, includeScreenshot: false })).rejects.toThrow();
      fb.feedback.submit.mockRejectedValueOnce(new Error('something odd at /Users/someone'));
      await expect(s.send({ draftId: draft.draftId, notes: NOTES, includeScreenshot: false })).rejects.toThrow();
      expect(named('clubhouse.feedback.failed').map((a) => a[1])).toEqual([
        ATTR.feedbackError('notes-required'),
        ATTR.feedbackError('screenshot-expired'),
        ATTR.feedbackError('shot-unavailable'),
        ATTR.feedbackError('storage-full'),
        ATTR.feedbackError('unknown'),
      ]);
      expect(named('clubhouse.feedback.failed').every((a) => a[0].value === 'submit')).toBe(true);
    });

    it('records a Send that needed flattened bytes under its own class', async () => {
      const { create } = fakeSdk();
      const s = service(create);
      const draft = await s.captureDraft(async () => pngOf(4, 3, 'shot'));
      await expect(s.send({ draftId: draft.draftId, notes: NOTES, includeScreenshot: true, annotatedPng: Buffer.from('not an image').toString('base64') })).rejects.toMatchObject({ code: 'invalid-media' });
      await expect(s.send({ draftId: draft.draftId, notes: NOTES, includeScreenshot: true })).rejects.toMatchObject({ code: 'flattened-required' });
      expect(named('clubhouse.feedback.failed').map((a) => a[1])).toEqual([ATTR.feedbackError('invalid-media'), ATTR.feedbackError('flattened-required')]);
    });

    it('records delivery, undeliverable reports and an unusable outbox', async () => {
      const { create, opts } = fakeSdk();
      const s = service(create);
      await s.start();
      const box = (over: Partial<FramebriarOutboxView>) => ({ ...OUTBOX, items: 0, blocked: 0, ...over });
      opts().onOutboxChange!(box({ state: 'available' }));
      opts().onOutboxChange!(box({ items: 1 }));
      opts().onReceipt!({ id: 'rep-9', status: 'accepted' });
      opts().onOutboxChange!(box({ items: 1, blocked: 1 }));
      opts().onOutboxChange!(box({ state: 'storage-unavailable', items: 1, blocked: 1 }));
      expect(named('clubhouse.feedback.delivered')).toEqual([[]]);
      expect(named('clubhouse.feedback.failed')).toEqual([
        [ATTR.feedbackStage('deliver'), ATTR.feedbackError('undeliverable')],
        [ATTR.feedbackStage('deliver'), ATTR.feedbackError('storage-unavailable')],
      ]);
    });

    it('records connect success, a classified failure and a throw', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      await s.connect(INVITE);
      expect(named('clubhouse.feedback.connected')).toEqual([[]]);
      let access = { ...ACCESS, state: 'disconnected' as const, connected: false };
      fb.access.status = () => access as never;
      fb.access.connect.mockImplementationOnce(async () => { access = { ...access, state: 'access-required' as never, notice: 'access-required' }; return false; });
      await s.connect(INVITE);
      fb.access.connect.mockRejectedValueOnce(Object.assign(new Error('keychain locked'), { code: 'secure-store-unavailable' }));
      await expect(s.connect(INVITE)).rejects.toThrow();
      expect(named('clubhouse.feedback.failed')).toEqual([
        [ATTR.feedbackStage('connect'), ATTR.feedbackError('access-refused')],
        [ATTR.feedbackStage('connect'), ATTR.feedbackError('secure-store-unavailable')],
      ]);
    });

    it('records a rejected reply as its own class and notice, never as other', async () => {
      const { create, fb } = fakeSdk();
      const s = service(create);
      let access = { ...ACCESS, state: 'disconnected' as const, connected: false, noticeReason: null as string | null };
      fb.access.status = () => access as never;
      fb.access.connect.mockImplementationOnce(async () => {
        access = { ...access, state: 'enrollment-response-rejected' as never, notice: 'enrollment-response-rejected', noticeReason: 'invalid-deadline' };
        return false;
      });
      await s.connect(INVITE);
      expect(named('clubhouse.feedback.failed')).toEqual([[ATTR.feedbackStage('connect'), ATTR.feedbackError('enrollment-response-rejected')]]);
      expect(() => ATTR.feedbackNotice('enrollment-response-rejected')).not.toThrow();
      expect(FEEDBACK_ACCESS_STATES).toContain('enrollment-response-rejected');
    });

    it.each([
      ['feedback-unavailable', 'Feedback needs an enrollment', /isn't connected\. Connect in Settings, Feedback/],
      ['invalid-input', 'Invalid reviewed feedback', /couldn't be saved/],
      ['conflict', 'Local feedback identity conflict', /couldn't be saved/],
      ['some-other-code', 'Framebriar access unavailable', /^Feedback isn't available right now\.$/],
    ])('shows plain words for the SDK\'s %s, keeping the code and logging the original', async (code, raw, shown) => {
      const { create, fb } = fakeSdk();
      const log = vi.fn();
      const s = service(create, log);
      fb.feedback.open.mockRejectedValueOnce(Object.assign(new Error(raw), { code }));
      const err = await s.captureDraft(async () => PNG).catch((e: Error & { code: string }) => e) as Error & { code: string };
      expect(err.message).toMatch(shown);
      expect(err.message).not.toMatch(/Framebriar|enrollment/i);
      expect(err.code).toBe(code);
      expect(log).toHaveBeenCalledWith('warn', 'Feedback capture failed', expect.objectContaining({ error: raw, code }));
    });

    it('records a failed start', async () => {
      const { create, fb } = fakeSdk();
      fb.start.mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'busy' }));
      await expect(service(create).start()).rejects.toThrow();
      expect(named('clubhouse.feedback.failed')).toEqual([[ATTR.feedbackStage('start'), ATTR.feedbackError('busy')]]);
    });

    it('counts a start failure once when a capture or a send started it', async () => {
      for (const act of [(s: FeedbackService) => s.captureDraft(async () => PNG), (s: FeedbackService) => s.send({ draftId: '00000000-0000-4000-8000-000000000000', notes: NOTES, includeScreenshot: false })]) {
        vi.mocked(rt.event).mockClear();
        const { create, fb } = fakeSdk();
        fb.start.mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'busy' }));
        await expect(act(service(create))).rejects.toThrow();
        expect(named('clubhouse.feedback.failed')).toEqual([[ATTR.feedbackStage('start'), ATTR.feedbackError('busy')]]);
      }
    });

    it('records settled access transitions once each', async () => {
      const { create, opts } = fakeSdk();
      await service(create).start();
      const view = (state: string, notice: string | null = null) => ({ ...ACCESS, state, notice }) as FramebriarAccessView;
      opts().onAccessChange!(view('checking'));
      opts().onAccessChange!(view('disconnected'));
      opts().onAccessChange!(view('connecting'));
      opts().onAccessChange!(view('connected'));
      opts().onAccessChange!(view('connected'));
      opts().onAccessChange!(view('checking'));
      opts().onAccessChange!(view('connected'));
      opts().onAccessChange!(view('expired', 'expired'));
      // `from` is the previous settled state, never an in-between one.
      expect(named('clubhouse.feedback.access')).toEqual([
        [ATTR.feedbackAccessState('disconnected'), ATTR.feedbackAccessFrom('none'), ATTR.feedbackNotice('none')],
        [ATTR.feedbackAccessState('connected'), ATTR.feedbackAccessFrom('disconnected'), ATTR.feedbackNotice('none')],
        [ATTR.feedbackAccessState('expired'), ATTR.feedbackAccessFrom('connected'), ATTR.feedbackNotice('expired')],
      ]);
    });

    it('never puts notes, image bytes or the invitation in telemetry; the report id only as feedback.report.id', async () => {
      const { create, opts } = fakeSdk();
      const s = service(create);
      await s.connect(INVITE);
      const draft = await s.captureDraft(async () => PNG);
      const ink = PNG.toString('base64');
      await s.send({ draftId: draft.draftId, notes: NOTES, includeScreenshot: true });
      opts().onReceipt!({ id: 'rep-1' });
      const all = JSON.stringify(events());
      for (const secret of [NOTES, INVITE, ink, PNG.toString('latin1'), draft.draftId, 'data:image']) expect(all).not.toContain(secret);
      for (const [, attrs] of events()) {
        for (const a of attrs as Array<{ key: string; kind: string }>) {
          if (a.key === 'feedback.report.id') expect(a.kind).toBe('uuid');
          else expect(['enum', 'int', 'bool']).toContain(a.kind);
        }
      }
      // Only the submitted event carries it, and only the developer destination keeps it (registry).
      expect(events().filter(([, attrs]) => JSON.stringify(attrs).includes('rep-1')).map(([name]) => name)).toEqual(['clubhouse.feedback.submitted']);
    });
  });

  describe('report-id correlation (#2309)', () => {
    type Entry = [string, string, Record<string, unknown> | undefined];
    function logged(create: ReturnType<typeof fakeSdk>['create']) {
      const log: Entry[] = [];
      const s = new FeedbackService({
        safeStorage, dataDir: '/data', appVersion: '0.42.0', isOnline: () => true, create: create as never,
        log: (...e) => log.push(e),
      });
      return { s, log };
    }

    it('logs the report id when saved and when delivered, and it survives diag redaction', async () => {
      const id = '3f2b8c1e-9a4d-4e6f-b2c7-0d1e2f3a4b5c';
      const { create, fb, opts } = fakeSdk();
      fb.feedback.submit.mockResolvedValueOnce({ id, gameId: 'clubhouse', status: 'saved-local', sent: false, diagnostics: 'unavailable' });
      const { s, log } = logged(create);
      await s.send({ draftId: (await s.captureDraft(async () => PNG)).draftId, notes: 'private words', includeScreenshot: false });
      opts().onReceipt!({ id, status: 'accepted' });
      const lines = log.filter(([, m]) => m === 'Feedback saved for delivery' || m === 'Feedback delivered');
      expect(lines.map(([l, m, meta]) => [l, m, meta?.id])).toEqual([
        ['info', 'Feedback saved for delivery', id],
        ['info', 'Feedback delivered', id],
      ]);
      // appLog writes these as diag lines (#2384); the redactor must keep the id.
      const redactor = createDiagRedactor({ homeDir: '/Users/someone' });
      for (const [, , meta] of lines) expect(redactor.meta(meta!).id).toBe(id);
      expect(JSON.stringify(log)).not.toContain('private words');
    });
  });

  it('shuts the SDK down once', async () => {
    const { create, fb } = fakeSdk();
    const s = service(create);
    await s.start();
    await s.shutdown();
    await s.shutdown();
    expect(fb.shutdown).toHaveBeenCalledTimes(1);
    expect(s.isStarted).toBe(false);
  });

  it('probes secure storage before restoring the enrollment', async () => {
    const { create, fb } = fakeSdk();
    const order: string[] = [];
    fb.store.probeAsync.mockImplementation(async () => { order.push('probe'); return { available: true }; });
    fb.start.mockImplementation(async () => { order.push('start'); });
    await service(create).start();
    expect(order).toEqual(['probe', 'start']);
  });

  it('shows the probed storage state, and a failed probe as unavailable', async () => {
    const { create, fb } = fakeSdk();
    fb.store.probeAsync.mockResolvedValueOnce({ available: false, reason: 'plaintext-backend' });
    const s = service(create);
    await s.start();
    expect(s.status()).toMatchObject({ canCapture: false, storage: { available: false, reason: 'plaintext-backend' } });
    fb.store.probeAsync.mockRejectedValueOnce(new Error('boom'));
    expect(await s.currentStatus()).toMatchObject({ canCapture: false, storage: { available: false, reason: 'probe-failed' } });
    expect(await s.currentStatus()).toMatchObject({ canCapture: true, storage: { available: true } });
  });

  it('probes again on status requests and actions, and tells listeners when it changed', async () => {
    const { create, fb } = fakeSdk();
    const s = service(create);
    await s.start();
    const seen: boolean[] = [];
    s.onChange((status) => seen.push(status.storage.available));
    fb.store.probeAsync.mockResolvedValueOnce({ available: false, reason: 'encryption-unavailable' });
    await s.connect('i'.repeat(43));
    expect(seen).toEqual([false]);
    await s.currentStatus();
    expect(seen).toEqual([false, true]);
    await s.currentStatus();
    expect(seen).toEqual([false, true]);
    const before = fb.store.probeAsync.mock.calls.length;
    await s.disconnect();
    await s.captureDraft(async () => PNG).catch(() => {});
    await s.send({ draftId: '00000000-0000-4000-8000-000000000000', notes: 'x', includeScreenshot: false }).catch(() => {});
    expect(fb.store.probeAsync.mock.calls.length).toBe(before + 3);
  });

  it('drops a probe that resolves after shutdown', async () => {
    const { create, fb } = fakeSdk();
    const s = service(create);
    await s.start();
    let resolve!: (v: { available: boolean }) => void;
    fb.store.probeAsync.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const pending = s.currentStatus();
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    await s.shutdown();
    resolve({ available: false });
    expect(await pending).toMatchObject({ started: false });
  });
});

describe('FeedbackService with the vendored Framebriar SDK (mocked transport)', { timeout: 20_000 }, () => {
  // The SDK fsyncs every write and lock take. On a slow Windows disk one took 3 s of a 4 s wait. These cases
  // check what is saved and sent, not crash durability, so they skip the fsync; every other write is real.
  skipFsyncInThisFile(); // scoped to this suite: its hooks register on the enclosing describe

  let dataDir: string;
  beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-framebriar-')); });
  // Asynchronous, so a write the SDK still has in flight can finish between tries.
  afterEach(() => removeTestTempDir(dataDir));

  function observedOptions(options: Parameters<typeof createFramebriar>[0], diagnostic: TestPhaseDiagnostic) {
    return { ...options,
      onAccessChange: (view: FramebriarAccessView) => {
        diagnostic.note('accessConnected', view.connected);
        diagnostic.note('canCapture', view.canCapture);
        options.onAccessChange?.(view);
      },
      onOutboxChange: (view: FramebriarOutboxView) => {
        diagnostic.note('outboxItems', view.items);
        diagnostic.note('outboxBlocked', view.blocked);
        diagnostic.note('outboxHeld', view.heldForEnrollment);
        diagnostic.note('correlationWaiting', view.correlationWaiting ?? 0);
        options.onOutboxChange?.(view);
      },
      onReceipt: (receipt: Parameters<NonNullable<typeof options.onReceipt>>[0]) => {
        diagnostic.increment('receipts');
        options.onReceipt?.(receipt);
      },
    };
  }

  /** A tiny Framebriar service: access redeem/refresh/disconnect and two-step report upload. */
  function server(feedbackCorrelationVersion?: 1, refreshExpiresAt = new Date(Date.now() + 29 * 86400_000).toISOString()) {
    const tok = (c: string) => c.repeat(43);
    const calls: string[] = [];
    const reports = new Map<string, { report: Record<string, unknown>; media?: Buffer }>();
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const grant = () => {
      const now = Date.now();
      return { v: 1, gameId: 'clubhouse', scopeVersion: 2, token: tok('t'), refreshToken: tok('r'), feedbackCorrelationVersion,
        expiresAt: new Date(now + 50 * 60_000).toISOString(), refreshExpiresAt };
    };
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const route = `${init?.method ?? 'GET'} ${url.pathname.replace(/^\/api/, '')}`;
      const phase = route.endsWith('/redeem') ? 'redeem' : route.endsWith('/refresh') ? 'refresh'
        : route.endsWith('/disconnect') ? 'disconnect' : route === 'POST /v1/reports' ? 'report'
          : /^PUT \/v1\/reports\/[^/]+\/media$/.test(route) ? 'media' : 'unknown';
      return traceTestPhase(`transport.${phase}`, async () => {
        calls.push(route);
        if (route === 'POST /v1/access/redeem' || route === 'POST /v1/access/refresh') return json(grant());
        if (route === 'POST /v1/access/disconnect') return json({ v: 1, disconnected: true });
        if (route === 'POST /v1/reports') {
          const report = JSON.parse(String(init!.body));
          reports.set(report.id, { report });
          return json(report.media ? { id: report.id, status: 'pending', ticket: tok('k') } : { id: report.id, status: 'ready', gameId: 'clubhouse' });
        }
        const media = /^PUT \/v1\/reports\/([^/]+)\/media$/.exec(route);
        if (media) {
          reports.get(media[1])!.media = Buffer.from(init!.body as Uint8Array);
          return json({ id: media[1], status: 'ready', gameId: 'clubhouse' });
        }
        return new Response('not found', { status: 404 });
      });
    }) as typeof fetch;
    return { fetchImpl, calls, reports, refreshExpiresAt };
  }

  async function until(check: () => boolean, ms = 4000): Promise<void> {
    await vi.waitFor(
      () => {
        if (!check()) throw new Error('Timed out');
      },
      { timeout: ms, interval: 20 },
    );
  }

  /**
   * Resolves on the first status, current or emitted, where check() holds, and rejects if check()
   * throws (the service swallows listener errors). It has no budget of its own: the test's timeout
   * bounds it, and the abort lets the caller's finally shut down.
   */
  async function onServiceState(service: FeedbackService, signal: AbortSignal, check: (status: FeedbackStatus) => boolean): Promise<void> {
    let unsubscribe = () => {};
    let abort = () => {};
    try {
      await new Promise<void>((resolve, reject) => {
        const observe = (status: FeedbackStatus) => {
          try {
            if (check(status)) resolve();
          } catch (error) {
            reject(error);
          }
        };
        abort = () => reject(new Error('Timed out'));
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort, { once: true });
        unsubscribe = service.onChange(observe);
        observe(service.status());
      });
    } finally {
      unsubscribe();
      signal.removeEventListener('abort', abort);
    }
  }

  it('preserves the shared incident fixture across old-service hold, restart and capable delivery', withTestPhaseDiagnostic('sdk-incident', async (diagnostic) => {
    const old = server();
    const value = structuredClone(incidentFixture.incident);
    const options = { safeStorage, dataDir, appId: 'clubhouse', telemetry: 'off' as const,
      endpoint: 'https://fb.example/api', isOnline: () => true, capture: async () => null };
    let sdk = createFramebriar(observedOptions({ ...options, fetchImpl: old.fetchImpl,
      incidentProvider: () => value as FramebriarIncident }, diagnostic));
    try {
      await diagnostic.step('sdk.start', () => sdk.start());
      await diagnostic.step('sdk.connect', () => sdk.access.connect('i'.repeat(43)));
      const snapshot = await diagnostic.step('sdk.open', () => sdk.feedback.open());
      expect(snapshot.incident).toEqual(incidentFixture.incident);
      expect(Object.isFrozen(snapshot.incident?.traces[0])).toBe(true);
      value.traces[0].spanId = '3333333333333333';
      const prepared = await diagnostic.step('sdk.prepare-incident', () => sdk.feedback.prepare({ ...snapshot, notes: 'incident' }));
      const ack = await diagnostic.step('sdk.submit-incident', () => sdk.feedback.submit(prepared, { includeDiagnostics: false }));
      const legacy = await diagnostic.step('sdk.prepare-ordinary', async () => sdk.feedback.prepare({ ...await diagnostic.step('sdk.open', () => sdk.feedback.open()), png: null, incident: null, notes: 'ordinary report' }));
      await diagnostic.step('sdk.submit-ordinary', () => sdk.feedback.submit(legacy, { includeDiagnostics: false }));
      await diagnostic.step('poll.ordinary-upload', () => until(() => {
        diagnostic.increment('polls');
        diagnostic.note('reports', old.reports.size);
        diagnostic.note('ordinaryReported', old.reports.has(legacy.report.id));
        return old.reports.has(legacy.report.id);
      }));
      expect(old.reports.has(ack.id)).toBe(false);
      expect(sdk.outbox.status().correlationWaiting).toBe(1);
      await diagnostic.step('sdk.shutdown', () => sdk.shutdown());

      const current = server(1, old.refreshExpiresAt);
      sdk = createFramebriar(observedOptions({ ...options, fetchImpl: current.fetchImpl }, diagnostic));
      await diagnostic.step('sdk.start', () => sdk.start());
      await diagnostic.step('poll.incident-upload', () => until(() => {
        diagnostic.increment('polls');
        diagnostic.note('reports', current.reports.size);
        diagnostic.note('incidentReported', current.reports.has(ack.id));
        return current.reports.has(ack.id);
      }));
      expect(current.reports.get(ack.id)?.report).toMatchObject({
        incident: incidentFixture.incident, traceId: incidentFixture.traceId, spanId: incidentFixture.spanId,
      });
      expect(sdk.access.status().feedbackCorrelationVersion).toBe(1);
    } finally { await diagnostic.step('sdk.shutdown', () => sdk.shutdown()); }
  }));

  it('connects with an invitation, then delivers feedback with and without a screenshot', (context) => withTestPhaseDiagnostic('sdk-send', async (diagnostic) => {
    const srv = server();
    const s = new FeedbackService({
      safeStorage, dataDir, appVersion: '0.42.0-beta.1', isOnline: () => true,
      create: ((opts: Parameters<typeof createFramebriar>[0]) => createFramebriar(observedOptions({ ...opts, endpoint: 'https://fb.example/api', fetchImpl: srv.fetchImpl }, diagnostic))) as typeof createFramebriar,
    });
    try {
      await diagnostic.step('service.start', () => s.start());
      expect(s.status()).toMatchObject({ started: true, connected: false, canCapture: false });
      expect(s.telemetryExport()).toBeNull();

      const { connected, status } = await diagnostic.step('service.connect', () => s.connect('i'.repeat(43)));
      expect(connected).toBe(true);
      expect(status).toMatchObject({ connected: true, canCapture: true, storage: { available: true } });
      expect(Date.parse(status.expiresAt!)).toBeGreaterThan(Date.now() + 28 * 86400_000);
      // Only the refresh credential is on disk, encrypted.
      const stored = fs.readFileSync(path.join(dataDir, 'enrollment.json'), 'utf8');
      expect(stored).not.toContain('iiiiiiiiii');

      // Clubhouse's own telemetry can go to Framebriar now: OTLP URL, current token, feedback session.
      const exp = s.telemetryExport()!;
      expect(exp.host).toBe('fb.example');
      expect(exp.options('traces').url).toBe('https://fb.example/api/v1/otlp/v1/traces');
      expect(await exp.options('metrics').headers()).toEqual({ authorization: `Bearer ${'t'.repeat(43)}` });

      const draft = await diagnostic.step('service.capture', () => s.captureDraft(async () => PNG));
      const withShot = await diagnostic.step('service.send-shot', () => s.send({ draftId: draft.draftId, notes: 'see screenshot', includeScreenshot: true, scene: 'agents' }));
      expect(withShot.status).toBe('saved-local');
      const textOnly = await diagnostic.step('service.send-text', async () => s.send({ draftId: (await diagnostic.step('service.capture', () => s.captureDraft(async () => PNG))).draftId, notes: 'text only', includeScreenshot: false }));

      // A receipt can arrive before the outbox publishes its new count: wait for both.
      await diagnostic.step('wait.receipts-and-removal', () => onServiceState(s, context.signal, ({ received, outbox }) => {
        diagnostic.increment('polls');
        diagnostic.note('reports', srv.reports.size);
        diagnostic.note('receivedWithShot', received.includes(withShot.id));
        diagnostic.note('receivedTextOnly', received.includes(textOnly.id));
        diagnostic.note('pending', outbox.pending);
        return received.includes(withShot.id) && received.includes(textOnly.id) && outbox.pending === 0;
      }));
      expect(srv.reports.get(withShot.id)).toMatchObject({ report: { gameId: 'clubhouse', scene: 'agents', notes: 'see screenshot', appVersion: '0.42.0-beta.1' } });
      expect(srv.reports.get(withShot.id)!.media!.equals(PNG)).toBe(true);
      expect(srv.reports.get(textOnly.id)).toMatchObject({ report: { media: null, notes: 'text only' } });
      expect(srv.reports.get(textOnly.id)!.media).toBeUndefined();
      expect(s.status().outbox.pending).toBe(0);
      // Reports and telemetry share one session, so they correlate.
      expect(srv.reports.get(withShot.id)!.report.sessionId).toBe(exp.sessionId);
      // SDK 0.5.0+: a UUID v4, not `s-<24 hex>`. Clubhouse passes it through as `session.id` unparsed.
      expect(exp.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

      const out = await diagnostic.step('service.disconnect', () => s.disconnect());
      expect(out).toMatchObject({ forgotten: true, revoked: true, status: { connected: false, canCapture: false } });
      expect(s.telemetryExport()).toBeNull();
    } finally {
      await diagnostic.step('service.shutdown', () => s.shutdown());
    }
  })(context));

  it.each([
    ['async', asyncOnlySafeStorage],
    ['sync', syncOnlySafeStorage],
  ] as const)('refuses to store anything without secure storage (%s API)', async (_api, make) => {
    const srv = server();
    const s = new FeedbackService({
      safeStorage: make(fakeKeychain({ available: false })), dataDir, appVersion: '1.0.0', isOnline: () => true,
      create: ((opts: Parameters<typeof createFramebriar>[0]) => createFramebriar({ ...opts, endpoint: 'https://fb.example/api', fetchImpl: srv.fetchImpl })) as typeof createFramebriar,
    });
    try {
      await s.start();
      expect(s.status()).toMatchObject({ canCapture: false, storage: { available: false, reason: 'encryption-unavailable' } });
      await s.connect('i'.repeat(43));
      expect(s.status().canCapture).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'enrollment.json'))).toBe(false);
    } finally {
      await s.shutdown();
    }
  });

  it.each(['basic_text', 'unknown'])('refuses the Linux %s backend through the async API', async (backend) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const srv = server();
    const s = new FeedbackService({
      safeStorage: asyncOnlySafeStorage(fakeKeychain(), { backend }), dataDir, appVersion: '1.0.0', isOnline: () => true,
      create: ((opts: Parameters<typeof createFramebriar>[0]) => createFramebriar({ ...opts, endpoint: 'https://fb.example/api', fetchImpl: srv.fetchImpl })) as typeof createFramebriar,
    });
    try {
      await s.start();
      expect(s.status()).toMatchObject({ canCapture: false, storage: { available: false, reason: 'plaintext-backend' } });
      await s.connect('i'.repeat(43));
      expect(s.status().canCapture).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'enrollment.json'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      await s.shutdown();
    }
  });

  it.for([
    ['async only (Electron 46)', asyncOnlySafeStorage],
    ['both APIs (Electron 45)', bothApisSafeStorage],
  ] as const)('restores an enrollment saved through the sync API, with %s, and keeps it readable by a rollback', async ([_name, make], { signal }) => {
    const caseDir = dataDir;
    const chain = fakeKeychain();
    const srv = server();
    let failure: { error: unknown } | undefined;
    let refreshReturned = false;
    let inConnectedAccessCallback = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await srv.fetchImpl(input, init);
      if (String(input).endsWith('/refresh')) refreshReturned = true;
      return response;
    };
    const check = () => {
      if (failure) throw failure.error;
      if (signal.aborted) throw signal.reason;
    };
    const owned = async (s: FeedbackService, body: () => Promise<void>) => {
      try { check(); await body(); check(); } catch (error) { failure ??= { error }; }
      try { await s.shutdown(); } catch (error) { failure ??= { error }; }
      if (signal.aborted) failure ??= { error: signal.reason };
      if (failure) throw failure.error;
    };
    const service = (storage: typeof safeStorage | ReturnType<typeof syncOnlySafeStorage>) => new FeedbackService({
      safeStorage: storage, dataDir: caseDir, appVersion: '1.0.0', isOnline: () => true,
      create: ((opts: Parameters<typeof createFramebriar>[0]) => createFramebriar({ ...opts, endpoint: 'https://fb.example/api', fetchImpl,
        onAccessChange: (view) => {
          const previous = inConnectedAccessCallback;
          inConnectedAccessCallback = view.connected;
          try { opts.onAccessChange?.(view); } finally { inConnectedAccessCallback = previous; }
        },
      })) as typeof createFramebriar,
    });
    check();
    const before = service(syncOnlySafeStorage(chain));
    await owned(before, async () => {
      expect(await before.connect('i'.repeat(43))).toMatchObject({ connected: true });
    });
    check();
    const enrollmentFile = path.join(caseDir, 'enrollment.json');
    const written = fs.readFileSync(enrollmentFile, 'utf8');
    expect(written).not.toContain('r'.repeat(43));
    const originalRevision: unknown = JSON.parse(written).revision;
    expect(originalRevision).toBeTypeOf('string');

    const after = service(make(chain));
    await owned(after, async () => {
      type Observation = { ok: true; accessCallback: boolean; refreshReturned: boolean; persisted: boolean } | { ok: false; error: unknown };
      let settle!: (result: Observation) => void;
      let settled = false;
      // This promise never rejects unobserved if listener setup or start fails.
      const notification = new Promise<Observation>(resolve => {
        settle = (result) => { if (!settled) { settled = true; resolve(result); } };
      });
      let unsubscribe = () => {};
      let abort = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        check();
        abort = () => {
          failure ??= { error: signal.reason };
          settle({ ok: false, error: signal.reason });
        };
        signal.addEventListener('abort', abort, { once: true });
        unsubscribe = after.onChange((status) => {
          if (settled) return;
          try {
            if (!status.connected) return;
            // Capture the first event's evidence NOW. A later successful start
            // or second event must not repair a premature connected notification.
            const accessCallback = inConnectedAccessCallback;
            const refreshed = refreshReturned;
            const revision: unknown = JSON.parse(fs.readFileSync(enrollmentFile, 'utf8')).revision;
            settle({ ok: true, accessCallback, refreshReturned: refreshed, persisted: typeof revision === 'string' && revision !== originalRevision });
          } catch (error) {
            failure ??= { error };
            settle({ ok: false, error });
          }
        });
        await after.start();
        check();
        // Startup was outside the old until() allowance. Keep all four seconds
        // after it returns, even when the notification arrived during startup.
        timer = setTimeout(() => {
          const error = new Error('Timed out');
          failure ??= { error };
          settle({ ok: false, error });
        }, 4000);
        const observed = await notification;
        check();
        if (observed.ok === false) throw observed.error;
        expect(observed).toEqual({ ok: true, accessCallback: true, refreshReturned: true, persisted: true });
      } catch (error) { failure ??= { error }; }
      for (const cleanup of [unsubscribe, () => { if (timer !== undefined) clearTimeout(timer); }, () => signal.removeEventListener('abort', abort)]) {
        try { cleanup(); } catch (error) { failure ??= { error }; }
      }
      // Settle and join the observer even when setup/start failed before waiting.
      settle({ ok: false, error: failure?.error });
      await notification;
      if (failure) throw failure.error;
      check();
      expect(after.status()).toMatchObject({ connected: true, enrolled: true, canCapture: true, storage: { available: true } });
      expect(srv.calls).toContain('POST /v1/access/refresh');
      expect(srv.calls).not.toContain('POST /v1/access/disconnect');
    });

    // A rollback to a build with only the sync API still has the enrollment.
    check();
    const rollback = service(syncOnlySafeStorage(chain));
    await owned(rollback, async () => {
      await rollback.start();
      check();
      expect(rollback.status()).toMatchObject({ enrolled: true });
    });
    // Capturing caseDir/fencing phases does not isolate the shared temp cleanup
    // after an outer timeout, or join SDK outbox work detached from shutdown().
  });

  it('recovers a lost redeem reply through the SDK without exposing credentials or enabling SDK telemetry', async () => {
    const srv = server();
    const requests: Array<Record<string, string>> = [];
    const logs: unknown[] = [];
    let reply: Response | undefined;
    let fb: Framebriar | undefined;
    // Simulated idempotent backend; the upstream issuer is exercised separately.
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/redeem')) {
        requests.push(JSON.parse(String(init!.body)));
        if (reply) return reply;
        reply = await srv.fetchImpl(url, init);
        throw new TypeError('reply lost after redemption');
      }
      return srv.fetchImpl(url, init);
    };
    const s = new FeedbackService({
      safeStorage, dataDir, appVersion: '0.42.0-beta.1', isOnline: () => true,
      log: (...entry) => logs.push(entry),
      create: (opts) => {
        fb = createFramebriar({ ...opts, endpoint: 'https://fb.example/api', fetchImpl });
        return fb;
      },
    });
    try {
      expect(await s.connect('i'.repeat(43))).toMatchObject({ connected: true, status: { canCapture: true } });
      expect(requests).toHaveLength(2);
      expect(requests[0].attemptId).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
      expect(requests[1]).toEqual(requests[0]);
      expect(fb!.telemetry).toBeUndefined();
      expect(srv.calls).toEqual(['POST /v1/access/redeem']);
      expect(JSON.stringify(s.status())).not.toMatch(/attemptId|refreshToken|invitation/);
      expect(JSON.stringify(logs)).not.toContain('i'.repeat(43));
      expect(JSON.stringify(logs)).not.toContain(requests[0].attemptId);
      expect(JSON.stringify(logs)).not.toContain('r'.repeat(43));
      // The host-owned OTLP destination remains available only through its existing access gate.
      expect(await s.telemetryExport()!.options('logs').headers()).toEqual({ authorization: `Bearer ${'t'.repeat(43)}` });
      await s.disconnect();
      expect(s.telemetryExport()).toBeNull();
    } finally {
      await s.shutdown();
    }
  });
});

describe('connectFailureClass', () => {
  const INVITE = 'A'.repeat(43);
  it('classifies each failure for telemetry', () => {
    expect(connectFailureClass('short', 'disconnected', 'disconnected', null, 0)).toBe('invitation-malformed');
    expect(connectFailureClass(INVITE, 'disconnecting', 'disconnecting', null, 0)).toBe('busy');
    expect(connectFailureClass(INVITE, 'disconnected', 'storage-unavailable', null, 300)).toBe('storage-unavailable');
    expect(connectFailureClass(INVITE, 'disconnected', 'access-required', 'access-required', 300)).toBe('access-refused');
    expect(connectFailureClass(INVITE, 'disconnected', 'connection-uncertain', 'connection-uncertain', 142_000)).toBe('timeout');
    expect(connectFailureClass(INVITE, 'disconnected', 'connection-uncertain', 'connection-uncertain', 800)).toBe('connection-uncertain');
    // Whatever the duration: the reply came, so this is never a timeout.
    expect(connectFailureClass(INVITE, 'connected', 'enrollment-response-rejected', 'enrollment-response-rejected', 142_000)).toBe('enrollment-response-rejected');
    expect(connectFailureClass(INVITE, 'disconnected', 'disconnected', null, 800)).toBe('unknown');
  });
});

describe('connectFailureText', () => {
  const connectFailureReason = (...connect: Parameters<typeof connectFailureClass>) => connectFailureText(connectFailureClass(...connect), connect[0]);
  const INVITE = 'A'.repeat(43);
  it('says nothing was sent for a malformed invitation or a busy connect', () => {
    expect(connectFailureReason('short', 'disconnected', 'disconnected', null, 0)).toBe('invitation-malformed (length 5); nothing was sent');
    expect(connectFailureReason(INVITE, 'connecting', 'connecting', null, 0)).toMatch(/in progress; nothing was sent/);
  });

  it('separates refusal, storage failure, timeout and other uncertain outcomes', () => {
    expect(connectFailureReason(INVITE, 'disconnected', 'access-required', 'access-required', 300)).toMatch(/server refused/);
    expect(connectFailureReason(INVITE, 'disconnected', 'storage-unavailable', null, 300)).toMatch(/secure storage/);
    expect(connectFailureReason(INVITE, 'disconnected', 'connection-uncertain', 'connection-uncertain', 9_999)).toMatch(/^request failed/);
    expect(connectFailureReason(INVITE, 'disconnected', 'connection-uncertain', 'connection-uncertain', 44_499)).toMatch(/^request failed/);
    expect(connectFailureReason(INVITE, 'disconnected', 'connection-uncertain', 'connection-uncertain', 44_500)).toMatch(/45 s per call and retries twice/);
    expect(connectFailureReason(INVITE, 'disconnected', 'connection-uncertain', 'connection-uncertain', 142_000)).toMatch(/may have timed out/);
    expect(connectFailureReason(INVITE, 'disconnected', 'connection-uncertain', 'connection-uncertain', 800)).toMatch(/^request failed/);
    expect(connectFailureReason(INVITE, 'disconnected', 'disconnected', null, 800)).toBe('unknown');
  });
});

describe('FeedbackService commit-time authorization guard', () => {
  it('rechecks assertAuthorized after start/recheckStorage and before mutating SDK methods', async () => {
    const accessConnect = vi.fn(async () => true);
    const accessDisconnect = vi.fn(async () => ({ forgotten: true, revoked: true }));
    const releaseHeldReports = vi.fn(async () => ({ released: 1, remaining: 0, failed: 0 }));
    const clearHeldReports = vi.fn(async () => ({ cleared: 1, remaining: 0, failed: 0 }));
    const fakeSdk: Framebriar = {
      start: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
      store: { probeAsync: vi.fn(async () => ({ available: true })) },
      access: {
        endpoint: 'https://feedback.example',
        status: () => ACCESS,
        onEnrollmentChange: () => () => {},
        connect: accessConnect,
        disconnect: accessDisconnect,
      },
      outbox: {
        status: () => OUTBOX,
        releaseHeldReports,
        clearHeldReports,
      },
      feedback: {
        sessionId: 'sess-1',
        open: vi.fn(),
        prepare: vi.fn(),
        submit: vi.fn(),
      },
    } as unknown as Framebriar;

    const service = new FeedbackService({
      safeStorage,
      dataDir: '/tmp/unused',
      appVersion: '1.0.0',
      isOnline: () => true,
      create: () => fakeSdk,
    });

    const deny = () => { throw new Error('revoked_at_commit'); };
    await expect(service.connect('A'.repeat(43), deny)).rejects.toThrow('revoked_at_commit');
    await expect(service.disconnect(deny)).rejects.toThrow('revoked_at_commit');
    await expect(service.releaseHeldReports('r'.repeat(64), deny)).rejects.toThrow('revoked_at_commit');
    await expect(service.clearHeldReports('c'.repeat(64), deny)).rejects.toThrow('revoked_at_commit');

    expect(accessConnect).not.toHaveBeenCalled();
    expect(accessDisconnect).not.toHaveBeenCalled();
    expect(releaseHeldReports).not.toHaveBeenCalled();
    expect(clearHeldReports).not.toHaveBeenCalled();
    await service.shutdown();
  });
});
