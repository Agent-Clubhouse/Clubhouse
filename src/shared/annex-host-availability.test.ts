import { describe, expect, it } from 'vitest';
import { describeHostAvailability } from './annex-host-availability';
import type { AnnexProblemCode } from './annex-problems';

const down = (code?: AnnexProblemCode, extra: { needsPairing?: boolean } = {}) =>
  describeHostAvailability({ state: 'disconnected', ...(code && { problem: { code } }), ...extra }, 'Mini');

describe('host availability', () => {
  it('says connected only for a live host with a usable pairing', () => {
    expect(describeHostAvailability({ state: 'connected' }, 'Mini').kind).toBe('connected');
    expect(describeHostAvailability({ state: 'connected', needsPairing: true }, 'Mini').kind).toBe('needs-pairing');
  });
  it.each(['old-pairing', 'removed-there', 'cert-expired', 'cert-mismatch', 'wrong-role'] as const)('treats %s as pair again, never retry', (code) => {
    expect(down(code)).toMatchObject({ kind: 'needs-pairing', label: 'Needs pairing', action: 'settings', actionLabel: 'Pair again' });
  });
  it('treats a halted pairing as pair again even with no problem on record', () => {
    expect(down(undefined, { needsPairing: true })).toMatchObject({ kind: 'needs-pairing', action: 'settings' });
  });
  it.each(['incompatible-local', 'incompatible-remote', 'incompatible'] as const)('treats %s as update needed, with no retry', (code) => {
    const result = down(code);
    expect(result).toMatchObject({ kind: 'update-needed', label: 'Needs update', action: 'none' });
    expect(result.advice).toMatch(/Update Clubhouse/);
  });
  it('names which computer must update', () => {
    expect(down('incompatible-local').advice).toBe('Update Clubhouse on this computer.');
    expect(down('incompatible-remote').advice).toBe('Update Clubhouse on Mini.');
  });
  it('points to settings when Annex is off here', () => {
    expect(down('client-off')).toMatchObject({ kind: 'local-off', action: 'settings' });
  });
  it.each(['timeout', 'refused', 'unreachable', 'stopped-answering', 'dropped'] as const)('keeps retry for %s but does not claim why the host is away', (code) => {
    const result = down(code);
    expect(result).toMatchObject({ kind: 'unreachable', label: 'Offline', action: 'retry' });
    expect(result.advice).toMatch(/can't tell whether Mini is asleep, closed or on another network/);
  });
  it('says so when no reason is known, and offers retry', () => {
    const result = down();
    expect(result).toMatchObject({ kind: 'unknown', action: 'retry' });
    expect(result.advice).toMatch(/can't tell/);
  });
  it('reports connecting and discovering without an action', () => {
    expect(describeHostAvailability({ state: 'connecting' }, 'Mini')).toMatchObject({ kind: 'connecting', label: 'Connecting…', action: 'none' });
    expect(describeHostAvailability({ state: 'discovering' }, 'Mini')).toMatchObject({ kind: 'connecting', label: 'Looking for it…' });
  });
  it('keeps a retry for a clock problem', () => {
    expect(down('cert-not-yet-valid')).toMatchObject({ action: 'retry' });
  });
});
