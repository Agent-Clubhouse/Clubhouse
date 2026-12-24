import { describe, it, expect, vi, beforeEach } from 'vitest';

const disk = vi.hoisted(() => ({
  files: new Map<string, unknown>(),
  saves: [] as Array<{ file: string; value: unknown }>,
  failSave: false,
}));
vi.mock('../settings-store', () => ({
  createSettingsStore: <T,>(file: string, defaults: T, migrate?: (raw: Record<string, unknown>) => T) => ({
    get: () => {
      const raw = disk.files.get(file);
      return raw === undefined ? defaults : (migrate ? migrate(raw as Record<string, unknown>) : raw as T);
    },
    save: async (value: T) => {
      if (disk.failSave) throw Object.assign(new Error('EACCES: /Users/someone/Library/voice-usage.json'), { name: 'SaveError' });
      disk.files.set(file, value);
      disk.saves.push({ file, value });
    },
  }),
}));
const log = vi.hoisted(() => ({ appLog: vi.fn() }));
vi.mock('../log-service', () => ({ appLog: log.appLog }));

import { VOICE_DISCLOSURE_VERSION, VOICE_STANDBY_END_MINUTES } from '../../../shared/voice';
import {
  VoiceUsageMeter, _resetVoiceUsageStoreForTesting, localDay, readVoiceUsageToday,
  type VoiceUsageDeps, type VoiceDayUsage,
} from './usage';
import { _resetVoiceDisclosureForTesting, acceptVoiceDisclosure, isVoiceDisclosureAccepted } from './disclosure';

const NOON = new Date(2026, 11, 7, 12, 0, 0).getTime();
const STANDBY_END_MS = VOICE_STANDBY_END_MINUTES * 60_000;

/**
 * A monotonic clock and a wall clock that move together, unless a test moves
 * the wall clock alone; timers run on the monotonic one.
 */
function harness(wallStart = NOON, saved: VoiceDayUsage | null = null) {
  const t = { mono: 1_000, wall: wallStart, saved, log: [] as VoiceDayUsage[], timers: [] as Array<{ at: number; fn: () => void; live: boolean }> };
  let idle = 0;
  const deps: VoiceUsageDeps = {
    elapsed: () => t.mono,
    now: () => t.wall,
    setTimer: (fn, ms) => { const timer = { at: t.mono + ms, fn, live: true }; t.timers.push(timer); return timer; },
    clearTimer: (timer) => { (timer as { live: boolean }).live = false; },
    store: { get: () => t.saved ?? { day: '', activeSeconds: 0, standbySeconds: 0 }, save: (u) => { t.saved = { ...u }; t.log.push({ ...u }); } },
  };
  const advance = (ms: number) => {
    const until = t.mono + ms;
    for (;;) {
      const next = t.timers.filter((x) => x.live && x.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      t.wall += next.at - t.mono;
      t.mono = next.at;
      next.live = false;
      next.fn();
    }
    t.wall += until - t.mono;
    t.mono = until;
  };
  const meter = new VoiceUsageMeter(() => { idle++; }, deps);
  return { t, deps, advance, meter, idleCount: () => idle };
}

beforeEach(() => {
  disk.files.clear();
  disk.saves.length = 0;
  disk.failSave = false;
  log.appLog.mockClear();
  _resetVoiceUsageStoreForTesting();
  _resetVoiceDisclosureForTesting();
});

describe('voice cost', () => {
  it('prices active and standby minutes at their own rates', () => {
    const cost = (activeSeconds: number, standbySeconds: number) => readVoiceUsageToday({
      now: () => NOON,
      store: { get: () => ({ day: localDay(NOON), activeSeconds, standbySeconds }), save: () => {} },
    }).dollars;
    expect(cost(60, 0)).toBeCloseTo(0.05);
    expect(cost(0, 60)).toBeCloseTo(0.02);
    expect(cost(600, 300)).toBeCloseTo(0.6);
  });
});

describe('VoiceUsageMeter', () => {
  it('never stops a call for time or cost: hours of talk only count', () => {
    const { advance, meter, idleCount } = harness();
    meter.start();
    advance(5 * 60 * 60_000);
    expect(idleCount()).toBe(0);
    expect(meter.today()).toEqual({ minutes: 300, dollars: expect.closeTo(15, 6) });
  });

  it('starts today from what was stored earlier today', () => {
    const { advance, meter } = harness(NOON, { day: localDay(NOON), activeSeconds: 600, standbySeconds: 60 });
    meter.start();
    advance(60_000);
    expect(meter.today().minutes).toBeCloseTo(12);
  });

  it('ends a call left in standby for the standby end, once, and talking again starts it over', () => {
    const { advance, meter, idleCount } = harness();
    meter.start();
    advance(60_000);
    meter.setMode('standby');
    advance(STANDBY_END_MS - 1_000);
    meter.setMode('active');
    meter.setMode('standby');
    advance(STANDBY_END_MS - 1_000);
    expect(idleCount()).toBe(0);
    advance(1_000);
    expect(idleCount()).toBe(1);
    advance(STANDBY_END_MS * 2);
    expect(idleCount()).toBe(1);
    expect(meter.usage.sessionActive).toBe(60);
    expect(meter.usage.sessionStandby).toBe((STANDBY_END_MS * 2 - 1_000) / 1000);
  });

  it('a wall clock moved back an hour neither stalls the standby end nor uncounts time', () => {
    const { t, advance, meter, idleCount } = harness();
    meter.start();
    meter.setMode('standby');
    advance(60_000);
    t.wall -= 60 * 60_000;
    advance(STANDBY_END_MS - 60_000);
    expect(idleCount()).toBe(1);
    expect(meter.usage.sessionStandby).toBe(STANDBY_END_MS / 1000);
  });

  it('a wall clock moved forward an hour doesn\'t rush the standby end', () => {
    const { t, advance, meter, idleCount } = harness();
    meter.start();
    meter.setMode('standby');
    t.wall += 60 * 60_000;
    advance(STANDBY_END_MS - 1_000);
    expect(idleCount()).toBe(0);
    meter.today();
    expect(meter.usage.sessionStandby).toBe((STANDBY_END_MS - 1_000) / 1000);
  });

  it('saves the counts at least every 30 seconds while running, and on stop', () => {
    const { advance, meter, t } = harness();
    meter.start();
    advance(30_000);
    expect(t.saved).toMatchObject({ day: localDay(NOON), activeSeconds: 30 });
    advance(45_000);
    meter.stop();
    expect(t.saved).toMatchObject({ activeSeconds: 75 });
    expect(t.timers.filter((x) => x.live)).toHaveLength(0);
  });

  it('a call over midnight leaves the seconds before it on the old day', () => {
    const lateNight = new Date(2026, 11, 7, 23, 59, 30).getTime();
    const { advance, meter, t } = harness(lateNight);
    meter.start();
    advance(60_000);
    meter.stop();
    expect(t.log).toContainEqual(expect.objectContaining({ day: localDay(lateNight), activeSeconds: 30, standbySeconds: 0 }));
    expect(t.saved).toEqual(expect.objectContaining({ day: localDay(lateNight + 60_000), activeSeconds: 30, standbySeconds: 0 }));
    expect(meter.usage.sessionActive).toBe(60);
  });

  it('does nothing after stop', () => {
    const { advance, meter, t, idleCount } = harness();
    meter.start();
    meter.stop();
    meter.setMode('standby');
    advance(STANDBY_END_MS * 2);
    expect(idleCount()).toBe(0);
    expect(t.timers.filter((x) => x.live)).toHaveLength(0);
  });
});

describe('the stored usage', () => {
  it('reads today, treating a corrupt or negative count as zero and another day as nothing', () => {
    disk.files.set('voice-usage.json', { day: localDay(NOON), activeSeconds: -500, standbySeconds: 'lots' });
    expect(readVoiceUsageToday({ now: () => NOON })).toEqual({ minutes: 0, dollars: 0 });
    disk.files.set('voice-usage.json', { day: localDay(NOON), activeSeconds: Number.POSITIVE_INFINITY, standbySeconds: 0 });
    expect(readVoiceUsageToday({ now: () => NOON })).toEqual({ minutes: 0, dollars: 0 });
    disk.files.set('voice-usage.json', { day: localDay(NOON), activeSeconds: 600, standbySeconds: 300 });
    expect(readVoiceUsageToday({ now: () => NOON })).toEqual({ minutes: 15, dollars: expect.closeTo(0.6, 6) });
    expect(readVoiceUsageToday({ now: () => NOON + 86_400_000 })).toEqual({ minutes: 0, dollars: 0 });
  });

  it('stores only the day and two counts', () => {
    const real = new VoiceUsageMeter(() => undefined, { now: () => NOON, elapsed: () => 0, setTimer: () => null, clearTimer: () => undefined });
    real.start();
    real.stop();
    expect(disk.saves.map((s) => s.file)).toEqual(['voice-usage.json']);
    expect(Object.keys(disk.saves[0].value as object).sort()).toEqual(['activeSeconds', 'day', 'standbySeconds']);
  });

  it('tracks usage separately per provider, reads legacy entries as gpt-live, and keeps Azure price unknown', () => {
    const store: { data: VoiceDayUsage; get(): VoiceDayUsage; save(next: VoiceDayUsage): void } = {
      data: { day: localDay(NOON), activeSeconds: 600, standbySeconds: 0 },
      get() { return this.data; },
      save(next) { this.data = next; },
    };
    // Legacy file without byProvider is read as gpt-live.
    expect(readVoiceUsageToday({ store, now: () => NOON, providerId: 'gpt-live' })).toEqual({ minutes: 10, dollars: expect.closeTo(0.5, 6) });
    // Azure has 0 minutes, never inherits GPT-Live's 10 minutes, and stays price unknown (never $0).
    expect(readVoiceUsageToday({ store, now: () => NOON, providerId: 'azure-voice-live', pricingMode: 'token', activePerMin: null, standbyPerMin: null })).toEqual({
      minutes: 0,
      dollars: null,
      pricingMode: 'token',
    });

    // Meter 3 minutes on Azure on the same day.
    let mono = 0;
    const azMeter = new VoiceUsageMeter(() => undefined, {
      store,
      now: () => NOON,
      elapsed: () => mono,
      setTimer: () => null,
      clearTimer: () => undefined,
      providerId: 'azure-voice-live',
      pricingMode: 'token',
      activePerMin: null,
      standbyPerMin: null,
    });
    azMeter.start();
    mono = 180_000;
    expect(azMeter.today()).toEqual({ minutes: 3, dollars: null, pricingMode: 'token' });
    azMeter.stop();

    // GPT-Live stays at 10 min ($0.50); Azure stays at 3 min (price unknown, never $0).
    expect(readVoiceUsageToday({ store, now: () => NOON, providerId: 'gpt-live' })).toEqual({ minutes: 10, dollars: expect.closeTo(0.5, 6) });
    expect(readVoiceUsageToday({ store, now: () => NOON, providerId: 'azure-voice-live', pricingMode: 'token', activePerMin: null, standbyPerMin: null })).toEqual({
      minutes: 3,
      dollars: null,
      pricingMode: 'token',
    });
  });

  it('keeps periodic 30 s usage saves firing during continuous Azure activity (separate idle timer)', () => {
    const { t, deps, advance, idleCount } = harness();
    let idleFired = 0;
    const realMeter = new VoiceUsageMeter(() => { idleFired++; }, {
      ...deps,
      providerId: 'azure-voice-live',
      pricingMode: 'token',
      activePerMin: null,
      standbyPerMin: null,
      inactivityEndMinutes: 5,
    });
    realMeter.start();

    // Continuous activity every 5 s for 65 s: periodic 30 s saves MUST still fire!
    for (let i = 0; i < 13; i++) {
      advance(5_000);
      realMeter.noteActivity();
    }
    expect(idleFired).toBe(0);
    expect(idleCount()).toBe(0);
    expect(t.log.length).toBeGreaterThanOrEqual(2);
    expect(t.saved?.byProvider?.['azure-voice-live']?.activeSeconds).toBeGreaterThanOrEqual(60);

    // 4 min 59 s of silence: still alive.
    advance(4 * 60_000 + 59_000);
    expect(idleFired).toBe(0);

    // 1 more second (5 min quiet): inactivity guard fires once.
    advance(1_000);
    expect(idleFired).toBe(1);
    realMeter.stop();
  });

  it('logs a failed save by kind only, and the call goes on', async () => {
    disk.failSave = true;
    const real = new VoiceUsageMeter(() => undefined, { now: () => NOON, elapsed: () => 0, setTimer: () => null, clearTimer: () => undefined });
    real.start();
    expect(() => real.stop()).not.toThrow();
    await vi.waitFor(() => expect(log.appLog).toHaveBeenCalledWith('voice:bridge', 'warn', 'Voice usage could not be saved', { meta: { kind: 'SaveError' } }));
    expect(JSON.stringify(log.appLog.mock.calls)).not.toContain('/Users/');
  });
});

describe('voice disclosure', () => {
  it('keeps VOICE_DISCLOSURE_VERSION at 2 and preserves legacy v2 GPT-Live acceptances', async () => {
    expect(VOICE_DISCLOSURE_VERSION).toBe(2);
    expect(isVoiceDisclosureAccepted()).toBe(false);
    // Existing saved v2 GPT-Live acceptance remains valid without re-accepting.
    disk.files.set('voice-disclosure.json', { version: 2, accepted: true });
    expect(isVoiceDisclosureAccepted()).toBe(true);

    // Accepting writes v2 compatibility fields plus provider-bound acceptance (no secrets).
    disk.files.clear();
    await acceptVoiceDisclosure();
    expect(isVoiceDisclosureAccepted()).toBe(true);
    const saved = disk.files.get('voice-disclosure.json') as {
      version: number;
      accepted: boolean;
      acceptances: Record<string, { provider: string; version: number; noticeHash: string; intendedHost: string }>;
    };
    expect(saved.version).toBe(VOICE_DISCLOSURE_VERSION);
    expect(saved.accepted).toBe(true);
    expect(saved.acceptances['gpt-live']).toMatchObject({
      provider: 'gpt-live',
      version: VOICE_DISCLOSURE_VERSION,
      intendedHost: 'api.openai.com',
    });
    expect(saved.acceptances['gpt-live'].noticeHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('asks again when the saved disclosure version is older than v2', () => {
    expect(VOICE_DISCLOSURE_VERSION).toBe(2);
    disk.files.set('voice-disclosure.json', { version: 1, accepted: true });
    expect(isVoiceDisclosureAccepted()).toBe(false);
  });

  it('reads malformed or non-matching acceptances as not accepted', () => {
    disk.files.set('voice-disclosure.json', { version: VOICE_DISCLOSURE_VERSION, accepted: 'yes' });
    expect(isVoiceDisclosureAccepted()).toBe(false);
  });
});
