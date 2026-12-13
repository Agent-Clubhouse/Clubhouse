import { describe, expect, it } from 'vitest';
import { assertTelemetryMutation, currentBoundTelemetryOperation, telemetryLogicalCommit, telemetryRevisionFingerprint, withBoundTelemetryOperation, withTelemetryMutation, type TelemetryMutationToken } from './mutation-lock';

describe('main-only telemetry mutation holder', () => {
  it('serializes no-token writers and permits explicit scoped reentrancy', async () => {
    const order: string[] = [];
    let newer!: Promise<void>;
    await withTelemetryMutation('dispatcher', async token => {
      order.push('owner');
      newer = withTelemetryMutation('settings', async () => { order.push('newer'); });
      await withTelemetryMutation('secrets', async nested => { expect(nested).toBe(token); order.push('nested'); }, token);
      telemetryLogicalCommit(token, () => order.push('compare'), () => order.push('commit'));
      expect(order).toEqual(['owner', 'nested', 'compare', 'commit']);
    });
    await newer; expect(order.at(-1)).toBe('newer');
  });
  it('refuses forged, expired and wrong-operation capabilities', async () => {
    const forged = {} as TelemetryMutationToken;
    expect(() => assertTelemetryMutation(forged)).toThrow();
    let old!: TelemetryMutationToken;
    await withTelemetryMutation('settings', async token => {
      old = token;
      await expect(withTelemetryMutation('secrets', async () => {}, token)).rejects.toThrow();
    });
    expect(() => withTelemetryMutation('settings', async () => {}, old)).toThrow();
  });
  it('releases on refusal/failure, and stale descendants cannot acquire their old holder', async () => {
    let stale!: () => void;
    await expect(withTelemetryMutation('dispatcher', async token => {
      stale = () => assertTelemetryMutation(token);
      throw new Error('synthetic refusal');
    })).rejects.toThrow('synthetic refusal');
    expect(stale).toThrow();
    expect(await withTelemetryMutation('snapshot', async () => 'live')).toBe('live');
  });
  it('does not run a logical commit after a rejected synchronous comparison', async () => {
    let committed = false;
    await withTelemetryMutation('dispatcher', async token => {
      expect(() => telemetryLogicalCommit(token, () => { throw new Error('changed'); }, () => { committed = true; })).toThrow('changed');
    });
    expect(committed).toBe(false);
  });
  it('keeps a bound target inside one holder and rejects use after scope settlement', async () => {
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    let late!: Promise<unknown>;
    await withTelemetryMutation('dispatcher', async token => {
      const bound = { token, settings: {} as never, secrets: {}, check: () => {}, accepted: true, finished: false };
      await withBoundTelemetryOperation(bound, async () => {
        expect(currentBoundTelemetryOperation()).toBe(bound);
        late = delayed.then(() => currentBoundTelemetryOperation());
      });
      expect(bound.finished).toBe(true);
    });
    expect(currentBoundTelemetryOperation()).toBeUndefined();
    release(); await expect(late).rejects.toThrow();
  });
  it('uses keyed private revision evidence rather than a credential digest', () => {
    const marker = 'synthetic-private-lock-sentinel';
    const fingerprint = telemetryRevisionFingerprint({ secret: marker });
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/); expect(fingerprint).not.toContain(marker);
    expect(telemetryRevisionFingerprint({ secret: marker })).toBe(fingerprint);
    expect(telemetryRevisionFingerprint({ secret: marker + '-changed' })).not.toBe(fingerprint);
  });
});
