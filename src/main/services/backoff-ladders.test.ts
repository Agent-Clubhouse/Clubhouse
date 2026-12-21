import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { backoff } from './timing';

const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('service backoff policies', () => {
  it.each(['annex-client', 'annex-control', 'annex-network-channel'])('pins %s reconnect bounds and rounding', (name) => {
    const text = source(`./${name}.ts`);
    if (name === 'annex-client') {
      expect(text).toContain('backoff(1_000, 30_000, 0.5)');
      expect(text).toContain('Math.round(reconnectBackoff(sat.reconnectAttempt))');
    } else if (name === 'annex-control') {
      expect(text).toContain('RECONNECT_MAX_MS = 30_000');
      expect(text).toContain('const UNKNOWN_PEER_PROBE_MS = 10 * 60_000;');
      expect(text).toContain('backoff(1_000, RECONNECT_MAX_MS, 0.5)');
      expect(text).toContain('Math.round(reconnectBackoff(connection.attempt))');
      expect(text).toContain('Math.round(UNKNOWN_PEER_PROBE_MS * (0.5 + Math.random()))');
    } else {
      expect(text).toContain('NETWORK_REDIAL_MAX_MS = 30_000');
      expect(text).toContain('backoff(1_000, NETWORK_REDIAL_MAX_MS, 0.5)');
      expect(text).toContain('Math.round(redialBackoff(entry.attempt))');
    }
    for (const sample of [0, 0.123456, 0.5, 0.999999, 1]) {
      for (const attempt of [0, 1, 2, 4, 5, 6, 1024]) {
        const previous = Math.min(30_000, Math.round(Math.min(1_000 * 2 ** attempt, 30_000) * (0.5 + sample)));
        expect(Math.round(backoff(1_000, 30_000, 0.5, () => sample)(attempt))).toBe(previous);
      }
    }
  });

  it('preserves the one-based revocation curve including attempt zero', () => {
    const text = source('./mcp-installations/revocation.ts');
    expect(text).toContain('backoff(30, 86400)');
    expect(text).toContain('revocationBackoff(Math.min(12, attempts))');
    for (const attempt of [0, 1, 2, 11, 12, 13]) {
      expect(backoff(30, 86400)(Math.min(12, attempt))).toBe(Math.min(86400, 60 * 2 ** Math.min(11, attempt - 1)));
    }
  });

  it('pins update retry and delivery retry constants', () => {
    const update = source('./auto-update-service.ts');
    expect(update).toContain('const RETRY_COUNT = 3;');
    expect(update).toContain('const RETRY_BASE_DELAY_MS = 5_000;');
    expect(update).toContain('backoff(baseDelayMs, Number.MAX_VALUE)(attempt)');
    expect([0, 1, 2].map(backoff(5_000, Number.MAX_VALUE))).toEqual([5_000, 10_000, 20_000]);
    const delivery = source('./annex-agent-calls.ts');
    expect(delivery).toContain('const RETRY_MS = 60_000;');
    expect(delivery).toContain('const RETRY_MAX_MS = 60 * 60_000;');
    expect(delivery).toContain('backoff(RETRY_MS, RETRY_MAX_MS)');
    expect(delivery).toContain('deliveryBackoff(Math.min(status.attempts, 6))');
    expect([0, 1, 5, 6].map(backoff(60_000, 3_600_000))).toEqual([60_000, 120_000, 1_920_000, 3_600_000]);
  });
});
