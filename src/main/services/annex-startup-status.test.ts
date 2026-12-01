import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ settings: { enableServer: true, loopbackOnly: true } as Record<string, unknown>, port: 4567,
  credential: true, peer: { fingerprint: 'paired-human', role: 'controller', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as Record<string, string> | undefined,
  callback: undefined as undefined | ((req: unknown, res: unknown) => void), server: undefined as undefined | EventEmitter & { listen: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } }));
vi.mock('https', () => ({ createServer: vi.fn((_options, callback) => {
  state.callback = callback;
  state.server = Object.assign(new EventEmitter(), { listen: vi.fn((_options, ready) => { ready(); }), close: vi.fn((done?: () => void) => done?.()) }); return state.server;
}) }));
vi.mock('tls', () => ({ TLSSocket: class extends EventEmitter { encrypted = true; destroyed = false; destroy() { this.destroyed = true; } } }));
vi.mock('./annex-identity', () => ({ getIdentity: () => state.credential ? { fingerprint: 'host' } : null }));
vi.mock('./annex-tls', () => ({ existingTlsServerOptions: () => state.credential ? {} : null, extractPeerFingerprint: () => 'paired-human', extractPeerCertificateFingerprint: () => 'pin' }));
vi.mock('./settings-store', () => ({ peekStoredSettingsSync: (file: string) => file === 'annex-settings.json' ? state.settings : { mainPort: state.port } }));
vi.mock('./annex-peers', () => ({ getPeer: () => state.peer, trustOf: (peer: unknown) => peer, controlsThisMachine: (peer: { role?: string }) => peer.role === 'controller' || peer.role === 'member' }));
import { TLSSocket } from 'tls';
import * as https from 'https';
import { openStartupStatus } from './annex-startup-status';
import { awaitStartupChoice } from './startup-status';

function request(method = 'GET', url = '/api/v1/app/startup') {
  const req = { method, url, socket: new TLSSocket(), aborted: false, resume: vi.fn() };
  const res = { writeHead: vi.fn(), end: vi.fn() };
  state.callback!(req, res); return res;
}
beforeEach(() => {
  state.settings = { enableServer: true, loopbackOnly: true }; state.port = 4567; state.credential = true;
  state.peer = { fingerprint: 'paired-human', role: 'controller', tlsCertificateFingerprint: 'pin', pairingId: 'original' };
  state.server = undefined; state.callback = undefined; awaitStartupChoice();
});
describe('startup-only listener without real sockets or OS state', () => {
  it('uses only the saved port/profile and returns bounded pending status to a paired human', async () => {
    const owner = openStartupStatus(new AbortController().signal); await owner.ready;
    expect(state.server!.listen).toHaveBeenCalledWith(expect.objectContaining({ port: 4567, host: '127.0.0.1', signal: expect.any(AbortSignal) }), expect.any(Function));
    const res = request(); expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Cache-Control': 'no-store' }));
    expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ phase: 'awaiting-safe-mode-choice', decisionRequired: true, safeMode: null });
    expect(res.end.mock.calls[0][0]).not.toMatch(/pin|project|plugin|path|agent/); await owner.close();
  });
  it.each([['POST', '/pair'], ['POST', '/api/v1/app/startup'], ['GET', '/api/v1/app/settings'], ['GET', '/api/v1/app/startup?debug=1']])('has no route fallthrough for %s %s', async (method, path) => {
    const owner = openStartupStatus(new AbortController().signal); await owner.ready;
    expect(request(method, path).writeHead).toHaveBeenCalledWith(503, expect.any(Object)); await owner.close();
  });
  it('refuses removed, wrong-role and changed-pin principals before returning startup state', async () => {
    const owner = openStartupStatus(new AbortController().signal); await owner.ready;
    for (const peer of [undefined, { ...state.peer!, role: 'satellite' }, { ...state.peer!, tlsCertificateFingerprint: 'replacement' }]) {
      state.peer = peer; const res = request(); expect(res.writeHead.mock.calls[0][0]).toBeGreaterThanOrEqual(401);
      expect(res.end.mock.calls[0][0]).not.toContain('decisionRequired');
    }
    await owner.close();
  });
  it.each(['disabled', 'credential', 'port', 'profile'] as const)('fails closed on %s without creating a listener', async mode => {
    if (mode === 'disabled') state.settings.enableServer = false;
    if (mode === 'credential') state.credential = false;
    if (mode === 'port') state.port = 0;
    if (mode === 'profile') state.settings.loopbackOnly = 'false';
    const owner = openStartupStatus(new AbortController().signal); await expect(owner.ready).rejects.toThrow();
    expect(https.createServer).not.toHaveBeenCalled(); await owner.close();
  });
  it('retires pending binding and destroys only owned sockets before close completes', async () => {
    const controller = new AbortController(), owner = openStartupStatus(controller.signal); await owner.ready;
    const socket = new TLSSocket(); state.server!.emit('connection', socket);
    controller.abort(); await owner.close();
    expect(socket.destroyed).toBe(true); expect(state.server!.listen.mock.calls[0][0].signal.aborted).toBe(true);
    expect(state.server!.close).toHaveBeenCalledOnce();
    expect(request().end.mock.calls[0][0]).not.toContain('decisionRequired');
  });
});
