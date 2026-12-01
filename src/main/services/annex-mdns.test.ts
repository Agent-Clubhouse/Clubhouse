import { describe, it, expect, vi, beforeEach } from 'vitest';

const { made } = vi.hoisted(() => ({
  made: [] as Array<{ errorCallback?: (err: unknown) => void; server: { mdns: import('events').EventEmitter } }>,
}));

vi.mock('bonjour-service', async () => {
  const { EventEmitter: Emitter } = await import('events');
  class FakeBonjour {
    errorCallback?: (err: unknown) => void;
    server = { mdns: new Emitter() };
    destroy(): void { /* nothing to close in the fake */ }
    constructor(_opts: unknown, errorCallback?: (err: unknown) => void) {
      this.errorCallback = errorCallback;
      made.push(this);
    }
  }
  return { default: FakeBonjour };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { createBonjour, markMdnsUp, observeMdns, resetMdnsLogForTests } from './annex-mdns';
import { appLog } from './log-service';

function sendError(code: string): Error {
  return Object.assign(new Error(`send ${code} 224.0.0.251:5353`), { code });
}

describe('annex mDNS (#1921)', () => {
  beforeEach(() => {
    made.length = 0;
    vi.clearAllMocks();
    resetMdnsLogForTests();
  });

  it('gives bonjour an error callback, so a failed send is logged at warn instead of thrown', () => {
    const onError = vi.fn();
    createBonjour('advertise', onError);
    expect(made[0].errorCallback).toBeTypeOf('function');
    expect(() => made[0].errorCallback!(sendError('EADDRNOTAVAIL'))).not.toThrow();
    expect(onError).toHaveBeenCalledWith({ fatal: false, code: 'EADDRNOTAVAIL' });
    expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'mDNS send failed', expect.objectContaining({
      meta: expect.objectContaining({ role: 'advertise', code: 'EADDRNOTAVAIL' }),
    }));
  });

  it('listens for the socket error a failed bind emits, which would otherwise throw, and calls it fatal', () => {
    const onError = vi.fn();
    createBonjour('discover', onError);
    expect(() => made[0].server.mdns.emit('error', sendError('EADDRINUSE'))).not.toThrow();
    expect(onError).toHaveBeenCalledWith({ fatal: true, code: 'EADDRINUSE' });
  });

  it('reports socket warnings without calling them fatal', () => {
    const onError = vi.fn();
    createBonjour('discover', onError);
    made[0].server.mdns.emit('warning', sendError('ENETUNREACH'));
    expect(onError).toHaveBeenCalledWith({ fatal: false, code: 'ENETUNREACH' });
  });

  it('logs the same error once a minute, however often it happens', () => {
    createBonjour('advertise');
    for (let i = 0; i < 20; i++) made[0].errorCallback!(sendError('EADDRNOTAVAIL'));
    expect(appLog).toHaveBeenCalledTimes(1);
  });

  it('never throws out of a socket callback, even when its handler does', () => {
    createBonjour('advertise', () => { throw new Error('handler failed'); });
    expect(() => made[0].errorCallback!(sendError('EHOSTDOWN'))).not.toThrow();
  });
});

describe('annex mDNS observation (HOST-07)', () => {
  const WINDOW = 15 * 60_000;
  beforeEach(() => {
    made.length = 0;
    vi.clearAllMocks();
    resetMdnsLogForTests();
  });

  it('is unknown before anything started, never a guessed state', () => {
    expect(observeMdns('advertise', WINDOW)).toEqual({ state: 'unknown', possibleOsBlock: false });
  });
  it('is unconfirmed once started, and confirmed only when the stack reports it up', () => {
    createBonjour('advertise');
    expect(observeMdns('advertise', WINDOW).state).toBe('unconfirmed');
    markMdnsUp('advertise');
    expect(observeMdns('advertise', WINDOW).state).toBe('confirmed');
  });
  it('reports a recent socket error with its code, and hints at an OS block for the codes the OS uses', () => {
    createBonjour('advertise');
    markMdnsUp('advertise');
    made[0].errorCallback!(sendError('EHOSTUNREACH'));
    expect(observeMdns('advertise', WINDOW)).toMatchObject({ state: 'error', errorCode: 'EHOSTUNREACH', possibleOsBlock: true });
  });
  it('does not hint at an OS block for an ambiguous code', () => {
    createBonjour('discover');
    made[0].errorCallback!(sendError('ENETUNREACH'));
    expect(observeMdns('discover', WINDOW)).toMatchObject({ state: 'error', errorCode: 'ENETUNREACH', possibleOsBlock: false });
  });
  it('lets an old error age out of the window', () => {
    createBonjour('advertise');
    made[0].errorCallback!(sendError('EPERM'));
    expect(observeMdns('advertise', WINDOW, Date.now() + WINDOW + 1).state).toBe('unconfirmed');
  });
  it('ignores an up report that arrives before the error it should not hide', () => {
    createBonjour('advertise');
    markMdnsUp('advertise', Date.now() - 1000);
    made[0].errorCallback!(sendError('EPERM'));
    expect(observeMdns('advertise', WINDOW).state).toBe('error');
  });
  it('is stopped after the instance is destroyed', () => {
    const bonjour = createBonjour('advertise');
    markMdnsUp('advertise');
    bonjour.destroy();
    expect(observeMdns('advertise', WINDOW).state).toBe('stopped');
  });
});
