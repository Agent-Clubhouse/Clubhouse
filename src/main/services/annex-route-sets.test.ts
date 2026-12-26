import type { Server } from 'node:https';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import type { AnnexPeer } from '../../shared/types';
import type { ChatContentRouteDeps } from './annex-chat-content-routes';
import type { GitOperationRouteDeps } from './annex-git-operation-routes';
import type { HostOperationRouteDeps } from './annex-host-operation-routes';
import type { NetworkRouteDeps } from './annex-network-routes';
import type { ParityRouteDeps } from './annex-parity-routes';
import type { SessionRouteDeps } from './annex-session-routes';
import type { UploadRouteDeps } from './annex-upload-routes';
import type { MobileAgentStartsDeps } from './mobile-agent-starts';
import { mobileAttachments, operationReceipts, parityRoutes } from './annex-route-sets';
import { mobileSessionPeers, nextServerGeneration, serverGeneration, setTlsServer } from './annex-sockets';
import { trackedQuickAgents } from './annex-quick-agents';
import { currentSettingsOrigin } from './settings-audit';

// Capture the callbacks installed at module load. Exercise them against the real
// pairing lifetimes, authorization decisions, quick-agent store and audit scope.
const deps = vi.hoisted(() => ({} as {
  starts: MobileAgentStartsDeps; host: HostOperationRouteDeps; git: GitOperationRouteDeps;
  chat: ChatContentRouteDeps; network: NetworkRouteDeps; parity: ParityRouteDeps;
  session: SessionRouteDeps; upload: UploadRouteDeps;
}));
vi.mock('./mobile-agent-starts', () => ({
  MobileAgentStarts: class { constructor(d: MobileAgentStartsDeps) { deps.starts = d; } },
}));
vi.mock('./annex-host-operation-routes', () => ({ createHostOperationRoutes: (d: HostOperationRouteDeps) => { deps.host = d; return {}; } }));
vi.mock('./annex-git-operation-routes', () => ({ createGitOperationRoutes: (d: GitOperationRouteDeps) => { deps.git = d; return {}; } }));
vi.mock('./annex-session-routes', () => ({ createSessionRoutes: (d: SessionRouteDeps) => { deps.session = d; return {}; } }));
vi.mock('./annex-parity-routes', () => ({ createParityRoutes: (d: ParityRouteDeps) => { deps.parity = d; return {}; } }));
vi.mock('./annex-network-routes', () => ({ createNetworkRoutes: (d: NetworkRouteDeps) => { deps.network = d; return {}; } }));
vi.mock('./annex-chat-content-routes', () => ({ createChatContentRoutes: (d: ChatContentRouteDeps) => { deps.chat = d; return {}; } }));
vi.mock('./annex-upload-routes', () => ({ createUploadRoutes: (d: UploadRouteDeps) => { deps.upload = d; return {}; } }));

const host = vi.hoisted(() => ({
  saved: new Map<string, AnnexPeer>(), epoch: 'first',
  frame: vi.fn(), ipc: vi.fn(), refresh: vi.fn(), changed: vi.fn(), activity: vi.fn(),
  mode: vi.fn(), caller: vi.fn(), log: vi.fn(),
}));
vi.mock('./annex-peers', () => ({
  getPeer: (key: string) => host.saved.get(key),
  trustOf: (peer: AnnexPeer) => peer.tlsCertificateFingerprint,
  controlsThisMachine: (peer: AnnexPeer) => peer.role === 'controller',
}));
vi.mock('./mobile-control', () => ({ MobileCommandService: class { get epoch() { return host.epoch; } } }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => true }));
vi.mock('./annex-peer-auth', () => ({
  callerOf: host.caller, readJsonBody: vi.fn(), refuseIfAccessEnded: vi.fn(), pairingRequestFence: vi.fn(),
}));
vi.mock('./annex-agent-status', () => ({ isAgentRunning: vi.fn(), getAgentExecutionMode: host.mode, noteAgentActivity: host.activity }));
vi.mock('./annex-live-frames', () => ({ broadcastAndBuffer: host.frame }));
vi.mock('./annex-snapshot', () => ({ broadcastAgentChange: host.changed, broadcastSnapshotRefresh: host.refresh }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: host.ipc }));
vi.mock('./log-service', () => ({ appLog: host.log }));
vi.mock('./annex-agent-lookup', () => ({ findMobileAgent: vi.fn(), findProjectById: vi.fn() }));
vi.mock('./annex-reverse-io', () => ({ reverseRequestLive: vi.fn() }));
vi.mock('./annex-terminals', () => ({ refusedAsDispatcherHelper: vi.fn() }));
vi.mock('./mobile-attachments', () => ({ MobileAttachmentService: class {} }));
vi.mock('./agent-registry', () => ({}));
vi.mock('./project-store', () => ({}));
vi.mock('./quick-agent-events', () => ({}));
vi.mock('./read-only-agent-target-witness', () => ({}));
vi.mock('./settings-store', () => ({}));
vi.mock('../telemetry/facade', () => ({}));

const principal = { fingerprint: 'phone', pin: 'cert', role: 'controller', via: 'direct' } as const;
beforeEach(() => {
  host.epoch = 'first';
  mobileSessionPeers.set('phone', {
    fingerprint: 'phone', role: 'controller', kind: 'phone', tlsCertificateFingerprint: 'cert',
    publicKey: 'key', icon: 'phone', color: 'green', alias: 'Phone', pairedAt: '', lastSeen: '',
  });
});
afterEach(() => {
  host.saved.clear();
  mobileSessionPeers.clear();
  trackedQuickAgents.clear();
  setTlsServer(null);
});

it('invalidates captured Git work on a server replacement or generation change', () => {
  setTlsServer({} as Server);
  const sameRun = deps.git.captureServerRun();
  expect(sameRun()).toBe(true);
  nextServerGeneration();
  expect(sameRun()).toBe(false);
  const next = deps.git.captureServerRun();
  expect(next()).toBe(true);
  setTlsServer({} as Server);
  expect(next()).toBe(false);
  expect(deps.git.receipts).toBe(operationReceipts);
});

it('distinguishes network server runs from the mobile command epoch', () => {
  expect(deps.network.serverRun()).toBeNull();
  setTlsServer({} as Server);
  nextServerGeneration();
  expect(deps.network.serverRun()).toBe(serverGeneration);
  for (const epoch of ['first', 'second']) {
    host.epoch = epoch;
    expect(deps.chat.epoch()).toBe(epoch);
    expect(deps.upload.serverRun()).toBe(epoch);
  }
});

it('rechecks the pairing after a pin changes across all route families', () => {
  const paired = deps.git.capturePairing('phone');
  const routes = [deps.session, deps.network, deps.chat, deps.upload];
  expect(paired.current()).toBe(true);
  expect(deps.git.reauthorize(principal).ok).toBe(true);
  for (const route of routes) expect(route.controls(principal)).toBe(true);
  mobileSessionPeers.get('phone')!.tlsCertificateFingerprint = 'replacement';
  expect(paired.current()).toBe(false);
  expect(deps.git.reauthorize(principal)).toMatchObject({ ok: false, error: 'peer_not_paired' });
  for (const route of routes) expect(route.controls(principal)).toBe(false);
});

it('distinguishes a session from a saved pairing and notices changes to start authority', () => {
  const peer = mobileSessionPeers.get('phone')!;
  const first = deps.starts.trustOf('phone');
  expect(deps.network.isSessionPeer('phone')).toBe(true);
  mobileSessionPeers.delete('phone');
  expect(deps.starts.trustOf('phone')).toBeUndefined();
  host.saved.set('phone', peer);
  expect(deps.network.isSessionPeer('phone')).toBe(false);
  peer.kind = 'desktop';
  const desktop = deps.starts.trustOf('phone');
  expect(desktop).not.toBe(first);
  peer.tlsCertificateFingerprint = 'new';
  expect(deps.starts.trustOf('phone')).not.toBe(desktop);
});

it('passes the upload request to the caller resolver and shares the server attachment store', () => {
  const ctx = { principal, url: '/attachments' } as Parameters<UploadRouteDeps['callerOf']>[0];
  const caller = { owner: 'original' };
  host.caller.mockReturnValue(caller);
  expect(deps.upload.callerOf(ctx)).toBe(caller);
  expect(host.caller).toHaveBeenCalledWith(ctx);
  expect(deps.upload.attachments).toBe(mobileAttachments);
  expect(deps.chat.parityRoutes).toBe(parityRoutes);
});

it('keeps the private quick-agent identity for uploads while broadcasting only wire fields', () => {
  const publicFields = {
    id: 'quick', projectId: 'repo', name: 'Test', kind: 'quick' as const, prompt: 'task', status: 'starting',
    model: 'model', orchestrator: 'codex', parentAgentId: 'parent', spawnedAt: 5, freeAgentMode: false,
  };
  const entry = { ...publicFields, localPath: '/private' };
  deps.starts.quickStarting(entry);
  expect(deps.upload.quickAgent(entry.id)).toBe(entry);
  expect(deps.chat.isQuickAgent(entry.id)).toBe(true);
  expect(host.frame).toHaveBeenCalledWith('agent:spawned', publicFields);
  host.mode.mockReturnValue('headless');
  entry.status = 'running';
  deps.starts.quickStarted(entry);
  expect(host.mode).toHaveBeenCalledWith(entry.id);
  expect(host.ipc).toHaveBeenCalledWith(IPC.ANNEX.AGENT_SPAWNED, { ...publicFields, status: 'running', headless: true });
  expect(host.refresh).toHaveBeenCalledOnce();
  const failed = { ...publicFields, id: 'failed' };
  deps.starts.quickStarting(failed);
  deps.starts.quickFailed(failed.id);
  expect(deps.upload.quickAgent(failed.id)).toBeUndefined();
  expect(deps.chat.isQuickAgent(failed.id)).toBe(false);
  expect(deps.upload.quickAgent(entry.id)).toBe(entry);
  expect(host.refresh).toHaveBeenCalledTimes(2);
});

it('reports a saved wake to the correct project and refreshes after host changes', () => {
  deps.starts.savedStarted('repo', 'saved');
  expect(host.activity).toHaveBeenCalledWith('saved');
  expect(host.frame).toHaveBeenCalledWith('agent:woken', { agentId: 'saved', source: 'annex-mobile' });
  expect(host.changed).toHaveBeenCalledWith('repo', 'saved');
  deps.host.refreshSnapshot();
  expect(host.refresh).toHaveBeenCalledOnce();
});

it('scopes parity audit attribution and logs bounded failure details', async () => {
  const origin = await deps.parity.asCaller('phone', async () => {
    await Promise.resolve();
    return currentSettingsOrigin();
  });
  expect(origin).toEqual({ surface: 'mobile', actorId: 'phone' });
  expect(deps.parity.asCaller('unknown', currentSettingsOrigin)).toEqual({ surface: 'annex_desktop', actorId: 'unknown' });
  expect(currentSettingsOrigin()).toEqual({ surface: 'system' });
  deps.parity.failed('settings', 'read', Object.assign(new Error('/private'), { code: 'EACCES' }));
  expect(host.log).toHaveBeenCalledWith('core:annex', 'warn', 'Annex settings failed',
    { meta: { route: 'read', errorName: 'Error', errorCode: 'EACCES' } });
});
