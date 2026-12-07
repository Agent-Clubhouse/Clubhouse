import { describe, it, expect, vi, beforeEach } from 'vitest';

const disk = vi.hoisted(() => ({ files: new Map<string, unknown>(), saves: [] as Array<{ file: string; value: unknown }> }));
vi.mock('../settings-store', () => ({
  createSettingsStore: <T,>(file: string, defaults: T, migrate?: (raw: Record<string, unknown>) => T) => ({
    get: () => {
      const raw = disk.files.get(file);
      return raw === undefined ? defaults : (migrate ? migrate(raw as Record<string, unknown>) : raw as T);
    },
    save: async (value: T) => { disk.files.set(file, value); disk.saves.push({ file, value }); },
  }),
}));

import { VOICE_CAP_DEFAULTS, VOICE_DISCLOSURE_VERSION, type VoiceCapLimits } from '../../../shared/voice';
import {
  VoiceCapMeter, _resetVoiceUsageStoreForTesting, costOf, isDayCapReached, localDay,
  type VoiceCapDeps, type VoiceCapEnd, type VoiceDayUsage,
} from './caps';
import { _resetVoiceDisclosureForTesting, acceptVoiceDisclosure, isVoiceDisclosureAccepted } from './disclosure';

const NOON = new Date(2026, 11, 7, 12, 0, 0).getTime();

function harness(start = NOON, saved: VoiceDayUsage | null = null, limits?: VoiceCapLimits) {
  const t = { now: start, saved, log: [] as VoiceDayUsage[], timers: [] as Array<{ at: number; fn: () => void; live: boolean }> };
  const ends: VoiceCapEnd[] = [];
  const deps: VoiceCapDeps = {
    now: () => t.now,
    setTimer: (fn, ms) => { const timer = { at: t.now + ms, fn, live: true }; t.timers.push(timer); return timer; },
    clearTimer: (timer) => { (timer as { live: boolean }).live = false; },
    store: { get: () => t.saved ?? { day: '', activeSeconds: 0, standbySeconds: 0 }, save: (u) => { t.saved = { ...u }; t.log.push({ ...u }); } },
    limits,
  };
  const advance = (ms: number) => {
    const until = t.now + ms;
    for (;;) {
      const next = t.timers.filter((x) => x.live && x.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      t.now = next.at;
      next.live = false;
      next.fn();
    }
    t.now = until;
  };
  const meter = new VoiceCapMeter((end) => ends.push(end), deps);
  return { t, ends, deps, advance, meter };
}

beforeEach(() => {
  disk.files.clear();
  disk.saves.length = 0;
  _resetVoiceUsageStoreForTesting();
  _resetVoiceDisclosureForTesting();
});

describe('voice cost', () => {
  it('prices active and standby minutes at their own rates', () => {
    expect(costOf(60, 0)).toBeCloseTo(0.05);
    expect(costOf(0, 60)).toBeCloseTo(0.02);
    expect(costOf(600, 300)).toBeCloseTo(0.6);
  });

  it('keeps the defaults: 20 min or $1 a call, 60 min or $3 a day, 5 min of standby', () => {
    expect(VOICE_CAP_DEFAULTS).toEqual({ sessionMinutes: 20, sessionDollars: 1, dayMinutes: 60, dayDollars: 3, standbyMinutes: 5 });
    expect(Object.isFrozen(VOICE_CAP_DEFAULTS)).toBe(true);
  });
});

describe('VoiceCapMeter', () => {
  it('a dollar limit can come before the minute limit', () => {
    const { ends, advance, meter } = harness(NOON, null, { ...VOICE_CAP_DEFAULTS, sessionDollars: 0.25 });
    meter.start();
    advance(299_000);
    expect(ends).toEqual([]);
    advance(1_000);
    expect(ends).toEqual(['session_cap']);
  });

  it('calls onLimit once and does nothing after stop', () => {
    const { ends, advance, meter, t } = harness();
    meter.start();
    advance(VOICE_CAP_DEFAULTS.sessionMinutes * 60_000 * 2);
    expect(ends).toEqual(['session_cap']);
    meter.stop();
    meter.setMode('standby');
    expect(t.timers.filter((x) => x.live)).toHaveLength(0);
  });

  it('ends at once when today is already used up', () => {
    const { ends, meter } = harness(NOON, { day: localDay(NOON), activeSeconds: 0, standbySeconds: VOICE_CAP_DEFAULTS.dayMinutes * 60 });
    meter.start();
    expect(ends).toEqual(['day_cap']);
  });

  it('saves the counts at least every 30 seconds while running', () => {
    const { advance, meter, t } = harness();
    meter.start();
    advance(30_000);
    expect(t.saved).toMatchObject({ day: localDay(NOON), activeSeconds: 30 });
    advance(30_000);
    expect(t.saved).toMatchObject({ activeSeconds: 60 });
  });

  it('a call over midnight leaves the seconds before it on the old day', () => {
    const lateNight = new Date(2026, 11, 7, 23, 59, 30).getTime();
    const { advance, meter, t } = harness(lateNight);
    meter.start();
    advance(60_000);
    meter.stop();
    expect(t.log).toContainEqual({ day: localDay(lateNight), activeSeconds: 30, standbySeconds: 0 });
    expect(t.saved).toEqual({ day: localDay(lateNight + 60_000), activeSeconds: 30, standbySeconds: 0 });
    expect(meter.usage.sessionActive).toBe(60);
  });

  it('treats a corrupt or negative saved count as zero', () => {
    disk.files.set('voice-usage.json', { day: localDay(NOON), activeSeconds: -500, standbySeconds: 'lots' });
    expect(isDayCapReached({ now: () => NOON })).toBe(false);
    disk.files.set('voice-usage.json', { day: localDay(NOON), activeSeconds: Number.POSITIVE_INFINITY, standbySeconds: 0 });
    expect(isDayCapReached({ now: () => NOON })).toBe(false);
    disk.files.set('voice-usage.json', { day: localDay(NOON), activeSeconds: 3600, standbySeconds: 0 });
    expect(isDayCapReached({ now: () => NOON })).toBe(true);
  });

  it('stores only the day and two counts', () => {
    const { meter } = harness(NOON, null, undefined);
    meter.start();
    meter.stop();
    const real = new VoiceCapMeter(() => undefined, { now: () => NOON, setTimer: () => null, clearTimer: () => undefined });
    real.start();
    real.stop();
    expect(disk.saves.map((s) => s.file)).toEqual(['voice-usage.json']);
    expect(Object.keys(disk.saves[0].value as object).sort()).toEqual(['activeSeconds', 'day', 'standbySeconds']);
  });
});

describe('voice disclosure', () => {
  it('is not accepted until accepted, and stores one boolean with its version', async () => {
    expect(isVoiceDisclosureAccepted()).toBe(false);
    await acceptVoiceDisclosure();
    expect(isVoiceDisclosureAccepted()).toBe(true);
    expect(disk.files.get('voice-disclosure.json')).toEqual({ version: VOICE_DISCLOSURE_VERSION, accepted: true });
  });

  it('asks again when the disclosure text version changes', () => {
    disk.files.set('voice-disclosure.json', { version: VOICE_DISCLOSURE_VERSION - 1, accepted: true });
    expect(isVoiceDisclosureAccepted()).toBe(false);
  });

  it('reads anything but a true accepted as not accepted', () => {
    disk.files.set('voice-disclosure.json', { version: VOICE_DISCLOSURE_VERSION, accepted: 'yes' });
    expect(isVoiceDisclosureAccepted()).toBe(false);
  });
});
