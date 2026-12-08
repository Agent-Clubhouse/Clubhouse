import { describe, it, expect, beforeEach } from 'vitest';
import type { AnnexPrincipal } from './annex-authorizer';
import { VoiceAdmissions } from './annex-voice-admission';

let incarnation: Record<string, string>;
let allowed: Set<string>;
let serverOn: boolean;
let generation: number;
let admissions: VoiceAdmissions;

const principal = (via: 'direct' | 'reverse', pin = 'pinA', role: AnnexPrincipal['role'] = 'controller' as AnnexPrincipal['role']): AnnexPrincipal =>
  ({ fingerprint: 'dev1', pin, via, role });
const allow = (p: AnnexPrincipal) => allowed.add(`${p.via}:${p.pin}`);

beforeEach(() => {
  incarnation = { dev1: 'inc1' };
  allowed = new Set();
  serverOn = true;
  generation = 1;
  admissions = new VoiceAdmissions({
    pairingIncarnationNow: (fp) => incarnation[fp] ?? '',
    stillAllowed: (p) => allowed.has(`${p.via}:${p.pin}`),
    serverOn: () => serverOn,
    serverGeneration: () => generation,
  });
});

describe('voice callers', () => {
  it('a caller names its pairing, direction and certificate; none without a pairing in effect or with Annex off', () => {
    const direct = principal('direct');
    expect(admissions.callerFor(direct, 'inc1')).toEqual({ deviceId: 'dev1', pairingIncarnation: 'inc1:direct:pinA' });
    expect(admissions.callerFor(direct, 'old')).toBeNull();
    expect(admissions.callerFor({ ...direct, fingerprint: 'nobody' }, '')).toBeNull();
    serverOn = false;
    expect(admissions.callerFor(direct, 'inc1')).toBeNull();
  });

  it('a binding that does not fit the broker bound is refused, not cut', () => {
    expect(admissions.callerFor(principal('direct', 'x'.repeat(300)), 'inc1')).toBeNull();
    expect(admissions.callerFor(principal('direct', 'pin with space'), 'inc1')).toBeNull();
  });

  it('a reverse caller is never authorized by a direct principal from the same device, and the other way round', () => {
    const reverse = principal('reverse');
    const direct = principal('direct');
    const reverseCaller = admissions.callerFor(reverse, 'inc1')!;
    const directCaller = admissions.callerFor(direct, 'inc1')!;
    expect(reverseCaller).not.toEqual(directCaller);
    allow(direct);
    // Reverse eligibility is gone; the direct principal is fine. The reverse call is refused.
    expect(admissions.authorize(reverseCaller)).toBe('not_paired');
    expect(admissions.authorize(directCaller)).toBe('ok');
    allowed.clear();
    allow(reverse);
    expect(admissions.authorize(directCaller)).toBe('not_paired');
    expect(admissions.authorize(reverseCaller)).toBe('ok');
  });

  it('a new certificate is a new binding', () => {
    const a = admissions.callerFor(principal('direct', 'pinA'), 'inc1')!;
    const b = admissions.callerFor(principal('direct', 'pinB'), 'inc1')!;
    allow(principal('direct', 'pinB'));
    expect(admissions.authorize(a)).toBe('not_paired');
    expect(admissions.authorize(b)).toBe('ok');
  });

  it('paired again (even with the same certificate), Annex off, or the device ended: not authorized', () => {
    const p = principal('direct');
    allow(p);
    const caller = admissions.callerFor(p, 'inc1')!;
    expect(admissions.authorize(caller)).toBe('ok');
    incarnation.dev1 = 'inc2';
    expect(admissions.authorize(caller)).toBe('not_paired');
    incarnation.dev1 = 'inc1';
    serverOn = false;
    expect(admissions.authorize(caller)).toBe('not_paired');
    serverOn = true;
    admissions.endDevice('dev1');
    expect(admissions.authorize(caller)).toBe('not_paired');
  });
});

describe('a request\'s admission fence', () => {
  it('holds across sibling requests of the same admission', () => {
    const p = principal('direct');
    allow(p);
    const caller = admissions.callerFor(p, 'inc1')!;
    const fence = admissions.fence(caller, () => true);
    admissions.callerFor(p, 'inc1');
    admissions.callerFor(p, 'inc1');
    expect(fence()).toBe(true);
  });

  it('fails once the request itself is no longer allowed', () => {
    const p = principal('direct');
    allow(p);
    let requestOk = true;
    const fence = admissions.fence(admissions.callerFor(p, 'inc1')!, () => requestOk);
    requestOk = false;
    expect(fence()).toBe(false);
  });

  it('unpaired, then the same binding made again by a new request: the earlier request stays fenced off', () => {
    const p = principal('direct');
    allow(p);
    const caller = admissions.callerFor(p, 'inc1')!;
    const fence = admissions.fence(caller, () => true);
    admissions.endDevice('dev1');
    expect(admissions.callerFor(p, 'inc1')).toEqual(caller);
    expect(admissions.authorize(caller)).toBe('ok');
    expect(fence()).toBe(false);
  });

  it('Annex off and on again while a request waited: the earlier request stays fenced off', () => {
    const p = principal('direct');
    allow(p);
    const caller = admissions.callerFor(p, 'inc1')!;
    const fence = admissions.fence(caller, () => true);
    // stop(): generation bumps and every binding goes; then Annex starts again and the device asks again.
    expect(admissions.endAll()).toEqual(['dev1']);
    generation++;
    admissions.callerFor(p, 'inc1');
    expect(fence()).toBe(false);
  });

  it('a generation change alone fences it off, even if the binding entry survived', () => {
    const p = principal('direct');
    allow(p);
    const fence = admissions.fence(admissions.callerFor(p, 'inc1')!, () => true);
    generation++;
    expect(fence()).toBe(false);
  });

  it('a role change makes a new admission', () => {
    const p = principal('direct');
    allow(p);
    const caller = admissions.callerFor(p, 'inc1')!;
    const fence = admissions.fence(caller, () => true);
    admissions.callerFor({ ...p, role: 'satellite' as AnnexPrincipal['role'] }, 'inc1');
    expect(fence()).toBe(false);
  });
});
