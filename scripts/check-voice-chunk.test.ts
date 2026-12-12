// Validate passes the production build's CLUBHOUSE_MAIN_BUNDLE_FACTS to the
// guard. Without that report it builds main, just like the SDK guards.
import { describe, expect, it } from 'vitest';
import { chunkGuardEnabled } from './chunk-guard-enabled';
import { runChunkGuardCli } from './run-chunk-guard-cli';

const enabled = chunkGuardEnabled('CLUBHOUSE_CHECK_VOICE_CHUNK');

describe.skipIf(!enabled)('Voice calls chunk', () => {
  it('keeps the call implementations lazy and the startup hooks in main', async ({ signal }) => {
    // The CLI exits nonzero if any module is missing or in the wrong chunk.
    const report = await runChunkGuardCli<{ source: string; mainBytes: number; voiceBytes: number }>(
      'scripts/check-voice-chunk.mjs', { signal },
    );
    console.log(`Voice bundle checked from ${report.source}, main ${report.mainBytes} bytes, voice ${report.voiceBytes} bytes`);
    expect(report.mainBytes).toBeGreaterThan(0);
    expect(report.voiceBytes).toBeGreaterThan(0);
  }, 300_000); // A run without build facts must compile and minify the production main bundle.
});
