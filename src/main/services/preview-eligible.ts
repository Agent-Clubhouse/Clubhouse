import { app } from 'electron';
import { readPreviewChannelForEligibility } from './update-settings';

/**
 * Eligible for prerelease builds, the saved Preview opt-in, or unpackaged development.
 * Undefined means the stable build's saved opt-in evidence is unavailable.
 *
 * Every experimental flag read goes through this, including before `ready`
 * (initTelemetry), so it stays this small: nothing here needs the app ready, it
 * doesn't log, and it imports only the settings store.
 */
export function readPreviewEligibility(): boolean | undefined {
  // CLUBHOUSE_TEST_STABLE_BUILD: E2E only (e2e/stable-mode.spec.ts). An unpackaged
  // build follows the opt-in as a stable one does. Read here and nowhere else, so
  // a packaged build never looks at it.
  if (!app.isPackaged) return process.env.CLUBHOUSE_TEST_STABLE_BUILD === '1' ? readPreviewChannelForEligibility() : true;
  if (/-(beta|rc|alpha|dev|canary)/.test(app.getVersion())) return true;
  return readPreviewChannelForEligibility();
}

/** Every runtime/settings/discovery gate fails closed on unavailable evidence. */
export function isPreviewEligible(): boolean {
  return readPreviewEligibility() === true;
}
