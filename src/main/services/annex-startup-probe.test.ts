import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ peer: { fingerprint: 'host', typedHost: 'saved.example:4567', tlsCertificatePem: 'certificate', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as Record<string, unknown> | undefined,
  answer: undefined as undefined | ((response: EventEmitter & { statusCode: number }) => void), request: undefined as undefined | EventEmitter & { end: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> } }));
vi.mock('https', () => ({ request: vi.fn((_url, options, callback) => {
  state.answer = callback;
  state.request = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  options.signal.addEventListener('abort', () => state.request!.emit('error', new Error('aborted')), { once: true });
  return state.request;
}) }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'local' }) }));
vi.mock('./annex-peers', () => ({ getPeer: (fingerprint: string) => fingerprint === 'host' ? state.peer : undefined, trustOf: (peer: unknown) => peer }));
vi.mock('./annex-tls', () => ({ existingPinnedTlsClientOptions: vi.fn(() => ({ rejectUnauthorized: true })) }));
import * as https from 'https';
import { probeStartupStatus } from './annex-startup-probe';
const view = { version: 1, generation: '12345678-1234-1234-1234-123456789012', phase: 'awaiting-safe-mode-choice', decisionRequired: true, safeMode: null };
const reply = (body = JSON.stringify(view)) => { const response = Object.assign(new EventEmitter(), { statusCode: 200 }); state.answer!(response); response.emit('data', Buffer.from(body)); response.emit('end'); };
beforeEach(() => { state.peer = { fingerprint: 'host', typedHost: 'saved.example:4567', tlsCertificatePem: 'certificate', tlsCertificateFingerprint: 'pin', pairingId: 'original' }; });
describe('selected startup probe, no actual transport', () => {
  it('uses one pinned saved-route GET while normal connection is unavailable', async () => {
    const current = vi.fn(), pending = probeStartupStatus('host', current, new AbortController().signal);
    expect(https.request).toHaveBeenCalledWith('https://saved.example:4567/api/v1/app/startup', expect.objectContaining({ method: 'GET', rejectUnauthorized: true, signal: expect.any(AbortSignal), agent: false }), expect.any(Function));
    reply(); expect(await pending).toEqual(view); expect(https.request).toHaveBeenCalledOnce(); expect(current).toHaveBeenCalledTimes(4);
  });
  it.each(['window', 'pairing'] as const)('discards a reply when original %s authority retires', async retirement => {
    let allowed = true;
    const pending = probeStartupStatus('host', () => { if (!allowed) throw new Error('retired'); }, new AbortController().signal);
    const rejected = expect(pending).rejects.toThrow('startup_status_unavailable');
    if (retirement === 'window') allowed = false; else state.peer = { ...state.peer!, pairingId: 'replacement' };
    reply(); await rejected; expect(https.request).toHaveBeenCalledOnce();
  });
  it('aborts with the original window without fallback or retry', async () => {
    const controller = new AbortController(), pending = probeStartupStatus('host', () => {}, controller.signal);
    const rejected = expect(pending).rejects.toThrow('startup_status_unavailable'); controller.abort(); await rejected;
    expect(https.request).toHaveBeenCalledOnce();
  });
  it('rejects oversized bytes and unknown hosts without local fallback', async () => {
    const pending = probeStartupStatus('host', () => {}, new AbortController().signal);
    const rejected = expect(pending).rejects.toThrow('startup_status_unavailable'); reply('private'.repeat(2000)); await rejected;
    expect(state.request!.destroy).toHaveBeenCalledOnce();
    await expect(probeStartupStatus('unknown-host', () => {}, new AbortController().signal)).rejects.toThrow('startup_status_unavailable');
    expect(https.request).toHaveBeenCalledOnce();
  });
});
