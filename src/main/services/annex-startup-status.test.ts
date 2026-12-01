import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ settings: { enableServer: true, loopbackOnly: true } as Record<string, unknown>, port: 4567,
  credential: true, peer: { fingerprint: 'paired-human', role: 'controller', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as Record<string, string> | undefined,
  callback: undefined as undefined | ((req: unknown, res: unknown) => Promise<void>), server: undefined as undefined | EventEmitter & { listen: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } }));
vi.mock('https', () => ({ createServer: vi.fn((_options, callback) => {
  state.callback = callback;
  state.server = Object.assign(new EventEmitter(), { listen: vi.fn((_options, ready) => { ready(); }), close: vi.fn((done?: () => void) => done?.()) }); return state.server;
}) }));
vi.mock('tls', () => ({ TLSSocket: class extends EventEmitter { encrypted = true; destroyed = false; destroy() { this.destroyed = true; } } }));
vi.mock('./annex-identity', () => ({ getIdentity: () => state.credential ? { fingerprint: 'host' } : null }));
vi.mock('./annex-tls', () => ({ existingTlsServerOptions: () => state.credential ? {} : null, extractPeerFingerprint: () => 'paired-human', extractPeerCertificateFingerprint: () => 'pin' }));
vi.mock('./annex-startup-files', () => ({
  readStartupIdentity: async () => state.credential ? { identity: { fingerprint: 'host' }, current: () => state.credential } : null,
  readStartupFile: vi.fn(async (file: string): Promise<{ value: unknown; current(): boolean }> => ({ value: file === 'annex-settings.json' ? state.settings : file === 'annex-peers.json' ? state.peer ? [state.peer] : [] : { mainPort: state.port }, current: () => true })),
}));
vi.mock('./annex-peers', () => ({ getPeer: () => state.peer, trustOf: (peer: unknown) => peer, controlsThisMachine: (peer: { role?: string }) => peer.role === 'controller' || peer.role === 'member' }));
import { TLSSocket } from 'tls';
import * as https from 'https';
import { openStartupStatus } from './annex-startup-status';
import { awaitStartupChoice } from './startup-status';
import { readStartupFile } from './annex-startup-files';

async function request(method = 'GET', url = '/api/v1/app/startup') {
  const req = { method, url, socket: new TLSSocket(), aborted: false, resume: vi.fn() };
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await state.callback!(req, res); return res;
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
    const res = await request(); expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Cache-Control': 'no-store' }));
    expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ phase: 'awaiting-safe-mode-choice', decisionRequired: true, safeMode: null });
    expect(res.end.mock.calls[0][0]).not.toMatch(/pin|project|plugin|path|agent/); await owner.close();
  });
  it.each([['POST', '/pair'], ['POST', '/api/v1/app/startup'], ['GET', '/api/v1/app/settings'], ['GET', '/api/v1/app/startup?debug=1']])('has no route fallthrough for %s %s', async (method, path) => {
    const owner = openStartupStatus(new AbortController().signal); await owner.ready;
    expect((await request(method, path)).writeHead).toHaveBeenCalledWith(503, expect.any(Object)); await owner.close();
  });
  it('refuses removed, wrong-role and changed-pin principals before returning startup state', async () => {
    const owner = openStartupStatus(new AbortController().signal); await owner.ready;
    for (const peer of [undefined, { ...state.peer!, role: 'satellite' }, { ...state.peer!, tlsCertificateFingerprint: 'replacement' }]) {
      state.peer = peer; const res = await request(); expect(res.writeHead.mock.calls[0][0]).toBeGreaterThanOrEqual(401);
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
    expect((await request()).end.mock.calls[0][0]).not.toContain('decisionRequired');
  });
  it('cannot create a late listener after a cancelled asynchronous preflight', async () => {
    let release!: (value: { value: unknown; current(): boolean }) => void;
    vi.mocked(readStartupFile).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const controller = new AbortController(), owner = openStartupStatus(controller.signal);
    const retired = expect(owner.ready).rejects.toThrow('startup_status_retired');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    controller.abort(); await owner.close(); release({ value: state.settings, current: () => true }); await retired;
    expect(https.createServer).not.toHaveBeenCalled();
  });
  it('rejects the same saved peer tuple when its file lifetime changed before disclosure', async () => {
    const owner = openStartupStatus(new AbortController().signal); await owner.ready;
    vi.mocked(readStartupFile).mockResolvedValueOnce({ value: [state.peer], current: () => false });
    const res = await request(); expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
    expect(res.end.mock.calls[0][0]).not.toContain('decisionRequired'); await owner.close();
  });
  it('reports a busy saved port without rebinding elsewhere or leaking native details', async () => {
    vi.mocked(https.createServer).mockImplementationOnce((() => {
      state.server = Object.assign(new EventEmitter(), { listen: vi.fn(() => { state.server!.emit('error', new Error('private EADDRINUSE details')); }), close: vi.fn((done?: () => void) => done?.()) });
      return state.server;
    }) as never);
    const owner = openStartupStatus(new AbortController().signal);
    await expect(owner.ready).rejects.toThrow('startup_status_unavailable'); await owner.close();
    expect(state.server!.listen).toHaveBeenCalledOnce(); expect(state.server!.listen.mock.calls[0][0]).toMatchObject({ port: 4567, host: '127.0.0.1' });
  });
  it('refuses an unreadable peer catalog instead of salvaging authority from a mixed valid/malformed array', async () => {
    const owner = openStartupStatus(new AbortController().signal); await owner.ready;
    vi.mocked(readStartupFile).mockResolvedValueOnce({ value: [state.peer, null], current: () => true });
    const res = await request(); expect(res.writeHead).toHaveBeenCalledWith(401, expect.any(Object));
    expect(res.end.mock.calls[0][0]).not.toContain('decisionRequired'); await owner.close();
  });
});
