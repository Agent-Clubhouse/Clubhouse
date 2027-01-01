/**
 * CI guard for bundling the Claude Agent SDK (docs/structured-chat-research.md
 * §8 "Spikes: Packaging"): checks the main bundle and fails if the SDK leaks
 * into the entry chunk, its chunk exceeds 2 MB, any of its CLI binaries is
 * emitted, or the bundled chunk can't drive a fake `claude`.
 *
 * The guard may build the bundle (~30-60 s), so it runs on the Linux CI runner
 * only (chunking is platform-independent). It runs in the script's own process, so
 * coverage doesn't instrument it. Run it anywhere with
 * CLUBHOUSE_CHECK_CLAUDE_SDK_CHUNK=1, or `node scripts/check-claude-sdk-chunk.mjs`.
 */
import { describe, expect, it } from 'vitest';
import { chunkGuardEnabled } from './chunk-guard-enabled';
import { runChunkGuardCli } from './run-chunk-guard-cli';

const enabled = chunkGuardEnabled('CLUBHOUSE_CHECK_CLAUDE_SDK_CHUNK');

describe.skipIf(!enabled)('Claude Agent SDK chunk', () => {
  it('bundles the SDK as a lazy chunk without its binaries, and the chunk runs', async ({ signal }) => {
    const { LIMIT_BYTES } = await import('./check-claude-sdk-chunk.mjs');
    const report = await runChunkGuardCli<{ bundle: string; sdkBytes: number; failures: string[] }>(
      'scripts/check-claude-sdk-chunk.mjs', { signal },
    );
    console.log(`bundle checked: ${report.bundle}`);
    expect(report.failures).toEqual([]);
    expect(report.sdkBytes).toBeLessThanOrEqual(LIMIT_BYTES);
  }, 300_000); // the guard CLI may build the main webpack bundle first (~30-60 s) before checking the SDK chunk and running it against a fake claude
});
