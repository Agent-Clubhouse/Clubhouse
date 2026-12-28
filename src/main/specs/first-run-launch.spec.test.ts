import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fixtures from '../../../specs/fixtures/first-run-launch.json';
import { deferred } from '../../../test/deferred';
import { decideTourAtLaunch, nextPosition, previousPosition, tourSteps, variantForReopen } from '../../renderer/features/welcome-tour/tour-model';
import { WELCOME_TOUR_VERSION } from '../../shared/welcome-tour';
import { openStartupStatus } from '../services/annex-startup-status';
import { resetAllSettingsStoresForTests } from '../services/settings-store';
import { coordinateStartupDecision } from '../services/startup-decision';
import { _resetEarlierRunForTesting, getWelcomeTourState, noteEarlierRun, saveWelcomeTourState } from '../services/welcome-tour-state';

let profile: string;
vi.mock('electron', () => ({ app: { getPath: () => profile } }));

beforeEach(() => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'first-run-launch-'));
  resetAllSettingsStoresForTests();
  _resetEarlierRunForTesting();
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(profile, { recursive: true, force: true });
});

it('binds each fixture to a unique first-run scenario', () => {
  const feature = fs.readFileSync(new URL('../../../specs/first-run-launch.feature', import.meta.url), 'utf8');
  const titles = [...feature.matchAll(/^\s*Scenario: (.+)$/gm)].map((match) => match[1]);
  const boundTitles = Object.values(fixtures).map(({ title }) => title);
  expect(new Set(boundTitles).size).toBe(boundTitles.length);
  expect(titles).toEqual(expect.arrayContaining(boundTitles));
});

it(fixtures.unavailableStatus.title, async () => {
  const { annexSettings, chooseSafeMode } = fixtures.unavailableStatus;
  fs.writeFileSync(path.join(profile, 'annex-settings.json'), JSON.stringify(annexSettings));
  const answer = deferred<boolean>();
  const prompt = vi.fn(() => answer.promise);
  const openStatus = vi.fn(openStartupStatus);
  const launch = coordinateStartupDecision({ prompt, openStatus, setupTimeoutMs: 5000 });
  expect(prompt).toHaveBeenCalledBefore(openStatus);
  await expect(openStatus.mock.results[0].value.ready).rejects.toThrow();
  answer.resolve(chooseSafeMode);
  await expect(launch).resolves.toBe(chooseSafeMode);
});

it(fixtures.slowStatus.title, async () => {
  vi.useFakeTimers();
  const { setupTimeoutMs, chooseSafeMode } = fixtures.slowStatus;
  const listener = deferred<void>();
  const answer = deferred<boolean>();
  const close = vi.fn(async () => {});
  const continued = vi.fn();
  const prompt = vi.fn(() => answer.promise);
  const launch = coordinateStartupDecision({
    prompt,
    openStatus: () => ({ ready: listener.promise, close }),
    setupTimeoutMs,
  }).then(continued);
  expect(prompt).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(setupTimeoutMs);
  expect(close).toHaveBeenCalledOnce();
  expect(continued).not.toHaveBeenCalled();
  answer.resolve(chooseSafeMode);
  await launch;
  expect(continued).toHaveBeenCalledExactlyOnceWith(chooseSafeMode);
});

it(fixtures.quit.title, async () => {
  const answer = deferred<boolean>();
  const lifetime = new AbortController();
  const close = vi.fn(async () => {});
  const continued = vi.fn();
  const launch = coordinateStartupDecision({
    signal: lifetime.signal,
    prompt: () => answer.promise,
    openStatus: () => ({ ready: Promise.resolve(), close }),
  }).then(continued);
  lifetime.abort();
  answer.resolve(fixtures.quit.lateChoice);
  await expect(launch).rejects.toThrow();
  expect(close).toHaveBeenCalledOnce();
  expect(continued).not.toHaveBeenCalled();
});

it(fixtures.freshTour.title, () => {
  const { projectCount, currentVersion, expectedVariant, expectedLastStop } = fixtures.freshTour;
  noteEarlierRun();
  const launch = decideTourAtLaunch({ ...getWelcomeTourState(), projectCount, currentVersion, lastSeenVersion: null });
  expect(launch).toMatchObject({ show: true, variant: expectedVariant });
  if (!launch.show) throw new Error('Expected the tour to open');
  expect(tourSteps(launch.variant, false).at(-1)).toBe(expectedLastStop);
  const shape = { variant: launch.variant, hasProjects: false, smartRouting: false };
  const start = { step: 0, scene: 0 };
  const next = nextPosition(shape, start);
  expect(next).toEqual({ step: 1, scene: 0 });
  expect(previousPosition(shape, next!)).toEqual(start);
});

it(fixtures.dismissedTour.title, async () => {
  const { projectCount, currentVersion, variant } = fixtures.dismissedTour;
  await saveWelcomeTourState({ seenVersion: WELCOME_TOUR_VERSION, variant, variantVersion: WELCOME_TOUR_VERSION });
  resetAllSettingsStoresForTests();
  const { state } = getWelcomeTourState();
  expect(decideTourAtLaunch({ state, projectCount, currentVersion, lastSeenVersion: currentVersion })).toMatchObject({ show: false });
  expect(variantForReopen(state, projectCount)).toBe(variant);
});

it(fixtures.upgradeTour.title, () => {
  const { projectCount, currentVersion, lastSeenVersion, expectedVariant } = fixtures.upgradeTour;
  const launch = decideTourAtLaunch({ state: getWelcomeTourState().state, projectCount, currentVersion, lastSeenVersion });
  expect(launch).toMatchObject({ show: true, variant: expectedVariant });
  if (!launch.show) throw new Error('Expected the tour to open');
  expect(tourSteps(launch.variant, projectCount > 0)).not.toContain('start');
});
