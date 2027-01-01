/**
 * CI guard for the telemetry lazy chunks (docs/telemetry-otel-spec.md §6.3):
 * checks the main bundle and fails if the OpenTelemetry SDK leaks into the
 * entry chunk, if the Azure exporter's ConfigurationManager is duplicated,
 * or if SDK + destination exceeds 2 MB minified.
 *
 * The guard may build the bundle (~30-60 s), so it runs on the Linux CI runner
 * only (chunking is platform-independent). It runs in the script's own process, so
 * coverage doesn't instrument it. Run it anywhere with
 * CLUBHOUSE_CHECK_TELEMETRY_CHUNKS=1, or `node scripts/check-telemetry-chunk-size.mjs`.
 */
import { describe, expect, it } from 'vitest';
import { chunkGuardEnabled } from './chunk-guard-enabled';
import { runChunkGuardCli } from './run-chunk-guard-cli';

const enabled = chunkGuardEnabled('CLUBHOUSE_CHECK_TELEMETRY_CHUNKS');

describe.skipIf(!enabled)('telemetry chunk size', () => {
  it('keeps the SDK out of the entry chunk and each destination under 2 MB', async ({ signal }) => {
    const { LIMIT_BYTES } = await import('./check-telemetry-chunk-size.mjs');
    const report = await runChunkGuardCli<{ bundle: string; destinations: Record<string, { totalWithSdkBytes: number }>; failures: string[] }>(
      'scripts/check-telemetry-chunk-size.mjs', { signal },
    );
    console.log(`bundle checked: ${report.bundle}`);
    expect(report.failures).toEqual([]);
    const destinations = Object.values(report.destinations);
    expect(destinations.length).toBeGreaterThan(0);
    for (const dest of destinations) {
      expect(dest.totalWithSdkBytes).toBeLessThanOrEqual(LIMIT_BYTES);
    }
  }, 300_000); // the guard CLI may build the main webpack bundle first (~30-60 s) before measuring the telemetry chunks
});
