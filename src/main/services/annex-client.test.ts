import { ScribeRemoteObserver, DEFAULT_REMOTE_POLL_INTERVAL_MS, type RemoteObservedEvent, type RemoteObserveReadResult } from './scribe/remote-observer';
import { subscribe as subscribeRemoteAgentEvents, type RemoteAgentFeedEvent } from './remote-agent-event-feed';
import { canonicalHash } from './asset-catalog/canonical-hash';
import { createHash } from 'node:crypto';
import { DESKTOP_HUMAN_ANSWER_COMMANDS, DESKTOP_REVIEWED_MUTATION_COMMANDS } from '../../shared/desktop-mobile-commands';
import { copySavedPairing, freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { MOBILE_COMMAND_TYPES } from '../../shared/mobile-control';
import { localAnnexClientInfo } from './annex-client-info';
import { serializeAnnexClientHeader } from '../../shared/annex-client-info';
import { REMOTE_DETAILS_CARD_IDS, REMOTE_DETAILS_MAX_BYTES, type RemoteAgentDetails, type RemoteDetailsCard } from '../../shared/remote-agent-details';
import { REMOTE_CHANGES_MAX_BYTES, type RemoteAgentChanges } from '../../shared/remote-agent-changes';
import { REMOTE_SETTINGS_MAX_BYTES, type RemoteAgentSettings } from '../../shared/remote-agent-settings';
import type { SelectedDispatcherDetails } from '../../shared/selected-dispatcher-details';
/**
 * Tests for the Annex V2 Client — discovery, pairing, and connection management.
 *
 * These tests exercise the public API surface of annex-client.ts with mocked
 * Bonjour, HTTP, and peer dependencies. The three root-cause bugs (startClient
 * never called, unpaired services dropped, no pairing flow) are each covered.
 */
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { networkInterfaces } from 'node:os';
import * as tls from 'tls';
import { Socket as NetSocket } from 'net';
import type { AnnexPeer, AnnexSettings } from '../../shared/types';
import { authorize, stillAuthorized } from './annex-authorizer';

// ---------------------------------------------------------------------------
// Mocks — set up before importing the module under test
// ---------------------------------------------------------------------------

const { mockBrowser, mockBonjourInstance, BonjourConstructor, WebSocketMock } = vi.hoisted(() => {
  const mockBrowser = { stop: vi.fn() };
  const mockBonjourInstance = {
    find: vi.fn(),
    destroy: vi.fn(),
  };
  const BonjourConstructor = vi.fn();
  const WebSocketMock = Object.assign(vi.fn(), { OPEN: 1 });
  return { mockBrowser, mockBonjourInstance, BonjourConstructor, WebSocketMock };
});

let bonjourFindCallback: ((service: any) => void) | null = null;

// Re-wire all Bonjour mock implementations (safe to call after clearAllMocks)
function resetBonjourMocks() {
  // Must use function() not arrow for constructor compatibility
  BonjourConstructor.mockImplementation(function (this: any) {
    return mockBonjourInstance;
  });
  mockBonjourInstance.find.mockImplementation((_opts: any, cb: any) => {
    bonjourFindCallback = cb;
    return mockBrowser;
  });
}

vi.mock('bonjour-service', () => ({
  default: BonjourConstructor,
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return { ...actual, networkInterfaces: vi.fn(actual.networkInterfaces) };
});

// The membership channel has its own tests (annex-network-channel.test.ts).
vi.mock('./annex-network-channel', () => ({ connectTo: vi.fn(), closeFor: vi.fn(), closeAll: vi.fn(), hasChannel: vi.fn(() => false) }));
vi.mock('./annex-network-membership', () => ({
  initNetworkMembership: vi.fn(),
  noteLocalJoin: vi.fn(),
  noteLocalRemoval: vi.fn(),
  // Pairing ids (#3107): fixed, so answers and fixtures don't change from run to run.
  ownPairing: vi.fn(() => undefined),
  readPairing: (v: { id?: unknown; joinedAt?: unknown } | null | undefined) => (v && typeof v.id === 'string' && typeof v.joinedAt === 'string' ? { id: v.id, joinedAt: v.joinedAt } : undefined),
  pairingForJoiner: vi.fn((_fp: string, offered?: { id: string; joinedAt: string }) => offered ?? { id: '6f1c2a3e-0000-4000-8000-00000000a001', joinedAt: '2026-11-08T10:00:00.000Z' }),
  ensureOwnPairing: vi.fn(() => ({ id: '6f1c2a3e-0000-4000-8000-00000000aaaa', joinedAt: '2026-11-01T09:00:00.000Z' })),
  adoptOwnPairing: vi.fn(),
}));

vi.mock('ws', () => ({
  WebSocket: WebSocketMock,
}));

const LOCAL_IDENTITY = {
  publicKey: 'local-pub-key',
  privateKey: 'local-priv-key',
  fingerprint: 'AA:BB:CC:DD',
  createdAt: '2024-01-01',
};

vi.mock('./annex-identity', () => ({
  getOrCreateIdentity: vi.fn(),
  getIdentity: vi.fn(),
  getPublicIdentity: vi.fn(),
  computeFingerprint: vi.fn(),
}));

vi.mock('./annex-tls', () => ({
  PIN_MISMATCH_CODE: 'ERR_ANNEX_PIN_MISMATCH',
  extractPeerFingerprint: vi.fn(),
  extractPeerCertificateFingerprint: vi.fn(),
  createPinnedTlsClientOptions: vi.fn().mockReturnValue({ pinned: true }),
  probePeerCertificate: vi.fn(),
  verifyPinnedEndpoint: vi.fn(async () => undefined),
  signCertBinding: vi.fn().mockReturnValue('cert-binding'),
  sameCertificateFingerprint: (a?: string, b?: string) => !!a && a.replace(/:/g, '').toLowerCase() === b?.replace(/:/g, '').toLowerCase(),
}));

vi.mock('./annex-peers', () => ({
  controlsThisMachine: (p?: { role?: string } | null) => p?.role === 'controller' || p?.role === 'member',
  controlledFromHere: (p?: { role?: string; kind?: string } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
  noteReached: vi.fn(),
  setTypedHost: vi.fn(() => true),
  getPeer: vi.fn().mockReturnValue(undefined),
  peekPeerAlias: vi.fn().mockReturnValue(undefined),
  addPeer: vi.fn(),
  updateLastSeen: vi.fn(),
  recordLastSeen: vi.fn(),
  removePeer: vi.fn(),
  removeAllPeers: vi.fn(),
  listPeers: vi.fn().mockReturnValue([]),
  listPeersForDisplay: vi.fn().mockReturnValue([]),
  // Peers in these tests are pinned unless a test says otherwise.
  peerNeedsPairing: vi.fn().mockReturnValue(false),
  trustOf: vi.fn((p: Record<string, unknown>) => ({ fingerprint: p.fingerprint, tlsCertificateFingerprint: p.tlsCertificateFingerprint, pairingId: p.pairingId })),
  commitVerifiedRoute: vi.fn(() => true),
  withSavedRoutes: vi.fn((_previous: unknown, next: unknown) => next),
}));

vi.mock('./annex-settings', () => ({
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn().mockReturnValue({
    enableServer: true,
    enableClient: true,
    deviceName: 'Test Mac',
    alias: 'Test Mac',
    icon: 'computer',
    color: 'indigo',
    autoReconnect: true,
  }),
  getLastPorts: vi.fn(() => ({ mainPort: 0, pairingPort: 0 })),
  saveSettings: vi.fn(),
}));

vi.mock('./clubhouse-mcp/tools/device-tools', () => ({ setDeviceToolHost: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/annex-network-tools', () => ({ setAnnexNetworkToolHost: vi.fn() }));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));

// Mock http module for httpGet/httpPost — must match `import * as http` in SUT
vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  return {
    ...actual,
    get: vi.fn(),
    request: vi.fn(),
  };
});

// Mock https module for REST endpoints (requestFileTree, requestBulletinDigest, etc.)
vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  return { ...actual, get: vi.fn(), request: vi.fn(actual.request) };
});

import * as annexClient from './annex-client';
import * as annexControl from './annex-control';
import { CAPACITY_SAMPLE_TIMEOUT_MS, withCapacityDeadline } from './handoff-capacity';
import { setProducingRuntime } from '../telemetry/__test-utils__/producing-runtime';
import type { TelemetryRuntime } from '../telemetry/types';
import * as annexPeers from './annex-peers';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as annexSettings from './annex-settings';
import { devicesChanged, onDevicesChanged, resetDeviceSignalForTests } from './annex-device-signal';
import { onHostRosterChanged, resetGroupChangeSignalForTests } from './group-change-signal';
import { CONTROLLER_CHAT_MAX_BYTES } from '../../shared/controller-chat';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { IPC } from '../../shared/ipc-channels';
import { EventEmitter } from 'events';
import * as http from 'http';
import * as https from 'https';
import { ipcMain } from 'electron';

describe('bracketHost', () => {
  it('passes through IPv4 addresses', () => {
    expect(annexClient.bracketHost('192.168.1.50')).toBe('192.168.1.50');
  });

  it('passes through hostnames', () => {
    expect(annexClient.bracketHost('satellite.local')).toBe('satellite.local');
  });

  it('brackets IPv6 addresses', () => {
    expect(annexClient.bracketHost('2001:db8::1')).toBe('[2001:db8::1]');
  });

  it('does not double-bracket an already-bracketed IPv6 address', () => {
    expect(annexClient.bracketHost('[2001:db8::1]')).toBe('[2001:db8::1]');
  });
});

/** Reset all mock implementations after vi.clearAllMocks() */
function resetAllMocks() {
  vi.mocked(networkInterfaces).mockReset();
  resetBonjourMocks();
  vi.mocked(annexIdentity.getOrCreateIdentity).mockReturnValue(LOCAL_IDENTITY);
  vi.mocked(annexIdentity.getIdentity).mockReturnValue(LOCAL_IDENTITY);
  vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
  vi.mocked(annexPeers.peekPeerAlias).mockReturnValue(undefined);
  vi.mocked(annexSettings.getSettings).mockReturnValue({
    enableServer: true,
    enableClient: true,
    deviceName: 'Test Mac',
    alias: 'Test Mac',
    icon: 'computer',
    color: 'indigo',
    autoReconnect: true,
  });
  vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(false);
  vi.mocked(annexPeers.listPeers).mockReturnValue([]);
  vi.mocked(annexTls.createPinnedTlsClientOptions).mockReturnValue({ pinned: true } as any);
  vi.mocked(annexTls.signCertBinding).mockReturnValue('cert-binding');
  vi.mocked(annexTls.verifyPinnedEndpoint).mockResolvedValue(undefined);
  vi.mocked(annexPeers.commitVerifiedRoute).mockReturnValue(true);
  vi.mocked(annexPeers.withSavedRoutes).mockImplementation((_previous, next) => next);
  annexClient.setOwnListenerPortsProvider(null);
  WebSocketMock.mockImplementation(function (this: any, _url?: string, _opts?: Record<string, any>) {
    this.readyState = WebSocketMock.OPEN;
    this.socket = {
      getPeerCertificate: () => ({ subject: { CN: 'PP:QQ:RR:SS' } }),
    };
    this.on = vi.fn().mockImplementation((event: string, cb: any) => {
      if (event === 'open') setTimeout(cb, 0);
      return this;
    });
    this.send = vi.fn();
    this.ping = vi.fn();
    this.close = vi.fn();
    this.terminate = vi.fn();
    this.removeListener = vi.fn();
    return this;
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeService(overrides: Record<string, any> = {}) {
  return {
    host: 'satellite.local',
    port: 9000,
    addresses: ['192.168.1.50'],
    txt: { pairingPort: '9001' },
    referer: { address: '192.168.1.50' },
    ...overrides,
  };
}

function makeMockSocket(peerFingerprint: string = LOCAL_IDENTITY.fingerprint) {
  return {
    getPeerCertificate: () => ({ subject: { CN: peerFingerprint } }),
  };
}

/** Simulate httpGet returning an identity JSON */
function mockHttpGetIdentity(identity: Record<string, any>) {
  vi.mocked(http.get).mockImplementation((_url: any, _options: any, cb: any) => {
    const res = {
      statusCode: 200,
      on: vi.fn().mockImplementation((event: string, handler: any) => {
        if (event === 'data') handler(JSON.stringify(identity));
        if (event === 'end') handler();
      }),
    };
    cb(res);
    return { on: vi.fn(), setTimeout: vi.fn() } as any;
  });
}


// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('annex-client', () => {
  beforeEach(() => {
    bonjourFindCallback = null;
    // Reset internal state by stopping client first (uses existing mocks)
    annexClient.stopClient();
    // Now reset all mocks (call counts, implementations) and re-wire
    vi.clearAllMocks();
    resetAllMocks();
  });

  afterEach(async () => {
    // Let scheduled mock socket-open callbacks finish before stopping the client;
    // otherwise they can restart a heartbeat or overwrite the next test's socket.
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((resolve) => setTimeout(resolve, 0));
    annexClient.stopClient();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('GET Git diff envelope desktop adapter', () => {
    it('returns complete enlarged JSON through the actual single-route adapter and control pair', async () => {
      const fingerprint = 'gitdiff-peer';
      const pin = 'gitdiff-pin';
      const peer: AnnexPeer = {
        fingerprint, publicKey: 'gitdiff-key', alias: 'Git diff', icon: 'computer', color: 'indigo',
        pairedAt: '', lastSeen: '', role: 'member', kind: 'desktop', tlsCertificateFingerprint: pin,
      };
      vi.mocked(annexPeers.getPeer).mockImplementation((key) => key === fingerprint ? peer : undefined);
      vi.mocked(annexPeers.listPeers).mockReturnValue([peer]);
      const value = { original: 'é\n', modified: 'x'.repeat(9 * 1024 * 1024) };
      const body = Buffer.from(JSON.stringify(value));
      const dispatch = vi.fn(async () => ({ complete: true, status: 200, headers: { 'content-type': 'application/json' }, body }));
      const deps = { findPeer: (key: string) => key === fingerprint ? peer : undefined, isSessionOnly: () => false, networkEnabled: () => true };
      annexControl.setControlTarget({
        authorize: (caller) => authorize(caller, deps), stillAuthorized: (principal) => stillAuthorized(principal, deps), dispatch,
      });
      annexControl.setInboundAuthority({ accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }), stillAllowed: () => true });
      class Socket extends EventEmitter {
        readyState = 1;
        bufferedAmount = 0;
        peer?: Socket;
        send(data: string | Buffer, written?: () => void) {
          queueMicrotask(() => { written?.(); if (this.peer?.readyState === 1) this.peer.emit('message', Buffer.from(data), Buffer.isBuffer(data)); });
        }
        ping() {}
        close(code: number) {
          if (this.readyState !== 1) return;
          this.readyState = 3; this.emit('close', code);
          if (this.peer?.readyState === 1) { this.peer.readyState = 3; this.peer.emit('close', code); }
        }
        terminate() { this.close(1006); }
      }
      const incoming = new Socket(), outgoing = new Socket();
      incoming.peer = outgoing; outgoing.peer = incoming;
      annexClient.startClient();
      try {
        annexControl._attachForTesting(incoming as never, fingerprint, pin, 'in');
        annexControl._attachForTesting(outgoing as never, fingerprint, pin, 'out');
        annexControl._sendHelloForTesting(fingerprint, ['request', 'bulk']);
        await vi.waitFor(() => expect(annexControl.hasReverseLink(fingerprint, 'bulk')).toBe(true));
        const result = await annexClient.requestGitOperation(fingerprint, 'project /name', { operation: 'diff', file: 'src/icons/notes.ts', staged: true });
        expect(result).toEqual(value);
        expect(dispatch).toHaveBeenCalledOnce();
        expect(dispatch.mock.calls[0]).toEqual([
          expect.objectContaining({ fingerprint, via: 'reverse' }),
          expect.objectContaining({ method: 'GET', path: '/api/v1/projects/project%20%2Fname/git/diff?file=src%2Ficons%2Fnotes.ts&staged=true' }),
          expect.objectContaining({ responseLimit: 32 * 1024 * 1024 }),
        ]);
        expect(https.get).not.toHaveBeenCalled();
        expect(https.request).not.toHaveBeenCalled();
      } finally { annexClient.stopClient(); annexControl.resetControlForTests(); }
    });
  });

  describe('#4669 run reads through the controller client', () => {
    const fingerprint = 'runread-peer';
    const sha = 'a1b2c3d4'.repeat(5);
    async function host(reply: (path: string, body?: unknown) => unknown, run: (asked: string[]) => Promise<void>) {
      const pin = 'runread-pin';
      const peer: AnnexPeer = {
        fingerprint, publicKey: 'runread-key', alias: 'Run reads', icon: 'computer', color: 'indigo',
        pairedAt: '', lastSeen: '', role: 'member', kind: 'desktop', tlsCertificateFingerprint: pin,
      };
      vi.mocked(annexPeers.getPeer).mockImplementation((key) => key === fingerprint ? peer : undefined);
      vi.mocked(annexPeers.listPeers).mockReturnValue([peer]);
      const asked: string[] = [];
      const deps = { findPeer: (key: string) => key === fingerprint ? peer : undefined, isSessionOnly: () => false, networkEnabled: () => true };
      annexControl.setControlTarget({
        authorize: (caller) => authorize(caller, deps), stillAuthorized: (principal) => stillAuthorized(principal, deps),
        dispatch: async (_principal, request) => {
          asked.push(request.path);
          const bodyText = Buffer.isBuffer(request.body) ? request.body.toString('utf8') : request.body;
          const parsedBody = bodyText && bodyText.length > 0 ? JSON.parse(bodyText) : undefined;
          return { complete: true, status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(reply(request.path, parsedBody))) };
        },
      });
      annexControl.setInboundAuthority({ accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }), stillAllowed: () => true });
      class Socket extends EventEmitter {
        readyState = 1;
        bufferedAmount = 0;
        peer?: Socket;
        send(data: string | Buffer, written?: () => void) {
          queueMicrotask(() => { written?.(); if (this.peer?.readyState === 1) this.peer.emit('message', Buffer.from(data), Buffer.isBuffer(data)); });
        }
        ping() {}
        close(code: number) {
          if (this.readyState !== 1) return;
          this.readyState = 3; this.emit('close', code);
          if (this.peer?.readyState === 1) { this.peer.readyState = 3; this.peer.emit('close', code); }
        }
        terminate() { this.close(1006); }
      }
      const incoming = new Socket(), outgoing = new Socket();
      incoming.peer = outgoing; outgoing.peer = incoming;
      annexClient.startClient();
      try {
        annexControl._attachForTesting(incoming as never, fingerprint, pin, 'in');
        annexControl._attachForTesting(outgoing as never, fingerprint, pin, 'out');
        annexControl._sendHelloForTesting(fingerprint, ['request', 'bulk']);
        await vi.waitFor(() => expect(annexControl.hasReverseLink(fingerprint, 'bulk')).toBe(true));
        await run(asked);
      } finally { annexClient.stopClient(); annexControl.resetControlForTests(); }
    }

    it('asks the host for line counts and HEAD, unwraps the sha, and carries truncated + shape checks for diff-numstat and list-worktrees (#4669)', async () => {
      let numstatBody: unknown = { entries: [] };
      let worktreesBody: unknown = { entries: [{ path: '/host/repo', label: 'repo', branch: 'main', isBare: false }] };
      await host((path) => {
        if (path.includes('head-sha')) return { sha };
        if (path.includes('list-worktrees')) return worktreesBody;
        return numstatBody;
      }, async (asked) => {
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'head-sha' })).resolves.toBe(sha);
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'diff-numstat', base: sha, agentId: 'a', expectedWorktreePath: '/wt' }))
          .resolves.toEqual({ entries: [], truncated: false });
        expect(asked).toEqual(['/api/v1/projects/p/git/head-sha', `/api/v1/projects/p/git/diff-numstat?agentId=a&expectedWorktreePath=%2Fwt&base=${sha}`]);

        // Carries truncated: true from capped host replies.
        numstatBody = { entries: [{ path: 'a.ts', added: 2, removed: 1, binary: false }], truncated: true };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'diff-numstat', base: sha }))
          .resolves.toEqual({ entries: [{ path: 'a.ts', added: 2, removed: 1, binary: false }], truncated: true });

        // Backward-compatible with legacy bare-array replies.
        numstatBody = [{ path: 'b.ts', added: 1, removed: 0, binary: false }];
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'diff-numstat' }))
          .resolves.toEqual({ entries: [{ path: 'b.ts', added: 1, removed: 0, binary: false }], truncated: false });

        // Worktrees carry truncated and optional agent owner fields.
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'list-worktrees' }))
          .resolves.toEqual({ entries: [{ path: '/host/repo', label: 'repo', branch: 'main', isBare: false }], truncated: false });
        worktreesBody = { entries: [{ path: '/host/wt', label: 'wt', branch: 'feat', isBare: false, agentId: 'a1', agentRoot: '/host/wt' }], truncated: true };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'list-worktrees' }))
          .resolves.toEqual({ entries: [{ path: '/host/wt', label: 'wt', branch: 'feat', isBare: false, agentId: 'a1', agentRoot: '/host/wt' }], truncated: true });

        // Rejects malformed reply shapes.
        numstatBody = { entries: [{ path: 'a.ts', added: 'bad', removed: 0, binary: false }] };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'diff-numstat' }))
          .rejects.toThrow('Invalid git diff-numstat response');
        numstatBody = { entries: [], truncated: 'yes' };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'diff-numstat' }))
          .rejects.toThrow('Invalid git diff-numstat response');
        worktreesBody = { entries: [{ path: '/wt', label: 123, branch: 'main', isBare: false }] };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'list-worktrees' }))
          .rejects.toThrow('Invalid git worktrees response');
        worktreesBody = { entries: [], truncated: 1 };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'list-worktrees' }))
          .rejects.toThrow('Invalid git worktrees response');

        // Validates opaque worktreeId, displayPath, and isMain on list-worktrees replies (#4669).
        const validWtId = `wt_${'a'.repeat(24)}`;
        worktreesBody = {
          entries: [{ path: '~/wt', displayPath: '~/wt', label: 'wt', branch: 'feat', isBare: false, isMain: false, worktreeId: validWtId }],
        };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'list-worktrees' }))
          .resolves.toEqual({
            entries: [{ path: '~/wt', displayPath: '~/wt', label: 'wt', branch: 'feat', isBare: false, isMain: false, worktreeId: validWtId }],
            truncated: false,
          });
        worktreesBody = { entries: [{ path: '~/wt', label: 'wt', branch: 'feat', isBare: false, worktreeId: '/raw/path' }] };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'list-worktrees' }))
          .rejects.toThrow('Invalid git worktrees response');
        worktreesBody = { entries: [{ path: '~/wt', label: 'wt', branch: 'feat', isBare: false, isMain: 'yes' }] };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'list-worktrees' }))
          .rejects.toThrow('Invalid git worktrees response');

        // Forwards valid worktreeId on GET reads and rejects invalid/conflicting ids client-side.
        asked.length = 0;
        numstatBody = { entries: [] };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'diff-numstat', worktreeId: validWtId }))
          .resolves.toEqual({ entries: [], truncated: false });
        expect(asked).toEqual([`/api/v1/projects/p/git/diff-numstat?worktreeId=${validWtId}`]);
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'info', worktreeId: '/raw/path' }))
          .rejects.toThrow('invalid_worktree_id');
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'info', worktreeId: validWtId, agentId: 'a' }))
          .rejects.toThrow('git_target_conflict');
      });
    });

    it.each([{ sha: 'main' }, { sha: null }, {}])('reads no start commit from %j', async (body) => {
      await host(() => body, async () => {
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'head-sha' })).resolves.toBeNull();
      });
    });

    it.each([['Org/Site', 'Org/Site'], ['org/site/../x', null], ['https://github.com/o/r', null], [null, null]])('takes only owner/repo from the host (%s)', async (sent, repo) => {
      await host(() => ({ repo: sent }), async (asked) => {
        await expect(annexClient.requestGitOperation(fingerprint, 'p', { operation: 'github-repo' })).resolves.toBe(repo);
        expect(asked).toEqual(['/api/v1/projects/p/git/github-repo']);
      });
    });

    it('calls a shell idle only when the host says it is', async () => {
      let body: unknown = { busy: false };
      await host(() => body, async (asked) => {
        await expect(annexClient.requestShellBusy(fingerprint, 'plugin:terminal:a/b')).resolves.toBe(false);
        expect(asked).toEqual(['/api/v1/agents/plugin%3Aterminal%3Aa%2Fb/shell-busy']);
        for (body of [{ busy: true }, {}, null, 'no']) await expect(annexClient.requestShellBusy(fingerprint, 's')).resolves.toBe(true);
      });
      await expect(annexClient.requestShellBusy('unknown-peer', 's')).resolves.toBe(true);
    });

    it('uses a diff since a commit only when the host names that commit', async () => {
      let body: Record<string, string> = { original: 'old', modified: 'new', base: sha };
      await host(() => body, async (asked) => {
        const params = { operation: 'diff', file: 'a.txt', staged: false, base: sha.slice(0, 8).toUpperCase(), pathScope: 'cwd' as const };
        await expect(annexClient.requestGitOperation(fingerprint, 'p', params)).resolves.toEqual(body);
        expect(asked[0]).toContain('pathScope=cwd');
        // An older host ignores `base`; a reply for another commit is no better.
        for (const other of [undefined, 'f'.repeat(40)]) {
          body = { original: 'head', modified: 'new', ...(other && { base: other }) };
          await expect(annexClient.requestGitOperation(fingerprint, 'p', params)).rejects.toThrow('changes since a run started');
        }
      });
    });

    it('requests agent parity read routes and refuses malformed ids before dialling (#4666)', async () => {
      await host((route) => {
        if (route.includes('/helpers')) return [];
        if (route.includes('/dispose-checks')) return { dirty: 0, unpushed: 1, unmerged: 0 };
        if (route.includes('/delete-helpers-preview')) return { ok: true, message: 'No helpers', helperIds: [] };
        if (route.includes('/helper-access')) return { freeAgentMode: false, permissionMode: 'auto', access: 'ask', level: 'standard', ceiling: 'standard', ceilingAccess: 'ask', clamped: false };
        if (route.includes('/grants')) return { rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false };
        if (route.includes('/grant-tools')) return { 'agent.read': ['read_output'] };
        if (route.includes('/agent-backup')) return null;
        return {};
      }, async (asked) => {
        await expect(annexClient.requestAgentHelpers(fingerprint, 'p1', 'a1', { recursive: false, includeDisposed: true })).resolves.toEqual([]);
        await expect(annexClient.requestAgentDisposeChecks(fingerprint, 'p1', 'h1')).resolves.toEqual({ dirty: 0, unpushed: 1, unmerged: 0 });
        await expect(annexClient.requestAgentDeleteHelpersPreview(fingerprint, 'p1', 'a1', 'dispose')).resolves.toEqual({ ok: true, message: 'No helpers', helperIds: [] });
        await expect(annexClient.requestAgentHelperAccess(fingerprint, 'p1', 'a1', 'claude-code')).resolves.toEqual({
          freeAgentMode: false,
          permissionMode: 'auto',
          access: 'ask',
          level: 'standard',
          ceiling: 'standard',
          ceilingAccess: 'ask',
          clamped: false,
        });
        await expect(annexClient.requestAgentGrants(fingerprint, 'p1', 'a1')).resolves.toEqual({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false });
        await expect(annexClient.requestAgentGrantTools(fingerprint)).resolves.toEqual({ 'agent.read': ['read_output'] });
        await expect(annexClient.requestAgentBackupInfo(fingerprint, 'p1')).resolves.toBeNull();
        expect(asked).toEqual([
          '/api/v1/projects/p1/agents/a1/helpers?recursive=false&includeDisposed=true',
          '/api/v1/projects/p1/agents/h1/dispose-checks',
          '/api/v1/projects/p1/agents/a1/delete-helpers-preview?choice=dispose',
          '/api/v1/projects/p1/agents/a1/helper-access?helperProvider=claude-code',
          '/api/v1/projects/p1/agents/a1/grants',
          '/api/v1/app/grant-tools',
          '/api/v1/projects/p1/agent-backup',
        ]);
        await expect(annexClient.requestAgentGrants(fingerprint, '../bad', 'a1')).rejects.toThrow(/invalid/i);
        expect(asked).toHaveLength(7);
      });
    });

    it('posts agent parity write routes and refuses malformed ids before dialling (#4666)', async () => {
      await host((route) => {
        if (route.includes('/remove-disposed') && route.includes('/projects/')) return { ok: true, message: 'Removed from agents list' };
        if (route === '/api/v1/agents/remove-disposed') return { removed: 1, failed: [] };
        if (route.includes('/turn-off-orchestration')) return { ok: true, message: 'Orchestration turned off', helperIds: [] };
        if (route.includes('/sessions/') && route.endsWith('/name')) return { ok: true };
        if (route.endsWith('/grants/reset')) return { rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false };
        if (route.endsWith('/grants')) return { rows: [], carried: [], helper: false, dispatcher: false, orchestrates: true };
        if (route.endsWith('/agent-backup/restore')) return { restoredCount: 1, agents: [] };
        return {};
      }, async (asked) => {
        await expect(annexClient.requestRemoveDisposed(fingerprint, 'p1', 'h1')).resolves.toEqual({ ok: true, message: 'Removed from agents list' });
        await expect(annexClient.requestRemoveDisposedMany(fingerprint, [{ projectId: 'p1', agentId: 'h1' }])).resolves.toEqual({ removed: 1, failed: [] });
        await expect(annexClient.requestTurnOffOrchestration(fingerprint, 'p1', 'a1', 'keep', false)).resolves.toEqual({ ok: true, message: 'Orchestration turned off', helperIds: [] });
        await expect(annexClient.requestUpdateSessionName(fingerprint, 'p1', 'a1', 'sess-1', 'My session')).resolves.toBeUndefined();
        await expect(annexClient.requestSetAgentGrant(fingerprint, 'p1', 'a1', { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' })).resolves.toEqual({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: true });
        await expect(annexClient.requestResetAgentGrants(fingerprint, 'p1', 'a1')).resolves.toEqual({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false });
        await expect(annexClient.requestRestoreFromBackup(fingerprint, 'p1')).resolves.toEqual({ restoredCount: 1, agents: [] });
        expect(asked).toEqual([
          '/api/v1/projects/p1/agents/h1/remove-disposed',
          '/api/v1/agents/remove-disposed',
          '/api/v1/projects/p1/agents/a1/turn-off-orchestration',
          '/api/v1/agents/a1/sessions/sess-1/name',
          '/api/v1/projects/p1/agents/a1/grants',
          '/api/v1/projects/p1/agents/a1/grants/reset',
          '/api/v1/projects/p1/agent-backup/restore',
        ]);
        await expect(annexClient.requestSetAgentGrant(fingerprint, '../bad', 'a1', { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' })).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestUpdateSessionName(fingerprint, 'p1', 'a1', '../bad', 'x')).rejects.toThrow(/invalid/i);
        expect(asked).toHaveLength(7);
      });
    });

    it('calls #4675 project parity routes and refuses malformed project ids before dialling', async () => {
      let stateBody: unknown;
      await host((route, body) => {
        if (route === '/api/v1/projects/repo-keys') return { repoKeys: { p1: 'github.com/org/repo' } };
        if (route === '/api/v1/projects/p1/check-git') return { isGitRepo: true };
        if (route === '/api/v1/projects/p1/git-init') return { ok: true };
        if (route === '/api/v1/projects/reorder') return { projects: [{ id: 'p1', name: 'P1', path: '/p1' }] };
        if (route === '/api/v1/projects/p1/clubhouse-files') return { files: ['agents.json'] };
        if (route === '/api/v1/projects/state') {
          stateBody = body;
          return { state: { pinnedProjectIds: [], inactiveProjectIds: [], projectActivity: {}, idleDays: 14 } };
        }
        return {};
      }, async (asked) => {
        await expect(annexClient.requestProjectRepoKeys(fingerprint)).resolves.toEqual({ repoKeys: { p1: 'github.com/org/repo' } });
        await expect(annexClient.requestProjectCheckGit(fingerprint, 'p1')).resolves.toBe(true);
        await expect(annexClient.requestProjectGitInit(fingerprint, 'p1')).resolves.toBe(true);
        await expect(annexClient.requestProjectReorder(fingerprint, ['p1'])).resolves.toEqual({ projects: [{ id: 'p1', name: 'P1', path: '/p1' }] });
        await expect(annexClient.requestProjectClubhouseFiles(fingerprint, 'p1')).resolves.toEqual(['agents.json']);
        await expect(annexClient.requestProjectStateApply(fingerprint, { type: 'setIdleDays', days: 14 })).resolves.toMatchObject({ idleDays: 14 });
        expect(stateBody).toEqual({ op: { type: 'setIdleDays', days: 14 } });
        expect(asked).toEqual([
          '/api/v1/projects/repo-keys',
          '/api/v1/projects/p1/check-git',
          '/api/v1/projects/p1/git-init',
          '/api/v1/projects/reorder',
          '/api/v1/projects/p1/clubhouse-files',
          '/api/v1/projects/state',
        ]);
        await expect(annexClient.requestProjectCheckGit(fingerprint, '../bad')).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestProjectReorder(fingerprint, ['../bad'])).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestProjectStateApply(fingerprint, { type: 'setPinned', projectId: '../bad', pinned: true })).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestProjectStateApply(fingerprint, { type: 'forget', projectIds: ['../bad'] })).rejects.toThrow(/invalid/i);
        expect(asked).toHaveLength(6);
      });

      // Preserves truncated flag on repo-keys and reorder replies.
      await host((route) => {
        if (route === '/api/v1/projects/repo-keys') return { repoKeys: { p1: 'github.com/org/repo' }, truncated: true };
        if (route === '/api/v1/projects/reorder') return { projects: [{ id: 'p1', name: 'P1', path: '/p1' }], truncated: true };
        return {};
      }, async () => {
        await expect(annexClient.requestProjectRepoKeys(fingerprint)).resolves.toEqual({
          repoKeys: { p1: 'github.com/org/repo' },
          truncated: true,
        });
        await expect(annexClient.requestProjectReorder(fingerprint, ['p1'])).resolves.toEqual({
          projects: [{ id: 'p1', name: 'P1', path: '/p1' }],
          truncated: true,
        });
      });

      // Malformed server response shapes are rejected on all 6 #4675 client helpers.
      await host(() => ({ unexpected: true }), async () => {
        await expect(annexClient.requestProjectRepoKeys(fingerprint)).rejects.toThrow(/invalid project repo-keys/i);
        await expect(annexClient.requestProjectCheckGit(fingerprint, 'p1')).rejects.toThrow(/invalid project check-git/i);
        await expect(annexClient.requestProjectGitInit(fingerprint, 'p1')).rejects.toThrow(/invalid project git-init/i);
        await expect(annexClient.requestProjectReorder(fingerprint, ['p1'])).rejects.toThrow(/invalid project reorder/i);
        await expect(annexClient.requestProjectClubhouseFiles(fingerprint, 'p1')).rejects.toThrow(/invalid project clubhouse-files/i);
        await expect(annexClient.requestProjectStateApply(fingerprint, { type: 'setIdleDays', days: 14 })).rejects.toThrow(/invalid project state/i);
      });
    });

    it('calls #4675 project write parity routes, enforces input validation, rejects malformed shapes, and rejects echoed env', async () => {
      await host((route) => {
        if (route === '/api/v1/projects/p1/launch-wrapper') {
          return { ok: true, configured: true, binary: 'wrap', separator: '--', envNames: ['TOKEN'], hasEnv: true };
        }
        if (route === '/api/v1/projects/p1/mcp-catalog') return { ok: true, count: 1 };
        if (route === '/api/v1/projects/p1/default-mcps') return { ok: true, mcpIds: ['ado'] };
        if (route === '/api/v1/projects/links') return { view: { revision: 2, links: [['p1', 'p2']], keptSeparate: [] } };
        if (route === '/api/v1/projects/p1/reset') return { ok: true };
        if (route === '/api/v1/projects/imports/retire-review') {
          return {
            ok: true,
            value: {
              id: 'rev-1', importId: 'imp-1', agentId: 'dispatcher', destination: '/projects/repo',
              outcome: { phase: 'failed', failedAt: 'initializing', reason: 'history_unavailable' },
            },
          };
        }
        if (route === '/api/v1/projects/imports/retire') {
          return {
            ok: true,
            value: {
              id: 'imp-1', plan: { destination: '/projects/repo' }, phase: 'failed', recovery: 'Retired.',
            },
          };
        }
        return {};
      }, async (asked) => {
        await expect(annexClient.requestProjectWriteLaunchWrapper(fingerprint, 'p1', {
          binary: 'wrap', separator: '--', orchestratorMap: {}, env: { TOKEN: 'secret' },
        })).resolves.toEqual({ configured: true, binary: 'wrap', separator: '--', envNames: ['TOKEN'], hasEnv: true });
        await expect(annexClient.requestProjectWriteMcpCatalog(fingerprint, 'p1', [{ id: 'ado', name: 'ADO', description: 'Boards' }])).resolves.toEqual({ count: 1 });
        await expect(annexClient.requestProjectWriteDefaultMcps(fingerprint, 'p1', ['ado'])).resolves.toEqual(['ado']);
        await expect(annexClient.requestProjectLinksApply(fingerprint, { type: 'link', a: 'p1', b: 'p2' })).resolves.toEqual({ revision: 2, links: [['p1', 'p2']], keptSeparate: [] });
        await expect(annexClient.requestProjectReset(fingerprint, 'p1', 'Project One')).resolves.toBe(true);
        await expect(annexClient.requestProjectImportRetireReview(fingerprint, 'dispatcher', 'imp-1', '/projects/repo')).resolves.toMatchObject({ ok: true, value: { id: 'rev-1' } });
        await expect(annexClient.requestProjectImportRetire(fingerprint, 'rev-1')).resolves.toMatchObject({ ok: true, value: { id: 'imp-1' } });

        // Client-side validation rejects malformed inputs before dialling.
        await expect(annexClient.requestProjectWriteLaunchWrapper(fingerprint, '../bad', null)).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestProjectReset(fingerprint, 'p1', '')).rejects.toThrow(/invalid project reset confirmation/i);
        await expect(annexClient.requestProjectImportRetire(fingerprint, '')).rejects.toThrow(/invalid import retirement confirmation/i);
        expect(asked).toHaveLength(7);
      });

      // Rejects malformed responses and any response echoing an `env` field.
      await host(() => ({ ok: true, configured: true, binary: 'w', separator: '--', envNames: [], hasEnv: true, env: { LEAK: 'x' } }), async () => {
        await expect(annexClient.requestProjectWriteLaunchWrapper(fingerprint, 'p1', null)).rejects.toThrow(/invalid project write-launch-wrapper/i);
      });
      await host(() => ({ unexpected: true }), async () => {
        await expect(annexClient.requestProjectWriteMcpCatalog(fingerprint, 'p1', [])).rejects.toThrow(/invalid project write-mcp-catalog/i);
        await expect(annexClient.requestProjectWriteDefaultMcps(fingerprint, 'p1', [])).rejects.toThrow(/invalid project write-default-mcps/i);
        await expect(annexClient.requestProjectLinksApply(fingerprint, { type: 'unlink', a: 'p1' })).rejects.toThrow(/invalid project links/i);
        await expect(annexClient.requestProjectReset(fingerprint, 'p1', 'Alpha')).rejects.toThrow(/invalid project reset/i);
        await expect(annexClient.requestProjectImportRetireReview(fingerprint, 'dispatcher', 'imp-1', '/p')).rejects.toThrow(/invalid project import-retire-review/i);
        await expect(annexClient.requestProjectImportRetire(fingerprint, 'rev-1')).rejects.toThrow(/invalid project import-retire/i);
      });
    });

    it('calls #4676 Annex settings and network-member parity routes, preserves truncated, and shape-checks replies', async () => {
      const sampleSettings = {
        enableServer: true,
        enableClient: true,
        deviceName: 'Studio Mac',
        alias: 'Studio',
        icon: 'computer',
        color: 'indigo',
        autoReconnect: true,
      };
      const sampleMembers = [
        {
          fingerprint: 'aa:bb:cc',
          name: 'Laptop',
          kind: 'desktop' as const,
          connected: true,
          memberCount: 2,
          lastHeard: '2026-12-06T00:00:00.000Z',
        },
      ];
      let membersReply: unknown = { members: sampleMembers };
      let settingsReply: unknown = { settings: sampleSettings };
      let renameReply: unknown = { renamed: true };
      await host((route) => {
        if (route === '/api/v1/annex/settings') return settingsReply;
        if (route === '/api/v1/annex/network-members') return membersReply;
        if (route === '/api/v1/annex/devices/rename') return renameReply;
        return {};
      }, async (asked) => {
        await expect(annexClient.requestAnnexSettings(fingerprint)).resolves.toEqual(sampleSettings);
        await expect(annexClient.requestAnnexNetworkMembers(fingerprint)).resolves.toEqual({
          members: sampleMembers,
          truncated: false,
        });
        membersReply = { members: sampleMembers, truncated: true };
        await expect(annexClient.requestAnnexNetworkMembers(fingerprint)).resolves.toEqual({
          members: sampleMembers,
          truncated: true,
        });
        await expect(annexClient.requestRenameAnnexDevice(fingerprint, 'aa:bb:cc', 'Studio Pro')).resolves.toBe(true);
        expect(asked).toEqual([
          '/api/v1/annex/settings',
          '/api/v1/annex/network-members',
          '/api/v1/annex/network-members',
          '/api/v1/annex/devices/rename',
        ]);

        // Reject malformed inputs before dialling.
        await expect(annexClient.requestRenameAnnexDevice(fingerprint, '', 'Studio')).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestRenameAnnexDevice(fingerprint, 'aa:bb', '')).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestRenameAnnexDevice(fingerprint, 'aa:bb', 'x'.repeat(201))).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestRenameAnnexDevice(fingerprint, 'aa:bb', 'Studio\u202e')).rejects.toThrow(/invalid/i);
        await expect(annexClient.requestRenameAnnexDevice(fingerprint, 'aa:bb', 'Studio\u200b')).rejects.toThrow(/invalid/i);
        expect(asked).toHaveLength(4);

        // Reject malformed host replies.
        settingsReply = { settings: { enableServer: 'yes' } };
        await expect(annexClient.requestAnnexSettings(fingerprint)).rejects.toThrow('Invalid Annex settings response');
        membersReply = { members: [{ fingerprint: 'aa:bb:cc', kind: 'invalid' }] };
        await expect(annexClient.requestAnnexNetworkMembers(fingerprint)).rejects.toThrow('Invalid Annex network members response');
        membersReply = { members: sampleMembers, truncated: 'yes' };
        await expect(annexClient.requestAnnexNetworkMembers(fingerprint)).rejects.toThrow('Invalid Annex network members response');
        renameReply = { renamed: 'yes' };
        await expect(annexClient.requestRenameAnnexDevice(fingerprint, 'aa:bb:cc', 'Studio Pro')).rejects.toThrow('Invalid Annex rename response');
      });
    });

    it('calls #4674 feedback parity routes, preserves truncated on app list reads, and shape-checks replies', async () => {
      const sampleStatus = {
        started: true,
        state: 'connected' as const,
        connected: true,
        enrolled: true,
        canCapture: true,
        notice: null,
        expiresAt: '2027-01-05T00:00:00.000Z',
        storage: { available: true as const },
        outbox: {
          state: 'idle',
          pending: 1,
          blocked: 0,
          heldForEnrollment: 1,
          heldBytes: 1024,
          heldUnreadable: 0,
          heldUnreadableBytes: 0,
          releaseToken: 'r'.repeat(64),
          clearToken: 'c'.repeat(64),
          bytes: 1024,
          maxItems: 10,
          maxBytes: 32 * 1024 * 1024,
        },
        received: [],
      };
      let statusReply: unknown = sampleStatus;
      let connectReply: unknown = { connected: true, status: sampleStatus };
      let disconnectReply: unknown = { forgotten: true, revoked: true, status: { ...sampleStatus, state: 'disconnected', connected: false, enrolled: false, canCapture: false } };
      let releaseReply: unknown = { released: 1, remaining: 0, failed: 0, status: sampleStatus };
      let clearReply: unknown = { cleared: 1, remaining: 0, failed: 0, status: sampleStatus };
      let namespacesReply: unknown = { namespaces: ['core:ipc'], truncated: true };
      let themeReply: unknown = { settings: { themeId: 'catppuccin-mocha' }, availableThemes: [], revision: 'a'.repeat(64), truncated: true };

      await host((route) => {
        if (route === '/api/v1/app/feedback/status') return statusReply;
        if (route === '/api/v1/app/feedback/connect') return connectReply;
        if (route === '/api/v1/app/feedback/disconnect') return disconnectReply;
        if (route === '/api/v1/app/feedback/held/release') return releaseReply;
        if (route === '/api/v1/app/feedback/held/clear') return clearReply;
        if (route === '/api/v1/app/logging/namespaces') return namespacesReply;
        if (route === '/api/v1/app/theme') return themeReply;
        return {};
      }, async (asked) => {
        await expect(annexClient.requestAppFeedbackStatus(fingerprint)).resolves.toEqual(sampleStatus);
        await expect(annexClient.requestConnectAppFeedback(fingerprint, 'A'.repeat(43))).resolves.toEqual({ connected: true, status: sampleStatus });
        await expect(annexClient.requestDisconnectAppFeedback(fingerprint)).resolves.toEqual({ forgotten: true, revoked: true, status: { ...sampleStatus, state: 'disconnected', connected: false, enrolled: false, canCapture: false } });
        await expect(annexClient.requestReleaseHeldAppFeedback(fingerprint, 'r'.repeat(64))).resolves.toEqual({ released: 1, remaining: 0, failed: 0, status: sampleStatus });
        await expect(annexClient.requestClearHeldAppFeedback(fingerprint, 'c'.repeat(64))).resolves.toEqual({ cleared: 1, remaining: 0, failed: 0, status: sampleStatus });
        await expect(annexClient.requestAppLoggingNamespaces(fingerprint)).resolves.toEqual({ namespaces: ['core:ipc'], truncated: true });
        await expect(annexClient.requestAppTheme(fingerprint)).resolves.toEqual({
          settings: { themeId: 'catppuccin-mocha' },
          availableThemes: [],
          revision: 'a'.repeat(64),
          truncated: true,
        });
        expect(asked).toEqual([
          '/api/v1/app/feedback/status',
          '/api/v1/app/feedback/connect',
          '/api/v1/app/feedback/disconnect',
          '/api/v1/app/feedback/held/release',
          '/api/v1/app/feedback/held/clear',
          '/api/v1/app/logging/namespaces',
          '/api/v1/app/theme',
        ]);

        // Reject invalid client arguments before dialling
        await expect(annexClient.requestConnectAppFeedback(fingerprint, '')).rejects.toThrow('Invalid invitation');
        await expect(annexClient.requestConnectAppFeedback(fingerprint, '   ')).rejects.toThrow('Invalid invitation');
        await expect(annexClient.requestConnectAppFeedback(fingerprint, 'inv\n')).rejects.toThrow('Invalid invitation');
        await expect(annexClient.requestConnectAppFeedback(fingerprint, 'x'.repeat(257))).rejects.toThrow('Invalid invitation');
        await expect(annexClient.requestReleaseHeldAppFeedback(fingerprint, '')).rejects.toThrow('Invalid releaseToken');
        await expect(annexClient.requestClearHeldAppFeedback(fingerprint, 'tok\n')).rejects.toThrow('Invalid clearToken');
        expect(asked).toHaveLength(7);

        // Reject malformed host replies
        statusReply = { started: 'yes' };
        await expect(annexClient.requestAppFeedbackStatus(fingerprint)).rejects.toThrow('Invalid feedback status response');
        connectReply = { connected: 'yes', status: sampleStatus };
        await expect(annexClient.requestConnectAppFeedback(fingerprint, 'A'.repeat(43))).rejects.toThrow('Invalid feedback connect response');
        disconnectReply = { forgotten: true, revoked: 'yes', status: sampleStatus };
        await expect(annexClient.requestDisconnectAppFeedback(fingerprint)).rejects.toThrow('Invalid feedback disconnect response');
        releaseReply = { released: 1, remaining: 0, failed: 0, code: 'unknown', status: sampleStatus };
        await expect(annexClient.requestReleaseHeldAppFeedback(fingerprint, 'r'.repeat(64))).rejects.toThrow('Invalid feedback release-held response');
        clearReply = { cleared: '1', remaining: 0, failed: 0, status: sampleStatus };
        await expect(annexClient.requestClearHeldAppFeedback(fingerprint, 'c'.repeat(64))).rejects.toThrow('Invalid feedback clear-held response');
        namespacesReply = { namespaces: ['ok'], truncated: 'yes' };
        await expect(annexClient.requestAppLoggingNamespaces(fingerprint)).rejects.toThrow('Invalid logging namespaces response');
        themeReply = { settings: { themeId: 123 }, availableThemes: [], revision: 'a'.repeat(64) };
        await expect(annexClient.requestAppTheme(fingerprint)).rejects.toThrow('Invalid theme response');
      });
    });

    it('validates inputs and response shapes for remote telemetry credential and backfill routes (#4665)', async () => {
      const sampleStatus = {
        exportPaused: false,
        enabled: true,
        running: true,
        destinations: [
          {
            id: 'azure',
            kind: 'azure' as const,
            label: 'Azure Application Insights',
            enabled: true,
            level: 'standard' as const,
            preset: 'all' as const,
            configured: true,
            active: true,
            health: { state: 'ok' as const },
            offlineQueue: true,
          },
        ],
        sampleRate: 1,
        azure: { configured: true },
        otlp: { configured: false, temporality: 'cumulative' as const },
        consentAccepted: true,
        secureStorage: 'available' as const,
        weakStorageAccepted: false,
        offlineItems: 0,
      };
      const sampleOffer = { destinationId: 'azure', until: 2000, oldest: 1000, days: 1, bytes: 512 };
      const sampleBackfillStatus = { destinationId: 'azure', state: 'running' as const, spans: 1, logs: 2, metricPoints: 0, filtered: 0, runsDone: 0, runsTotal: 1 };

      let statusReply: unknown = { status: { ...sampleStatus, azure: { configured: true, ikeyLast4: 'STRIP' } } };
      let saveAzureReply: unknown = { ok: false, reason: 'needs_confirmation', needs: ['destination'], host: 'should-be-stripped', status: sampleStatus };
      let clearAzureReply: unknown = { ok: true, status: { ...sampleStatus, azure: { configured: false } } };
      let saveOtlpReply: unknown = { ok: true, status: { ...sampleStatus, otlp: { configured: true, temporality: 'cumulative' } } };
      let clearOtlpReply: unknown = { ok: true, status: sampleStatus };
      let offerReply: unknown = { offer: sampleOffer };
      let bStatusReply: unknown = { status: sampleBackfillStatus };
      let startReply: unknown = { ok: true };
      let cancelReply: unknown = { ok: true };
      let dismissReply: unknown = { ok: true };

      const placeholderCs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://example.applicationinsights.azure.com/';

      await host((route) => {
        if (route === '/api/v1/app/telemetry/status') return statusReply;
        if (route === '/api/v1/app/telemetry/azure') return saveAzureReply;
        if (route === '/api/v1/app/telemetry/azure/clear') return clearAzureReply;
        if (route === '/api/v1/app/telemetry/otlp') return saveOtlpReply;
        if (route === '/api/v1/app/telemetry/otlp/clear') return clearOtlpReply;
        if (route === '/api/v1/app/telemetry/destinations/azure/backfill/offer') return offerReply;
        if (route === '/api/v1/app/telemetry/destinations/azure/backfill/status') return bStatusReply;
        if (route === '/api/v1/app/telemetry/destinations/azure/backfill/start') return startReply;
        if (route === '/api/v1/app/telemetry/destinations/azure/backfill/cancel') return cancelReply;
        if (route === '/api/v1/app/telemetry/destinations/azure/backfill/dismiss') return dismissReply;
        return {};
      }, async (asked) => {
        // Strips any unexpected extra fields so presence-only invariants hold client-side too.
        await expect(annexClient.requestAppTelemetryStatus(fingerprint)).resolves.toEqual(sampleStatus);
        const confirmRes = await annexClient.requestAppTelemetrySaveAzure(fingerprint, placeholderCs);
        expect(confirmRes).toEqual({ ok: false, reason: 'needs_confirmation', needs: ['destination'], status: sampleStatus });
        expect('host' in confirmRes).toBe(false);
        await expect(annexClient.requestAppTelemetryClearAzure(fingerprint)).resolves.toEqual({ ok: true, status: { ...sampleStatus, azure: { configured: false } } });
        await expect(annexClient.requestAppTelemetrySaveOtlp(
          fingerprint,
          { endpoint: 'https://collector.example.test', headers: [{ name: 'x-placeholder', value: 'PLACEHOLDER' }] },
          { weakStorage: true },
        )).resolves.toEqual({ ok: true, status: { ...sampleStatus, otlp: { configured: true, temporality: 'cumulative' } } });
        await expect(annexClient.requestAppTelemetryClearOtlp(fingerprint)).resolves.toEqual({ ok: true, status: sampleStatus });
        await expect(annexClient.requestAppTelemetryBackfillOffer(fingerprint, 'azure')).resolves.toEqual(sampleOffer);
        await expect(annexClient.requestAppTelemetryBackfillStatus(fingerprint, 'azure')).resolves.toEqual(sampleBackfillStatus);
        await expect(annexClient.requestAppTelemetryBackfillStart(fingerprint, 'azure', 7)).resolves.toEqual({ ok: true });
        await expect(annexClient.requestAppTelemetryBackfillCancel(fingerprint, 'azure')).resolves.toBeUndefined();
        await expect(annexClient.requestAppTelemetryBackfillDismiss(fingerprint, 'azure')).resolves.toBeUndefined();
        expect(asked).toHaveLength(10);

        // Pre-dial validation rejects bad inputs without sending requests.
        await expect(annexClient.requestAppTelemetrySaveAzure(fingerprint, '   ')).rejects.toThrow('Invalid Azure connection string');
        await expect(annexClient.requestAppTelemetrySaveOtlp(fingerprint, { endpoint: 'https://collector.example.test', headers: [{ name: 'x-a', value: 123 as never }] })).rejects.toThrow('Invalid OTLP header');
        await expect(annexClient.requestAppTelemetryBackfillStart(fingerprint, 'azure', 99 as never)).rejects.toThrow('Invalid backfill range');
        expect(asked).toHaveLength(10);

        // Malformed host replies are rejected.
        statusReply = { status: { enabled: 'yes' } };
        await expect(annexClient.requestAppTelemetryStatus(fingerprint)).rejects.toThrow('Invalid telemetry status response');
        saveAzureReply = { ok: true, status: { bad: true } };
        await expect(annexClient.requestAppTelemetrySaveAzure(fingerprint, placeholderCs)).rejects.toThrow('Invalid telemetry save-azure response');
        clearAzureReply = { ok: 'yes' };
        await expect(annexClient.requestAppTelemetryClearAzure(fingerprint)).rejects.toThrow('Invalid telemetry clear-azure response');
        saveOtlpReply = { ok: false, reason: 'needs_confirmation', needs: ['unknown'], status: sampleStatus };
        await expect(annexClient.requestAppTelemetrySaveOtlp(fingerprint, { endpoint: 'https://collector.example.test', headers: [] })).rejects.toThrow('Invalid telemetry save-otlp response');
        clearOtlpReply = null;
        await expect(annexClient.requestAppTelemetryClearOtlp(fingerprint)).rejects.toThrow('Invalid telemetry clear-otlp response');
        offerReply = { offer: { destinationId: 'azure', until: 'bad' } };
        await expect(annexClient.requestAppTelemetryBackfillOffer(fingerprint, 'azure')).rejects.toThrow('Invalid telemetry backfill-offer response');
        bStatusReply = { status: { destinationId: 'azure', state: 'bogus' } };
        await expect(annexClient.requestAppTelemetryBackfillStatus(fingerprint, 'azure')).rejects.toThrow('Invalid telemetry backfill-status response');
        startReply = { ok: 'yes' };
        await expect(annexClient.requestAppTelemetryBackfillStart(fingerprint, 'azure', 'all')).rejects.toThrow('Invalid telemetry backfill-start response');
        cancelReply = { ok: false };
        await expect(annexClient.requestAppTelemetryBackfillCancel(fingerprint, 'azure')).rejects.toThrow('Invalid telemetry backfill-cancel response');
        dismissReply = { ok: false };
        await expect(annexClient.requestAppTelemetryBackfillDismiss(fingerprint, 'azure')).rejects.toThrow('Invalid telemetry backfill-dismiss response');
      });
    });
  });

  describe('remaining reverse consumers', () => {
    const fingerprint = 'remaining-peer';
    const iconSnapshot = (): Record<string, unknown> => ({
      type: 'snapshot', payload: {
        protocolVersion: 2, lastSeq: 1,
        projects: Array.from({ length: 9 }, (_, index) => ({ id: `icon-${index}`, icon: `${index}.png` })),
        agents: {}, quickAgents: {},
      },
    });
    let peer: AnnexPeer;
    let accepted: boolean;
    let epoch: number;
    let subscriptionCapable: boolean;
    const subscriptions: Array<{
      handlers: annexControl.SubscriptionHandlers;
      close: ReturnType<typeof vi.fn>;
      send: ReturnType<typeof vi.fn>;
    }> = [];

    beforeEach(() => {
      peer = {
        fingerprint, publicKey: 'remaining-public', alias: 'Remaining', icon: 'computer', color: 'indigo',
        pairedAt: '', lastSeen: '', role: 'member', kind: 'desktop',
        tlsCertificateFingerprint: 'remaining-pin', tlsCertificatePem: 'remaining-certificate',
      };
      accepted = true;
      epoch = 1;
      subscriptionCapable = false;
      subscriptions.length = 0;
      vi.mocked(annexPeers.getPeer).mockImplementation((key) => key === fingerprint ? peer : undefined);
      vi.mocked(annexPeers.listPeers).mockImplementation(() => [peer]);
      vi.spyOn(annexControl, 'getLinkReadiness').mockImplementation((key) => ({
        acceptedHere: key === fingerprint && accepted, openedHere: false,
      }));
      vi.spyOn(annexControl, 'getAcceptedLinkEpoch').mockImplementation(() => epoch);
      vi.spyOn(annexControl, 'hasReverseLink').mockImplementation((_key, feature) => accepted && (feature === 'request' || subscriptionCapable));
      vi.spyOn(annexControl, 'request').mockResolvedValue({ status: 200, headers: {}, body: Buffer.from('[]') });
      vi.spyOn(annexControl, 'subscribe').mockImplementation((_key, handlers) => {
        const subscription = { handlers, close: vi.fn(), send: vi.fn(() => true) };
        subscriptions.push(subscription);
        return { id: `subscription-${subscriptions.length}`, close: subscription.close, send: subscription.send };
      });
      annexClient.startClient();
    });

    afterEach(() => {
      annexClient.stopClient();
      vi.mocked(annexControl.getLinkReadiness).mockRestore();
      vi.mocked(annexControl.getAcceptedLinkEpoch).mockRestore();
      vi.mocked(annexControl.hasReverseLink).mockRestore();
      vi.mocked(annexControl.request).mockRestore();
      vi.mocked(annexControl.subscribe).mockRestore();
    });

    it.each([false, true])('REST-20 enforces an absolute deadline with dispatch boundary truth (POST started=%s)', async (started) => {
      vi.useFakeTimers();
      try {
        vi.mocked(annexControl.request).mockImplementation((_host, input, options) => {
          if (started && input.method === 'GET') return Promise.resolve({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ version: 1, epoch: '00000000-0000-4000-8000-000000000099' })) });
          return new Promise((_resolve, reject) => {
            const fail = () => reject(new annexControl.ControlRequestError('cancelled', input.method === 'POST', 'held-original'));
            options?.signal?.addEventListener('abort', fail, { once: true });
          });
        });
        const result = annexClient.requestDeleteDurable(fingerprint, `deadline-${started}`, 'agent', 'force');
        await vi.advanceTimersByTimeAsync(10_001);
        expect(await result).toMatchObject({ operationReceipt: { state: started ? 'unknown' : 'not-sent' } });
        expect(vi.mocked(annexControl.request).mock.calls.filter(c => c[1].method === 'POST')).toHaveLength(started ? 1 : 0);
        expect(https.request).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it('REST-20 preserves a scoped, proven predispatch refusal without lookup or resubmission', async () => {
      const epochId = '00000000-0000-4000-8000-000000000099';
      vi.mocked(annexControl.request).mockImplementation(async (_host, input) => {
        if (input.method === 'GET') return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ version: 1, epoch: epochId })) };
        const body = JSON.parse(input.body as string);
        const intentHash = (await import('./operation-receipts')).operationIntentHash(input.path, body);
        return { status: 409, headers: { 'x-clubhouse-operation-refusal': JSON.stringify({ ...body._operationReceipt, intentHash, notDispatched: true }) }, body: Buffer.from(JSON.stringify({ error: 'operation_epoch_mismatch' })) };
      });
      await expect(annexClient.requestDeleteDurable(fingerprint, 'refusal-project', 'agent', 'force')).rejects.toThrow('HTTP 409');
      expect(vi.mocked(annexControl.request).mock.calls.map(c => c[1].method)).toEqual(['GET', 'POST']);
    });

    it('REST-20 final Git POST preserves the selected target and queries only its original receipt after timeout', async () => {
      const epochId = '00000000-0000-4000-8000-000000000099';
      let claim!: { version: 1; epoch: string; intentId: string };
      let hash!: string;
      vi.mocked(annexControl.request).mockImplementation(async (_host, input) => {
        if (input.path === '/api/v1/operations/capabilities') return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ version: 1, epoch: epochId })) };
        if (input.method === 'POST') {
          const body = JSON.parse(input.body as string);
          claim = body._operationReceipt;
          hash = (await import('./operation-receipts')).operationIntentHash(input.path, body);
          throw new annexControl.ControlRequestError('timeout', true, 'original-write');
        }
        expect(input.path).toBe(`/api/v1/operations/receipt?${new URLSearchParams({ epoch: epochId, intentId: claim.intentId, intentHash: hash })}`);
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ ...claim, intentHash: hash, state: 'completed', response: { status: 200, body: { ok: true, message: 'Staged' } } })) };
      });
      const params = { operation: 'stage', path: 'same.txt', agentId: 'selected', expectedWorktreePath: '/selected', message: 'message', branch: 'branch', isUntracked: true, url: 'https://github.com/example/project/pull/1' };
      const pending = await annexClient.requestGitOperation(fingerprint, 'project /', params) as import('../../shared/operation-receipt').OperationOutcome;
      expect(pending.operationReceipt).toMatchObject({ host: fingerprint, state: 'unknown' });
      const post = vi.mocked(annexControl.request).mock.calls.find(c => c[1].method === 'POST')!;
      expect(post[1].path).toBe('/api/v1/projects/project%20%2F/git/stage');
      const { operation: _operation, ...body } = params;
      expect(JSON.parse(post[1].body as string)).toEqual({ ...body, _operationReceipt: claim });
      expect(post[2]).toMatchObject({ timeoutMs: 10_000, maxResponseBytes: 128 * 1024 });
      expect(await annexClient.requestOperationReceipt(fingerprint, pending.operationReceipt.id)).toEqual({ ok: true, message: 'Staged' });
      expect(vi.mocked(annexControl.request).mock.calls.map(c => c[1].method)).toEqual(['GET', 'POST', 'GET']);
      expect(https.request).not.toHaveBeenCalled();
    });

    it.each([
      ['tree', () => annexClient.requestFileTree(fingerprint, 'p /'), '/api/v1/projects/p%20%2F/files/tree'],
      ['digest', () => annexClient.requestBulletinDigest(fingerprint, 'g'), '/api/v1/group-projects/g/bulletin/digest'],
      ['topic', () => annexClient.requestBulletinTopicMessages(fingerprint, 'g', 't /'), '/api/v1/group-projects/g/bulletin/topics/t%20%2F'],
      ['messages', () => annexClient.requestBulletinAllMessages(fingerprint, 'g'), '/api/v1/group-projects/g/bulletin/messages'],
    ] as const)('routes the %s adapter once without an outgoing connection', async (_name, read, path) => {
      await expect(read()).resolves.toEqual([]);
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
        expect.objectContaining({ method: 'GET', path }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(https.get).not.toHaveBeenCalled();
      expect(https.request).not.toHaveBeenCalled();
    });

    it.each(['project', 'actions', 'dispatcher'] as const)('pins exact %s read HTTP bytes without a body or extra headers (#5467)', async kind => {
      const responseBytes = '{"result":{"content":[{"type":"text","text":"row \\"quoted\\" \\n café"}],"isError":false}}';
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(responseBytes) });
      const signal = new AbortController().signal;
      const query = { callerId: 'reader /', epoch: { sender: 'source:1', receiver: 'recipient:1' } };
      const options = { signal, maxResponseBytes: 1024 * 1024 };
      const result = kind === 'project' ? await annexClient.requestAgentProjectCatalog(fingerprint, query, options)
        : kind === 'actions' ? await annexClient.requestAgentActionsCatalog(fingerprint, query, options)
          : await annexClient.requestDispatcherRead(fingerprint, { callerId: query.callerId, targetId: 'dispatcher', tool: 'list_handoffs', args: { direction: 'sent', state: 'offered' }, epoch: query.epoch }, options);
      const [host, input, requestOptions] = vi.mocked(annexControl.request).mock.calls[0];
      expect(host).toBe(fingerprint);
      const path = kind === 'dispatcher'
        ? '/api/v1/network/dispatcher-read?callerId=reader+%2F&targetId=dispatcher&tool=list_handoffs&args=%7B%22direction%22%3A%22sent%22%2C%22state%22%3A%22offered%22%7D&sender=source%3A1&receiver=recipient%3A1'
        : `/api/v1/network/agent-${kind === 'project' ? 'project' : 'actions'}-catalog?callerId=reader+%2F&sender=source%3A1&receiver=recipient%3A1`;
      expect(JSON.stringify({ method: input.method, path: input.path, body: input.body, headers: input.headers })).toBe(JSON.stringify({ method: 'GET', path }));
      expect(input.body).toBeUndefined(); expect(input.headers).toBeUndefined();
      expect(Object.keys(input)).toEqual(['method', 'path', 'timeoutMs', 'signal', 'maxResponseBytes']);
      expect((input as { signal?: AbortSignal }).signal).toBe(signal);
      expect(requestOptions).toMatchObject({ signal: expect.any(AbortSignal), timeoutMs: 10_000, maxResponseBytes: 512 * 1024 });
      expect(JSON.stringify(result)).toBe('{"status":200,"body":' + responseBytes + '}');
      expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
    });
    it.each(['project', 'actions'] as const)('pins exact %s read follow-up query bytes (#5467)', async kind => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{"result":{"content":[]}}') });
      const query = { callerId: 'reader /', epoch: { sender: 'source:1', receiver: 'recipient:1' }, followUp: { operationId: 'original-operation', requestId: 'original-request' } };
      const options = { signal: new AbortController().signal, maxResponseBytes: 512 * 1024 };
      if (kind === 'project') await annexClient.requestAgentProjectCatalog(fingerprint, query, options);
      else await annexClient.requestAgentActionsCatalog(fingerprint, query, options);
      const [host, input] = vi.mocked(annexControl.request).mock.calls[0];
      expect(host).toBe(fingerprint);
      expect(input.path).toBe(`/api/v1/network/agent-${kind === 'project' ? 'project' : 'actions'}-catalog?callerId=reader+%2F&sender=source%3A1&receiver=recipient%3A1&operationId=original-operation&requestId=original-request`);
      expect(input.method).toBe('GET'); expect(input.body).toBeUndefined(); expect(input.headers).toBeUndefined();
      expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
    });

    it('MCP Actions catalog uses one bounded pinned GET with only the original foreign reader/publication, never the human catalog', async () => {
      const reply = { result: { content: [{ type: 'text', text: '{"count":0,"actions":[]}' }] } };
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(reply)) });
      const signal = new AbortController().signal;
      expect(await annexClient.requestAgentActionsCatalog(fingerprint, { callerId: 'reader', epoch: { sender: 'source', receiver: 'recipient' } }, { signal, maxResponseBytes: 1024 * 1024 })).toEqual({ status: 200, body: reply });
      const [host, input, options] = vi.mocked(annexControl.request).mock.calls[0];
      expect(host).toBe(fingerprint); expect(input.method).toBe('GET'); expect(input.body).toBeUndefined();
      expect(new URL(input.path, 'https://fixture').pathname).toBe('/api/v1/network/agent-actions-catalog');
      expect(Object.fromEntries(new URL(input.path, 'https://fixture').searchParams)).toEqual({ callerId: 'reader', sender: 'source', receiver: 'recipient' });
      expect(options).toMatchObject({ signal: expect.any(AbortSignal), timeoutMs: 10_000, maxResponseBytes: 512 * 1024 });
      expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
    });
    it('MCP Actions follow-up keeps the original pinned host, publication and exact opaque IDs on one GET', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{"result":{"content":[]}}') });
      await annexClient.requestAgentActionsCatalog(fingerprint, { callerId: 'reader', epoch: { sender: 'source', receiver: 'recipient' }, followUp: { operationId: 'original-operation', requestId: 'original-request' } }, { signal: new AbortController().signal, maxResponseBytes: 512 * 1024 });
      const [host, input] = vi.mocked(annexControl.request).mock.calls[0];
      expect(host).toBe(fingerprint); expect(input.method).toBe('GET'); expect(input.body).toBeUndefined();
      expect(Object.fromEntries(new URL(input.path, 'https://fixture').searchParams)).toEqual({ callerId: 'reader', sender: 'source', receiver: 'recipient', operationId: 'original-operation', requestId: 'original-request' });
      expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
    });
    it('PHONE11 v2 uses the reviewed epoch and original id for exactly one POST even on epoch mismatch', async () => {
      const refusal = { version: 1, epoch: 'replacement', commandId: 'original-id', status: 'rejected', error: { code: 'epoch_mismatch' } };
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 409, headers: {}, body: Buffer.from(JSON.stringify(refusal)) });
      const command = { type: 'agent.spawn', contractVersion: 2, epoch: 'reviewed-host', projectId: 'project', prompt: 'Synthetic task', access: 'auto', parentAgentId: 'parent' };
      expect(await annexClient.sendChatCommand(fingerprint, command, 'original-id')).toEqual(refusal);
      expect(annexControl.request).toHaveBeenCalledOnce();
      const [host, request] = vi.mocked(annexControl.request).mock.calls[0];
      expect(host).toBe(fingerprint); expect(request.method).toBe('POST'); expect(request.path).toBe('/api/v1/mobile/commands');
      expect(JSON.parse(String(request.body))).toEqual({ ...command, version: 1, commandId: 'original-id' });
      expect(https.request).not.toHaveBeenCalled();
    });
    it.each([undefined, '', ' ', 'epoch\nchanged', 12, 'x'.repeat(129)])('PHONE11 v2 refuses invalid reviewed epoch %j without capability read or POST', async epoch => {
      await expect(annexClient.sendChatCommand(fingerprint, { type: 'agent.spawn', contractVersion: 2, epoch, projectId: 'project', prompt: 'Synthetic task' })).rejects.toThrow('reviewed host epoch');
      expect(annexControl.request).not.toHaveBeenCalled(); expect(https.request).not.toHaveBeenCalled();
    });

    it.each(['pending', 'lost', 'wrong-reply', 'wrong-version', 'error-http'] as const)('PHONE16 %s reply uses one original POST then exact-ID status GET only', async disposition => {
      const terminal = { version: 1, epoch: 'reviewed-policy', commandId: 'policy-id', status: 'completed' };
      if (disposition === 'lost') vi.mocked(annexControl.request).mockRejectedValueOnce(new Error('inert lost reply'));
      else vi.mocked(annexControl.request).mockResolvedValueOnce({ status: disposition === 'error-http' ? 500 : 202, headers: {}, body: Buffer.from(JSON.stringify({ ...terminal, version: disposition === 'wrong-version' ? 2 : 1, status: disposition === 'pending' ? 'pending' : 'completed', commandId: disposition === 'wrong-reply' ? 'another-id' : 'policy-id' })) });
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(terminal)) });
      const command = { type: 'agent.update', agentId: 'selected', sandbox: null, epoch: 'reviewed-policy', expectedState: 'a'.repeat(48) };
      expect(await annexClient.sendChatCommand(fingerprint, command, 'policy-id')).toEqual(terminal);
      const calls = vi.mocked(annexControl.request).mock.calls;
      expect(calls.map(call => [call[0], call[1].method, call[1].path])).toEqual([
        [fingerprint, 'POST', '/api/v1/mobile/commands?receiptVersion=1'],
        [fingerprint, 'GET', '/api/v1/mobile/command-receipt?epoch=reviewed-policy&commandId=policy-id'],
      ]);
      expect(JSON.parse(String(calls[0][1].body))).toEqual({ ...command, version: 1, commandId: 'policy-id' });
      expect(calls[1][1].body).toBeUndefined(); expect(https.request).not.toHaveBeenCalled();
    });
    describe('PHONE16 pending outcome and plain refusal (#4109)', () => {
      const command = { type: 'agent.update', agentId: 'selected', sandbox: null, epoch: 'reviewed-policy', expectedState: 'a'.repeat(48) };
      const receipt = (status: string) => ({ version: 1, epoch: 'reviewed-policy', commandId: 'policy-id', status });
      const reply = (status: number, body: unknown) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });
      const methods = () => vi.mocked(annexControl.request).mock.calls.map(call => call[1].method);
      afterEach(() => { vi.useRealTimers(); });

      it('a pending receipt is read again, GET only with the same epoch and id, until it settles', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(202, receipt('pending')));
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, receipt('pending')));
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, receipt('pending')));
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, receipt('completed')));
        const outcome = annexClient.sendChatCommand(fingerprint, command, 'policy-id');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await outcome).toEqual(receipt('completed'));
        expect(methods()).toEqual(['POST', 'GET', 'GET', 'GET']);
        for (const call of vi.mocked(annexControl.request).mock.calls.slice(1)) {
          expect(call[1].path).toBe('/api/v1/mobile/command-receipt?epoch=reviewed-policy&commandId=policy-id'); expect(call[1].body).toBeUndefined();
        }
      });
      it('a pending receipt that settles as rejected or failed is that outcome, not "not confirmed"', async () => {
        for (const status of ['rejected', 'failed']) {
          vi.mocked(annexControl.request).mockReset();
          vi.mocked(annexControl.request).mockResolvedValueOnce(reply(202, receipt('pending')));
          vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, { ...receipt(status), error: { code: 'x', message: 'x' } }));
          expect(await annexClient.sendChatCommand(fingerprint, command, 'policy-id')).toMatchObject({ status });
          expect(methods()).toEqual(['POST', 'GET']);
        }
      });
      it('a receipt that stays pending stops after a bounded number of GETs and is unconfirmed, with no second POST', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        vi.mocked(annexControl.request).mockReset();
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(202, receipt('pending')));
        vi.mocked(annexControl.request).mockResolvedValue(reply(200, receipt('pending')));
        const outcome = annexClient.sendChatCommand(fingerprint, command, 'policy-id');
        const settled = expect(outcome).rejects.toThrow('not confirmed');
        await vi.advanceTimersByTimeAsync(60_000);
        await settled;
        expect(methods()).toEqual(['POST', 'GET', 'GET', 'GET', 'GET', 'GET']);
      });
      it('a plain 400 invalid_command with no command id is a refusal, with no receipt read and no second POST', async () => {
        vi.mocked(annexControl.request).mockReset();
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(400, { version: 1, epoch: 'other-epoch', status: 'rejected', error: { code: 'invalid_command', message: 'invalid_command' } }));
        expect(await annexClient.sendChatCommand(fingerprint, command, 'policy-id')).toEqual({
          version: 1, epoch: 'reviewed-policy', commandId: 'policy-id', status: 'rejected', error: { code: 'invalid_command', message: 'invalid_command' } });
        expect(methods()).toEqual(['POST']);
      });
      it('a 400 that is not the plain parse refusal still reads the receipt once and is not a refusal', async () => {
        vi.mocked(annexControl.request).mockReset();
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(400, { version: 1, epoch: 'reviewed-policy', status: 'rejected', error: { code: 'something_else', message: 'x' } }));
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(404, {}));
        await expect(annexClient.sendChatCommand(fingerprint, command, 'policy-id')).rejects.toThrow('not confirmed');
        expect(methods()).toEqual(['POST', 'GET']);
      });
    });
    it('PHONE16 epoch mismatch never refreshes capabilities or repeats the write', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 409, headers: {}, body: Buffer.from(JSON.stringify({ version: 1, epoch: 'replacement', commandId: 'policy-id', status: 'rejected', error: { code: 'epoch_mismatch' } })) });
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 404, headers: {}, body: Buffer.from('{}') });
      await expect(annexClient.sendChatCommand(fingerprint, { type: 'agent.update', agentId: 'selected', sandbox: null, epoch: 'reviewed-policy', expectedState: 'a'.repeat(48) }, 'policy-id')).rejects.toThrow('not confirmed');
      expect(vi.mocked(annexControl.request).mock.calls.map(call => call[1].method)).toEqual(['POST', 'GET']);
    });
    it('PHONE16 retires a late reply after original connection renewal without another POST or fresh-authority lookup', async () => {
      vi.mocked(annexControl.request).mockImplementationOnce(async () => { epoch++; return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ version: 1, epoch: 'reviewed-policy', commandId: 'policy-id', status: 'completed' })) }; });
      await expect(annexClient.sendChatCommand(fingerprint, { type: 'agent.update', agentId: 'selected', approvalPolicy: null, epoch: 'reviewed-policy', expectedState: 'a'.repeat(48) }, 'policy-id')).rejects.toThrow('connection changed');
      expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
    });

    it('project catalog uses only the pinned cancellable GET with bounded original caller/epoch query', async () => {
      const reply = { result: { content: [{ type: 'text', text: '{"projects":[]}' }] } };
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(reply)) });
      const signal = new AbortController().signal;
      const result = await annexClient.requestAgentProjectCatalog(fingerprint, { callerId: 'reader /', epoch: { sender: 'original-source', receiver: 'original-recipient' } }, { signal, maxResponseBytes: 1024 * 1024 });
      expect(result).toEqual({ status: 200, body: reply });
      const [host, input, options] = vi.mocked(annexControl.request).mock.calls[0];
      expect(host).toBe(fingerprint); expect(input.method).toBe('GET'); expect(input.body).toBeUndefined();
      expect(new URL(input.path, 'https://fixture').pathname).toBe('/api/v1/network/agent-project-catalog');
      expect(Object.fromEntries(new URL(input.path, 'https://fixture').searchParams)).toEqual({ callerId: 'reader /', sender: 'original-source', receiver: 'original-recipient' });
      expect(options).toMatchObject({ signal: expect.any(AbortSignal), timeoutMs: 10_000, maxResponseBytes: 512 * 1024 });
      expect(https.request).not.toHaveBeenCalled();
    });
    it('project catalog follow-up preserves the original query and adds only the two opaque IDs on GET', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{"result":{"content":[]}}') });
      await annexClient.requestAgentProjectCatalog(fingerprint, { callerId: 'reader', epoch: { sender: 'source', receiver: 'recipient' }, followUp: { operationId: 'original-operation', requestId: 'original-request' } }, { signal: new AbortController().signal, maxResponseBytes: 512 * 1024 });
      const [host, input] = vi.mocked(annexControl.request).mock.calls[0];
      expect(host).toBe(fingerprint); expect(input.method).toBe('GET'); expect(input.body).toBeUndefined();
      expect(Object.fromEntries(new URL(input.path, 'https://fixture').searchParams)).toEqual({ callerId: 'reader', sender: 'source', receiver: 'recipient', operationId: 'original-operation', requestId: 'original-request' });
      expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
    });
    it('project catalog cancellation never falls back to POST, another host or local reads', async () => {
      const controller = new AbortController();
      vi.mocked(annexControl.request).mockImplementationOnce(async (_host, _input, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new annexControl.ControlRequestError('cancelled', false, 'catalog-read')), { once: true });
      }));
      const result = annexClient.requestAgentProjectCatalog(fingerprint, { callerId: 'reader', epoch: { sender: 'original-source', receiver: 'original-recipient' } }, { signal: controller.signal, maxResponseBytes: 512 * 1024 });
      const failed = expect(result).rejects.toMatchObject({ code: 'cancelled', indeterminate: false });
      controller.abort(); await failed;
      expect(annexControl.request).toHaveBeenCalledOnce(); expect(vi.mocked(annexControl.request).mock.calls[0][1].method).toBe('GET');
      expect(https.request).not.toHaveBeenCalled();
    });


    it('reads and changes host availability only on the selected paired transport, without PATCH retry', async () => {
      const view = { version: 1, revision: 'a'.repeat(64), platform: 'linux', keepAwake: { supported: true, requested: false, active: false },
        startAtLogin: { supported: false, openAtLogin: null, effective: null, status: 'unsupported' } };
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(view)) });
      expect(await annexClient.requestHostAvailability(fingerprint)).toEqual(view);
      expect(annexControl.request).toHaveBeenCalledWith(fingerprint, expect.objectContaining({ method: 'GET', path: '/api/v1/app/availability' }), expect.any(Object));
      const error = new annexControl.ControlRequestError('timeout', true, 'availability-write');
      vi.mocked(annexControl.request).mockRejectedValueOnce(error);
      const input = { version: 1 as const, expectedRevision: view.revision, key: 'keepAwake' as const, value: true };
      await expect(annexClient.patchHostAvailability(fingerprint, input)).rejects.toBe(error);
      expect(vi.mocked(annexControl.request).mock.calls.filter(c => c[1].method === 'PATCH')).toHaveLength(1);
      expect(https.request).not.toHaveBeenCalled();
    });

    it('rejects malformed file tree JSON without reporting an empty tree', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('invalid json') });
      await expect(annexClient.requestFileTree(fingerprint, 'p')).rejects.toThrow(SyntaxError);
      expect(annexControl.request).toHaveBeenCalledTimes(1);
    });

    it('#4005 reads app settings only from the selected paired computer', async () => {
      const view = { version: 1, revision: 'a'.repeat(64), richChatContent: { stored: false, effective: false, source: 'saved' }, startup: { safeMode: true } };
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(view)) });
      await expect(annexClient.requestAppSettings(fingerprint)).resolves.toEqual(view);
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
        expect.objectContaining({ method: 'GET', path: '/api/v1/app/settings', maxResponseBytes: 16 * 1024 }), expect.any(Object));
      expect(https.request).not.toHaveBeenCalled();
    });

    it('#4005 preserves an indeterminate settings write without retry or another transport', async () => {
      const failure = new annexControl.ControlRequestError('timeout', true, 'settings-write');
      vi.mocked(annexControl.request).mockRejectedValueOnce(failure);
      const patch = { version: 1 as const, expectedRevision: 'a'.repeat(64), richChatContent: false };
      await expect(annexClient.requestAppSettings(fingerprint, patch)).rejects.toBe(failure);
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
        expect.objectContaining({ method: 'PATCH', path: '/api/v1/app/settings', body: JSON.stringify(patch) }), expect.any(Object));
      expect(https.request).not.toHaveBeenCalled();
    });

    it('#4059 keeps a committed connection change distinct and never retries it', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 409, headers: {}, body: Buffer.from(JSON.stringify({ error: 'settings_committed_connection_changed', committed: true })) });
      const patch = { version: 1 as const, expectedRevision: 'a'.repeat(64), richChatContent: false };
      await expect(annexClient.requestAppSettings(fingerprint, patch)).rejects.toThrow('app_settings_committed_connection_changed');
      expect(annexControl.request).toHaveBeenCalledOnce();
      expect(https.request).not.toHaveBeenCalled();
    });

    it('#4059 reads compatible known controls from a newer host without exposing its unknown controls', async () => {
      const view = { version: 1, revision: 'a'.repeat(64), richChatContent: { stored: false, effective: false, source: 'saved' }, startup: { safeMode: false }, catalog: [{ key: 'newer.control', revision: 'a'.repeat(64) }] };
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(view)) });
      expect(await annexClient.requestAppSettings(fingerprint)).toEqual({ ...view, catalog: [] });
    });

    it('#4005 refuses unsupported or malformed app settings without falling back locally', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 404, headers: {}, body: Buffer.from('{}') });
      await expect(annexClient.requestAppSettings(fingerprint)).rejects.toThrow('app_settings_not_supported');
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{}') });
      await expect(annexClient.requestAppSettings(fingerprint)).rejects.toThrow('app_settings_unconfirmed');
      expect(https.request).not.toHaveBeenCalled();
    });

    it('preserves UTF-8 file bytes and the completed reverse 404 disposition', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from('file é\n') });
      await expect(annexClient.requestFileRead(fingerprint, 'p /', 'f /')).resolves.toBe('file é\n');
      expect(annexControl.request).toHaveBeenLastCalledWith(fingerprint,
        expect.objectContaining({ method: 'GET', path: '/api/v1/projects/p%20%2F/files/read?path=f%20%2F' }),
        expect.objectContaining({ maxResponseBytes: 64 * 1024 * 1024, timeoutMs: 10_000, signal: expect.any(AbortSignal) }));
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 404, headers: {}, body: Buffer.from('{"error":"ENOENT"}') });
      await expect(annexClient.requestFileRead(fingerprint, 'p', 'f')).rejects.toThrow('ENOENT');
      expect(annexControl.request).toHaveBeenCalledTimes(2);
      expect(https.get).not.toHaveBeenCalled();
    });

    it.each([
      [404, '{"error":"file_not_found"}', 'file_not_found'],
      [403, '{"error":"path_traversal"}', 'path_traversal'],
      [500, '{"error":"read_failed"}', 'read_failed'],
      [403, 'legacy non-JSON refusal', 'HTTP 403'],
    ] as const)('rejects legacy file-read %i without falling back to a new operation route', async (status, body, message) => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status, headers: {}, body: Buffer.from(body) });
      await expect(annexClient.requestFileRead(fingerprint, 'p', 'f')).rejects.toThrow(message);
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
        expect.objectContaining({ method: 'GET', path: '/api/v1/projects/p/files/read?path=f' }), expect.any(Object));
      expect(https.request).not.toHaveBeenCalled();
    });

    it('keeps versioned chunk reads on the explicit operation contract', async () => {
      const chunk = { data: Buffer.from('file é\n').toString('base64'), offset: 0, length: 8, total: 8, eof: true, version: 'v1', session: 's1' };
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(chunk)) });
      await expect(annexClient.requestFileOperation(fingerprint, 'p', { op: 'read', path: 'f', offset: 0, root: '/host/worktree', agentId: 'a' })).resolves.toEqual(chunk);
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
        expect.objectContaining({ method: 'POST', path: '/api/v1/projects/p/files/operation',
          body: JSON.stringify({ op: 'read', path: 'f', offset: 0, root: '/host/worktree', agentId: 'a' }) }), expect.any(Object));
    });

    it.each(['pin', 'pending', 'link'] as const)('discards a late legacy file body after %s changes without another route attempt', async (change) => {
      vi.mocked(annexPeers.trustOf).mockImplementation((p) => ({
        fingerprint: p.fingerprint, publicKey: p.publicKey, role: p.role,
        tlsCertificateFingerprint: p.tlsCertificateFingerprint, tlsCertificatePem: p.tlsCertificatePem,
        pairingId: p.pairingId, pairedAt: p.pairedAt, networkPending: p.networkPending,
      }));
      vi.mocked(annexControl.request).mockImplementationOnce(async () => {
        if (change === 'pin') peer.tlsCertificateFingerprint = 'replaced-pin';
        if (change === 'pending') peer.networkPending = true;
        if (change === 'link') epoch++;
        return { status: 200, headers: {}, body: Buffer.from('PRIVATE_LATE_FILE') };
      });
      await expect(annexClient.requestFileRead(fingerprint, 'p', 'f')).rejects.toMatchObject({
        code: change === 'link' ? 'transport_unavailable' : 'authorization_revoked',
      });
      expect(annexControl.request).toHaveBeenCalledOnce();
      expect(https.request).not.toHaveBeenCalled();
      expect(https.get).not.toHaveBeenCalled();
    });

    it('routes a file mutation to the selected host exactly once and preserves old-host refusal', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('null') });
      await expect(annexClient.requestFileOperation(fingerprint, 'p', { op: 'write', path: 'f', content: 'x', agentId: 'a' })).resolves.toBeNull();
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint, expect.objectContaining({ method: 'POST', path: '/api/v1/projects/p/files/operation' }), expect.objectContaining({ maxResponseBytes: 4194304 }));
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 404, headers: {}, body: Buffer.from('{"error":"not_found"}') });
      await expect(annexClient.requestFileOperation(fingerprint, 'p', { op: 'stat', path: 'f' })).rejects.toThrow('not_supported');
    });

    it('sends the reviewed marketplace intent once over the pinned reverse route and queries its status separately', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 202, headers: {}, body: Buffer.from('{"operation":"op","state":"running"}') });
      await expect(annexClient.requestMarketplaceSubmit(fingerprint, { operation: 'op', review: 'host-review' })).resolves.toMatchObject({ operation: 'op', state: 'running' });
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint, expect.objectContaining({ method: 'POST', path: '/api/v1/marketplace/operations', body: '{"operation":"op","review":"host-review"}' }), expect.anything());
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{"operation":"op","state":"installed"}') });
      await expect(annexClient.requestMarketplaceStatus(fingerprint, 'op')).resolves.toMatchObject({ state: 'installed' });
      expect(annexControl.request).toHaveBeenLastCalledWith(fingerprint, expect.objectContaining({ method: 'GET', path: '/api/v1/marketplace/operations/op' }), expect.anything());
      expect(annexControl.request).toHaveBeenCalledTimes(2);
    });

    it('preserves status, headers, UTF-8 bodies and caller receive limits on one POST', async () => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({
        status: 429, headers: { 'retry-after': '3' }, body: Buffer.from('{"error":"rate_limited"}'),
      });
      await expect(annexClient.postToMachine(fingerprint, '/api/v1/network/test', { value: 'é' }, { maxResponseBytes: 128 }))
        .resolves.toEqual({ status: 429, body: { error: 'rate_limited' }, retryAfterMs: 3000 });
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
        expect.objectContaining({ method: 'POST', path: '/api/v1/network/test', body: '{"value":"é"}' }),
        expect.objectContaining({ maxResponseBytes: 128, timeoutMs: 30_000 }));
      expect(https.request).not.toHaveBeenCalled();
    });

    it.each([
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted' }, false],
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted', groupCallVersion: 1 }, true],
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted', groupCallVersion: '1' }, false],
      [null, false],
    ])('negotiates only an explicit pinned group-call capability: %j', async (body, expected) => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) });
      await expect(annexClient.supportsGroupAgentCalls(fingerprint)).resolves.toBe(expected);
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
        expect.objectContaining({ method: 'POST', path: '/api/v1/network/agent-delivery-capabilities', body: '{}' }),
        expect.objectContaining({ maxResponseBytes: 4096 }));
      expect(https.request).not.toHaveBeenCalled();
    });

    it.each([
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted' }, false],
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted', wakeGrantVersion: 1 }, true],
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted', wakeGrantVersion: '1' }, false],
      [null, false],
    ])('negotiates only the explicit recipient wake grant contract: %j', async (body, expected) => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) });
      await expect(annexClient.supportsAgentWakeGrants(fingerprint)).resolves.toBe(expected);
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
        expect.objectContaining({ method: 'POST', path: '/api/v1/network/agent-delivery-capabilities', body: '{}' }), expect.objectContaining({ maxResponseBytes: 4096 }));
      expect(https.request).not.toHaveBeenCalled();
    });

    it.each([
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted', heldMessageVersion: 1 }, true],
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted', heldMessageVersion: '1' }, false],
      [{ deliveryVersion: 1, receiptBoundary: 'runtime-accepted' }, false],
    ])('negotiates the held-message contract without a transport fallback: %j', async (body, expected) => {
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) });
      await expect(annexClient.supportsHeldAgentMessages(fingerprint)).resolves.toBe(expected);
      expect(https.request).not.toHaveBeenCalled();
    });
    describe('one delivery negotiation per connection (#5526)', () => {
      const full = { deliveryVersion: 1, receiptBoundary: 'runtime-accepted', groupCallVersion: 1, wakeGrantVersion: 1, heldMessageVersion: 1 };
      const reply = (status: number, body: unknown = {}) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });
      const all = () => Promise.all([
        annexClient.supportsDurableDelivery(fingerprint), annexClient.supportsGroupAgentCalls(fingerprint),
        annexClient.supportsAgentWakeGrants(fingerprint), annexClient.supportsHeldAgentMessages(fingerprint),
      ]);
      const requests = () => vi.mocked(annexControl.request).mock.calls.length;

      it('shares one request between all four checks, at once and afterwards', async () => {
        let answer!: (response: ReturnType<typeof reply>) => void;
        vi.mocked(annexControl.request).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
        const first = all();
        await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
        answer(reply(200, full));
        await expect(first).resolves.toEqual([true, true, true, true]);
        await expect(all()).resolves.toEqual([true, true, true, true]);
        await expect(annexClient.supportsDurableDelivery(fingerprint.toUpperCase())).resolves.toBe(true);
        expect(requests()).toBe(1);
      });

      it('reads each contract on its own from the shared answer', async () => {
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, { deliveryVersion: 1, receiptBoundary: 'runtime-accepted', wakeGrantVersion: 1 }));
        await expect(all()).resolves.toEqual([true, false, true, false]);
        epoch++;
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, { ...full, receiptBoundary: 'other' }));
        await expect(all()).resolves.toEqual([false, false, false, false]);
        expect(requests()).toBe(2);
      });

      it('keeps an older peer without the route unsupported for that connection', async () => {
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(404));
        await expect(all()).resolves.toEqual([false, false, false, false]);
        await expect(all()).resolves.toEqual([false, false, false, false]);
        expect(requests()).toBe(1);
      });

      it('asks again on a new connection: downgrade, then upgrade', async () => {
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, full));
        await expect(all()).resolves.toEqual([true, true, true, true]);
        epoch++;
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(404));
        await expect(all()).resolves.toEqual([false, false, false, false]);
        epoch++;
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, full));
        await expect(all()).resolves.toEqual([true, true, true, true]);
        expect(requests()).toBe(3);
      });

      it.each([503, 403, 500])('throws a %i to every waiting caller and asks again next time', async (status) => {
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(status, { error: 'delivery_store_unavailable' }));
        const results = await Promise.allSettled([annexClient.supportsDurableDelivery(fingerprint), annexClient.supportsGroupAgentCalls(fingerprint)]);
        expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
        expect(requests()).toBe(1);
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(200, full));
        await expect(annexClient.supportsDurableDelivery(fingerprint)).resolves.toBe(true);
        expect(requests()).toBe(2);
      });

      it('does not keep a failed request, or an answer that arrives after its connection ended', async () => {
        vi.mocked(annexControl.request).mockRejectedValueOnce(new annexControl.ControlRequestError('timeout', true, 'probe'));
        await expect(annexClient.supportsDurableDelivery(fingerprint)).rejects.toMatchObject({ code: 'timeout' });
        vi.mocked(annexControl.request).mockImplementationOnce(async () => { epoch++; return reply(200, full); });
        await expect(annexClient.supportsDurableDelivery(fingerprint)).rejects.toMatchObject({ code: 'transport_unavailable' });
        vi.mocked(annexControl.request).mockResolvedValueOnce(reply(404));
        await expect(annexClient.supportsDurableDelivery(fingerprint)).resolves.toBe(false);
        expect(requests()).toBe(3);
      });
    });
    it('rechecks a held admission with a bounded pinned GET and no mutation replay', async () => {
      const query = { callId: 'held-call', callerId: 'source', targetId: 'recipient', epoch: { sender: 's', receiver: 'r' }, payloadHash: 'a'.repeat(64) };
      vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ version: 1, allowed: true })) });
      await expect(annexClient.requestHeldMessageCheck(fingerprint, query)).resolves.toEqual({ status: 200, body: { version: 1, allowed: true } });
      expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint, expect.objectContaining({ method: 'GET', path: expect.stringContaining('/api/v1/network/held-message-check?') }), expect.objectContaining({ maxResponseBytes: 4096 }));
      expect(https.request).not.toHaveBeenCalled();
    });

    it('retains the original indeterminate write failure without a route fallback', async () => {
      const error = new annexControl.ControlRequestError('timeout', true, 'original-write');
      vi.mocked(annexControl.request).mockRejectedValueOnce(error);
      await expect(annexClient.postToMachine(fingerprint, '/api/v1/network/test', {})).rejects.toBe(error);
      expect(annexControl.request).toHaveBeenCalledOnce();
      expect(https.request).not.toHaveBeenCalled();
    });

    it('does not send an already aborted request', async () => {
      const abort = new AbortController();
      abort.abort();
      await expect(annexClient.postToMachine(fingerprint, '/api/v1/network/test', {}, { signal: abort.signal })).rejects.toThrow('aborted');
      expect(annexControl.request).not.toHaveBeenCalled();
    });

    it.each(['aborted', 'no-route'] as const)('#4111 %s is typed definite non-dispatch with unchanged text and a diagnostic ID', async reason => {
      const abort = new AbortController(); if (reason === 'aborted') abort.abort();
      const attempt = () => annexClient.postToMachine(reason === 'aborted' ? fingerprint : 'missing', '/api/v1/network/group-projects/write', {}, { signal: abort.signal }).catch((error: unknown) => error);
      const error = await attempt(), again = await attempt();
      expect(error).toBeInstanceOf(annexControl.ControlRequestError);
      expect(error).toMatchObject({ code: reason === 'aborted' ? 'cancelled' : 'transport_unavailable', indeterminate: false,
        message: reason === 'aborted' ? 'Annex request aborted.' : 'Satellite not connected', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      expect((again as annexControl.ControlRequestError).requestId).not.toBe((error as annexControl.ControlRequestError).requestId);
      expect(annexControl.request).not.toHaveBeenCalled(); expect(https.request).not.toHaveBeenCalled(); expect(https.get).not.toHaveBeenCalled();
    });

    it('refuses a completed response from a replaced accepted link without sending again', async () => {
      let complete!: (result: annexControl.ControlResult) => void;
      vi.mocked(annexControl.request).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
      const pending = annexClient.postToMachine(fingerprint, '/api/v1/network/test', {});
      const observed = pending.catch((error: unknown) => error);
      expect(annexControl.request).toHaveBeenCalledOnce();
      epoch++;
      devicesChanged();
      complete({ status: 200, headers: {}, body: Buffer.from('{}') });
      expect(await observed).toBeInstanceOf(annexControl.ControlRequestError);
      expect(annexControl.request).toHaveBeenCalledOnce();
    });

    describe('why a retired request failed (#3613)', () => {
      // Like annexControl.request: an aborted signal fails the request as cancelled, indeterminate for a write.
      const pendingUntilAborted = () => vi.mocked(annexControl.request).mockImplementationOnce((_key, input, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new annexControl.ControlRequestError('cancelled', input.method !== 'GET', options.requestId ?? 'id')), { once: true });
      }));

      it('reports a replaced link mid-write as transport_unavailable, still indeterminate, sent once', async () => {
        pendingUntilAborted();
        const observed = annexClient.postToMachine(fingerprint, '/api/v1/network/test', {}).catch((error: unknown) => error);
        epoch++;
        devicesChanged();
        expect(await observed).toMatchObject({ code: 'transport_unavailable', indeterminate: true });
        expect(annexControl.request).toHaveBeenCalledOnce();
      });

      it('reports a dropped accepted link mid-read as transport_unavailable', async () => {
        pendingUntilAborted();
        const observed = annexClient.requestFileTree(fingerprint, 'p').catch((error: unknown) => error);
        accepted = false;
        devicesChanged();
        await observed;
        expect(annexControl.request).toHaveBeenCalledOnce();
      });

      it('reports a changed peer trust mid-write as authorization_revoked', async () => {
        pendingUntilAborted();
        const observed = annexClient.postToMachine(fingerprint, '/api/v1/network/test', {}).catch((error: unknown) => error);
        peer = { ...peer, tlsCertificateFingerprint: 'replaced-pin' };
        devicesChanged();
        expect(await observed).toMatchObject({ code: 'authorization_revoked', indeterminate: true });
        expect(annexControl.request).toHaveBeenCalledOnce();
      });

      it('keeps a caller\'s own abort as cancelled', async () => {
        pendingUntilAborted();
        const abort = new AbortController();
        const observed = annexClient.postToMachine(fingerprint, '/api/v1/network/test', {}, { signal: abort.signal }).catch((error: unknown) => error);
        abort.abort();
        expect(await observed).toMatchObject({ code: 'cancelled', indeterminate: true });
      });

      it('reports a completed response after a peer trust change as authorization_revoked', async () => {
        let complete!: (result: annexControl.ControlResult) => void;
        vi.mocked(annexControl.request).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
        const observed = annexClient.postToMachine(fingerprint, '/api/v1/network/test', {}).catch((error: unknown) => error);
        peer = { ...peer, pairingId: 'repaired' };
        complete({ status: 200, headers: {}, body: Buffer.from('{}') });
        expect(await observed).toMatchObject({ code: 'authorization_revoked', indeterminate: true });
        expect(annexControl.request).toHaveBeenCalledOnce();
      });

      it('reports a completed response from a replaced link as transport_unavailable, not revoked', async () => {
        let complete!: (result: annexControl.ControlResult) => void;
        vi.mocked(annexControl.request).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
        const observed = annexClient.postToMachine(fingerprint, '/api/v1/network/test', {}).catch((error: unknown) => error);
        epoch++;
        devicesChanged();
        complete({ status: 200, headers: {}, body: Buffer.from('{}') });
        expect(await observed).toMatchObject({ code: 'transport_unavailable', indeterminate: true });
      });
    });

    it('does not mint a snapshot or live publication from request capability', async () => {
      expect(annexControl.subscribe).not.toHaveBeenCalled();
      expect(annexClient.getSatellite(fingerprint)?.snapshot).toBeFalsy();
      expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
      expect(annexClient.isMachineConnected(fingerprint)).toBe(false);
    });

    it('reports an accepted reverse link as reachable without calling it a direct connection (#3613)', () => {
      expect(annexClient.canReachMachine(fingerprint)).toBe(true);
      expect(annexClient.canReachMachine(fingerprint.toUpperCase())).toBe(true);
      expect(annexClient.isMachineConnected(fingerprint)).toBe(false);
      accepted = false;
      devicesChanged();
      expect(annexClient.canReachMachine(fingerprint)).toBe(false);
    });

    it('tells reachability listeners once per transition to reachable (#3613)', () => {
      const heard: string[] = [];
      const off = annexClient.onMachineReachable((machine) => heard.push(machine));
      try {
        devicesChanged();
        expect(heard).toEqual([]);
        accepted = false;
        devicesChanged();
        accepted = true;
        devicesChanged();
        devicesChanged();
        expect(heard).toEqual([fingerprint]);
      } finally { off(); }
    });

    it('re-drives listeners when a route that dropped while the machine stayed reachable opens again (#3613)', () => {
      // Already reachable over the reverse link since startClient.
      expect(annexClient.canReachMachine(fingerprint)).toBe(true);
      const heard: string[] = [];
      const off = annexClient.onMachineReachable((machine) => heard.push(machine));
      try {
        // The direct route's first opening in this reachable period tells no one again.
        annexClient._addConnectedSatelliteForTesting(fingerprint);
        devicesChanged();
        expect(heard).toEqual([]);
        // The direct socket drops mid-send; the reverse link keeps the machine reachable, and nothing opened.
        annexClient._receiveSatelliteDisconnectForTesting(fingerprint);
        expect(annexClient.canReachMachine(fingerprint)).toBe(true);
        expect(heard).toEqual([]);
        // The direct connection comes back: consumers hear it, as onSatelliteConnected told them.
        annexClient._addConnectedSatelliteForTesting(fingerprint);
        devicesChanged();
        expect(heard).toEqual([fingerprint]);
        devicesChanged();
        expect(heard).toHaveLength(1);
        // A replaced accepted link with no drop tells no one.
        epoch++;
        devicesChanged();
        expect(heard).toHaveLength(1);
        // The reverse link drops and returns while direct holds: heard once more.
        accepted = false;
        devicesChanged();
        expect(heard).toHaveLength(1);
        accepted = true;
        devicesChanged();
        expect(heard).toHaveLength(2);
      } finally { off(); }
    });

    it.each([
      ['a phone', { kind: 'phone' as const }],
      ['a pending member', { networkPending: true }],
      ['a one-to-one controller', { role: 'controller' as const }],
    ])('never reports %s as reachable over a reverse link (#3613)', (_name, change) => {
      peer = { ...peer, ...change };
      devicesChanged();
      expect(annexClient.canReachMachine(fingerprint)).toBe(false);
    });

    describe('reverse Details admission', () => {
      describe('pinned delete-patch original lifetime', () => {
        const capability = { epoch: 'patch-epoch', controlAvailable: true, commands: ['agent.deleteWithPatch'],
          deleteSavePatch: { version: 1, feature: 'delete-save-patch', reviewPath: '/api/v1/delete-with-patch/reviews', outcomePath: '/api/v1/delete-with-patch/operations', submitPath: '/api/v1/delete-with-patch/commands?receiptVersion=1', command: 'agent.deleteWithPatch' } };
        it('allows bounded encoded artifact GETs while ordinary JSON retains its 512 KiB cap', async () => {
          const raw = Buffer.alloc(4 * 1024 * 1024, 37);
          const reference = { id: '22222222-2222-4222-8222-222222222222', bytes: raw.length, sha256: 'a'.repeat(64), expiresAt: Date.now() + 60000 };
          vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ version: 1, state: 'available', artifact: reference, data: raw.toString('base64'), offset: 0, eof: true })) });
          const original = annexClient.captureDeletePatchControllerClient(fingerprint, () => {});
          expect((await original.client.readArtifact(reference, 0, raw.length)).data).toBe(raw.toString('base64'));
          expect(annexControl.request).toHaveBeenLastCalledWith(fingerprint, expect.objectContaining({ method: 'GET', path: `/api/v1/delete-patch-artifacts/${reference.id}?offset=0&length=${raw.length}` }), expect.objectContaining({ maxResponseBytes: 4 * Math.ceil(raw.length / 3) + 4096 }));
          vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(capability)) });
          await original.client.support();
          expect(annexControl.request).toHaveBeenLastCalledWith(fingerprint, expect.anything(), expect.objectContaining({ maxResponseBytes: 512 * 1024 }));
        });
        it('uses only the selected pinned direct endpoint and withholds late output after the original human retires', async () => {
          annexClient._addConnectedSatelliteForTesting(fingerprint); let humanLive = true;
          const original = annexClient.captureDeletePatchControllerClient(fingerprint, () => { if (!humanLive) throw new Error('retired'); });
          const requests: Array<{ url: string; options: https.RequestOptions }> = [];
          vi.mocked(https.request).mockImplementation(((url: string, options: https.RequestOptions, callback: (res: unknown) => void) => {
            requests.push({ url, options }); return Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn(),
              end: () => { const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} }); callback(response); response.emit('data', Buffer.from(JSON.stringify(capability))); response.emit('end'); } });
          }) as never);
          expect(await original.client.support()).toEqual({ epoch: 'patch-epoch' }); expect(requests).toHaveLength(1); expect(requests[0]).toMatchObject({ options: { pinned: true, method: 'GET' } });
          expect(requests[0].url).toContain('/api/v1/mobile/capabilities'); humanLive = false;
          await expect(original.client.support()).rejects.toThrow('original_host_retired'); expect(requests).toHaveLength(1); expect(annexControl.request).not.toHaveBeenCalled();
        });
        it.each(['saved-repair', 'session-replacement', 'link-epoch'] as const)('rejects late reverse bytes after %s and admits no automatic retry', async kind => {
          if (kind === 'saved-repair') peer = freshSavedPairing(peer);
          const original = annexClient.captureDeletePatchControllerClient(fingerprint, () => {});
          vi.mocked(annexControl.request).mockImplementationOnce(async () => {
            if (kind === 'link-epoch') epoch++; else peer = kind === 'saved-repair' ? freshSavedPairing(peer) : { ...peer };
            return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(capability)) };
          });
          await expect(original.client.support()).rejects.toThrow(); await expect(original.client.support()).rejects.toThrow();
          expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
        });
        it('keeps cosmetic saved copies current but never resurrects an old capture after equal-scalar re-PIN', async () => {
          peer = freshSavedPairing(peer); const original = annexClient.captureDeletePatchControllerClient(fingerprint, () => {});
          peer = copySavedPairing(peer, { ...peer, alias: 'Cosmetic', lastSeen: 'later' }); original.client.assertCurrent();
          const first = original.pairing; peer = freshSavedPairing(peer); expect(original.client.assertCurrent.bind(original.client)).toThrow('retired');
          const replacement = annexClient.captureDeletePatchControllerClient(fingerprint, () => {}); expect(replacement.pairing).not.toBe(first); replacement.client.assertCurrent();
          expect(annexControl.request).not.toHaveBeenCalled(); expect(https.request).not.toHaveBeenCalled();
        });
      });
      describe('pinned human artifact transport', () => {
        const offers = '/api/v1/network/handoffs/artifacts/offers', transfer = '/api/v1/network/handoffs/artifacts/transfer';
        it('posts only to the two exact selected pinned direct endpoints', async () => {
          annexClient._addConnectedSatelliteForTesting(fingerprint);
          const calls: Array<{ url: string; options: https.RequestOptions; body: string }> = [];
          vi.mocked(https.request).mockImplementation(((url: string, options: https.RequestOptions, callback: (res: unknown) => void) => {
            const call = { url, options, body: '' }; calls.push(call);
            return Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn(), write: (bytes: string) => { call.body += bytes; },
              end: () => { const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} }); callback(response); response.emit('data', Buffer.from('{"ok":true}')); response.emit('end'); } });
          }) as never);
          const original = annexClient.captureHandoffArtifactTransport(fingerprint, () => {});
          expect(await original.post(offers, { op: 'offer' })).toEqual({ status: 200, body: { ok: true } });
          expect(await original.post(transfer, { op: 'manifest', id: 'original' })).toEqual({ status: 200, body: { ok: true } });
          expect(calls.map(call => new URL(call.url).pathname)).toEqual([offers, transfer]);
          expect(calls.every(call => call.options.method === 'POST' && 'pinned' in call.options && call.options.pinned === true)).toBe(true);
          expect(calls.map(call => JSON.parse(call.body))).toEqual([{ op: 'offer' }, { op: 'manifest', id: 'original' }]);
          expect(annexControl.request).not.toHaveBeenCalled();
        });
        it.each([offers + '/', offers + '?retry=1', '/api/v1/network/handoffs/transfer', '/api/v1/mobile/commands'])(
          'refuses unallocated route %s without a request', async route => {
            const original = annexClient.captureHandoffArtifactTransport(fingerprint, () => {});
            await expect(original.post(route, {})).rejects.toMatchObject({ code: 'invalid' }); expect(annexControl.request).not.toHaveBeenCalled(); expect(https.request).not.toHaveBeenCalled();
          },
        );
        it('uses the original accepted reverse link with a bounded envelope and no private witness in its body', async () => {
          peer = freshSavedPairing(peer);
          vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{"ok":true}') });
          const original = annexClient.captureHandoffArtifactTransport(fingerprint, () => {});
          await original.post(offers, { op: 'offer', id: 'original-intent' });
          expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint, expect.objectContaining({ method: 'POST', path: offers,
            body: '{"op":"offer","id":"original-intent"}', maxResponseBytes: 3 * 1024 ** 2, timeoutMs: 120_000 }), expect.any(Object));
          expect(JSON.stringify(vi.mocked(annexControl.request).mock.calls)).not.toContain(savedPairingIncarnation(peer));
          expect(https.request).not.toHaveBeenCalled();
        });
        it.each(['human', 'saved-repair', 'session-replacement', 'link-epoch'] as const)('withholds late reverse bytes after original %s retirement without re-POST', async kind => {
          if (kind === 'saved-repair') peer = freshSavedPairing(peer); let live = true;
          const original = annexClient.captureHandoffArtifactTransport(fingerprint, () => { if (!live) throw new Error('retired'); });
          vi.mocked(annexControl.request).mockImplementationOnce(async () => {
            if (kind === 'human') live = false;
            else if (kind === 'link-epoch') epoch++;
            else peer = kind === 'saved-repair' ? freshSavedPairing(peer) : { ...peer };
            return { status: 200, headers: {}, body: Buffer.from('{"data":"PRIVATE_ARTIFACT_REPLY"}') };
          });
          await expect(original.post(transfer, { op: 'read', offset: 0 })).rejects.toThrow();
          await expect(original.post(transfer, { op: 'read', offset: 0 })).rejects.toThrow();
          expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
        });
        it('withholds a direct reply after equal-scalar re-PIN and never falls back to reverse', async () => {
          peer = freshSavedPairing(peer); annexClient._addConnectedSatelliteForTesting(fingerprint);
          const original = annexClient.captureHandoffArtifactTransport(fingerprint, () => {});
          vi.mocked(https.request).mockImplementation(((_url: string, _options: https.RequestOptions, callback: (res: unknown) => void) => Object.assign(new EventEmitter(), {
            setTimeout: vi.fn(), destroy: vi.fn(), write() {}, end() {
              peer = freshSavedPairing(peer); const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} }); callback(response);
              response.emit('data', Buffer.from('{"data":"PRIVATE_ARTIFACT_REPLY"}')); response.emit('end');
            },
          })) as never);
          await expect(original.post(transfer, { op: 'manifest' })).rejects.toMatchObject({ code: 'transport_retired' });
          expect(https.request).toHaveBeenCalledOnce(); expect(annexControl.request).not.toHaveBeenCalled();
        });
        it('does not resubmit an offer after an indeterminate timeout', async () => {
          const original = annexClient.captureHandoffArtifactTransport(fingerprint, () => {}), failure = new annexControl.ControlRequestError('timeout', true, 'original-offer');
          vi.mocked(annexControl.request).mockRejectedValueOnce(failure);
          await expect(original.post(offers, { op: 'offer' })).rejects.toMatchObject({ code: 'interrupted', indeterminate: true });
          expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
        });
        it('cancels one pipeline read without retiring the captured human transport', async () => {
          const human = new AbortController(), read = new AbortController();
          const original = annexClient.captureHandoffArtifactTransport(fingerprint, () => {}, human.signal);
          read.abort();
          await expect(original.post(transfer, { op: 'read', offset: 0 }, read.signal)).rejects.toMatchObject({ code: 'interrupted' });
          expect(annexControl.request).not.toHaveBeenCalled(); expect(human.signal.aborted).toBe(false);
          vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{"ok":true}') });
          expect(await original.post(transfer, { op: 'manifest' })).toEqual({ status: 200, body: { ok: true } });
        });
        it('refuses a cancelled or oversized offer before dispatch', async () => {
          const controller = new AbortController(), original = annexClient.captureHandoffArtifactTransport(fingerprint, () => {}, controller.signal);
          await expect(original.post(offers, { data: 'x'.repeat(3 * 1024 ** 2) })).rejects.toMatchObject({ code: 'bounds_exceeded' });
          controller.abort(); await expect(original.post(offers, {})).rejects.toMatchObject({ code: 'cancelled' });
          expect(annexControl.request).not.toHaveBeenCalled(); expect(https.request).not.toHaveBeenCalled();
        });
      });
      describe('pinned handoff policy controller transport', () => {
        const intent = { epoch: '00000000-0000-4000-8000-000000000001', id: '00000000-0000-4000-8000-000000000002' };
        const view = { feature: 'project-handoff-policy', projectId: 'host-project', projectName: 'Host', intent,
          bounds: { totalBytes: 1024, perFileBytes: 512, maxFiles: 1 }, notSecretPaths: [], historyActionIds: [] };
        const change = { kind: 'not-secret' as const, paths: ['fixture.txt'] };
        it('uses selected pinned direct HTTPS and only one original-intent POST', async () => {
          annexClient._addConnectedSatelliteForTesting(fingerprint);
          const calls: Array<{ url: string; options: https.RequestOptions; body: string }> = [];
          vi.mocked(https.request).mockImplementation(((url: string, options: https.RequestOptions, callback: (res: unknown) => void) => {
            const call = { url, options, body: '' }; calls.push(call);
            return Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn(), write: (bytes: string) => { call.body += bytes; },
              end: () => {
                const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} }); callback(response);
                response.emit('data', Buffer.from(JSON.stringify(options.method === 'POST' ? { state: 'completed' } : view))); response.emit('end');
              } });
          }) as never);
          expect(await annexClient.requestHandoffPolicy(fingerprint, 'host-project', () => {})).toEqual(view);
          expect(await annexClient.submitHandoffPolicy(fingerprint, intent, change, () => {})).toEqual({ state: 'completed' });
          expect(calls.map(call => call.options.method)).toEqual(['GET', 'POST']);
          expect(calls[0].url).toContain('/api/v1/projects/host-project/handoff-policy');
          expect(calls[1].body).toBe(JSON.stringify({ intent, change }));
          expect(calls[1].options).toMatchObject({ pinned: true });
          expect(annexControl.request).not.toHaveBeenCalled();
        });
        it('keeps a lost accepted reverse submission status-only with no direct or legacy replay', async () => {
          vi.mocked(annexControl.request)
            .mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(view)) })
            .mockRejectedValueOnce(new Error('offline_after_post'))
            .mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{"state":"unknown"}') });
          expect(await annexClient.requestHandoffPolicy(fingerprint, 'host-project', () => {})).toEqual(view);
          await expect(annexClient.submitHandoffPolicy(fingerprint, intent, change, () => {})).rejects.toThrow('offline_after_post');
          expect(await annexClient.requestHandoffPolicyOutcome(fingerprint, intent, () => {})).toEqual({ state: 'unknown' });
          expect(vi.mocked(annexControl.request).mock.calls.map(([, request]) => request.method)).toEqual(['GET', 'POST', 'GET']);
          expect(vi.mocked(annexControl.request).mock.calls[1][1]).toMatchObject({ path: '/api/v1/project-handoff-policy/operations', body: JSON.stringify({ intent, change }) });
          expect(https.request).not.toHaveBeenCalled();
        });
        it('withholds a late old-epoch reverse read before a save is possible', async () => {
          vi.mocked(annexControl.request).mockImplementationOnce(async () => {
            epoch++; devicesChanged(); return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(view)) };
          });
          await expect(annexClient.requestHandoffPolicy(fingerprint, 'host-project', () => {})).rejects.toThrow();
          expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
        });
      });
      describe('pinned relationship controller transport', () => {
        const admission = { version: 1 as const, epoch: 'relationship-epoch', id: 'intent', expiresAt: 1000, token: 'original-ticket' };
        const capability = { version: 1, feature: 'relationship-controls', epoch: admission.epoch };
        it('uses the selected pinned direct endpoint for capability and the single reviewed POST', async () => {
          annexClient._addConnectedSatelliteForTesting(fingerprint);
          const calls: Array<{ url: string; options: https.RequestOptions; body: string }> = [];
          vi.mocked(https.request).mockImplementation(((url: string, options: https.RequestOptions, callback: (res: unknown) => void) => {
            const call = { url, options, body: '' }; calls.push(call);
            const request = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn(), write: (bytes: string) => { call.body += bytes; },
              end: () => {
                const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
                callback(response);
                response.emit('data', Buffer.from(JSON.stringify(options.method === 'POST' ? { state: 'completed', changed: true } : capability)));
                response.emit('end');
              } });
            return request;
          }) as never);
          expect(await annexClient.requestRelationshipSubmit(fingerprint, admission)).toEqual({ state: 'completed', changed: true });
          expect(calls.map(call => call.options.method)).toEqual(['GET', 'POST']);
          expect(calls[0].url).toContain('/api/v1/relationships/capabilities');
          expect(calls[1].body).toBe(JSON.stringify({ admission }));
          expect(calls[1].options).toMatchObject({ pinned: true });
          expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { fingerprint: 'remaining-pin', certPem: 'remaining-certificate' });
          expect(annexControl.request).not.toHaveBeenCalled();
        });
        it('submits once on the selected accepted reverse link and queries the original receipt with GET only', async () => {
          vi.mocked(annexControl.request)
            .mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(capability)) })
            .mockResolvedValueOnce({ status: 202, headers: {}, body: Buffer.from('{"state":"pending"}') })
            .mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('{"state":"unknown"}') });
          expect(await annexClient.requestRelationshipSubmit(fingerprint, admission)).toEqual({ state: 'pending' });
          expect(await annexClient.requestRelationshipStatus(fingerprint, admission)).toEqual({ state: 'unknown' });
          expect(annexControl.request).toHaveBeenCalledTimes(3);
          expect(annexControl.request).toHaveBeenNthCalledWith(2, fingerprint,
            expect.objectContaining({ method: 'POST', path: '/api/v1/relationships/operations', body: JSON.stringify({ admission }) }),
            expect.objectContaining({ maxResponseBytes: 2 * 1024 * 1024, timeoutMs: 10_000, signal: expect.any(AbortSignal) }));
          expect(vi.mocked(annexControl.request).mock.calls[2][1]).toMatchObject({ method: 'GET', path: expect.stringContaining('/operations/intent?') });
          expect(https.request).not.toHaveBeenCalled(); expect(https.get).not.toHaveBeenCalled();
        });
        it('retires the original reverse epoch during capability I/O without a mutation', async () => {
          vi.mocked(annexControl.request).mockImplementationOnce(async () => {
            epoch++; devicesChanged();
            return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(capability)) };
          });
          await expect(annexClient.requestRelationshipSubmit(fingerprint, admission)).rejects.toThrow();
          expect(annexControl.request).toHaveBeenCalledOnce(); expect(https.request).not.toHaveBeenCalled();
        });
        it('does not retry a lost reverse submission or send a legacy operation', async () => {
          vi.mocked(annexControl.request)
            .mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(capability)) })
            .mockRejectedValueOnce(new Error('connection_lost_after_submission'));
          await expect(annexClient.requestRelationshipSubmit(fingerprint, admission)).rejects.toThrow();
          expect(annexControl.request).toHaveBeenCalledTimes(2);
          expect(vi.mocked(annexControl.request).mock.calls.filter(([, request]) => request.method === 'POST')).toHaveLength(1);
          expect(https.request).not.toHaveBeenCalled();
        });
      });
      const agentId = 'details /agent';
      const details = (): RemoteAgentDetails => ({
        version: 1, agentId, readOnly: true, readAt: 1, providerId: 'test', running: false,
        status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({
          id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1,
        })),
      });
      const settings = (): RemoteAgentSettings => ({
        version: 1, agentId, readOnly: true, provider: 'test', model: 'test', runtime: 'chat',
        access: 'paired', executionPolicy: 'read-only', autoSleep: null, context: null,
        setup: { state: 'ok', managed: false, template: null, instructions: '', skills: null, mcps: null },
      });
      const changes = (): RemoteAgentChanges => ({
        version: 1, agentId, readOnly: true, observedAt: 1, scope: 'branch', state: 'ok',
        branch: 'main', base: null, sessionId: null, turnId: null, live: true, shared: false,
        files: [], totalFiles: 0, offset: 0, nextOffset: null, uncompared: 0,
        skippedLarge: [], skippedRepos: [], skippedOmitted: 0,
      });
      const readers = [
        { name: 'settings', read: () => annexClient.requestAgentSettings(fingerprint, agentId), value: settings,
          path: '/api/v1/agents/details%20%2Fagent/settings-details', maxBytes: REMOTE_SETTINGS_MAX_BYTES },
        { name: 'role', read: () => annexClient.requestDispatcherDetails(fingerprint),
          value: (): SelectedDispatcherDetails => ({ version: 1, role: 'dispatcher', agentId, details: details() }),
          path: '/api/v1/dispatcher/details', maxBytes: REMOTE_DETAILS_MAX_BYTES },
        { name: 'details', read: () => annexClient.requestAgentDetails(fingerprint, agentId), value: details,
          path: '/api/v1/agents/details%20%2Fagent/details', maxBytes: REMOTE_DETAILS_MAX_BYTES },
        { name: 'changes', read: () => annexClient.requestAgentChanges(fingerprint, agentId, { scope: 'branch' }), value: changes,
          path: '/api/v1/agents/details%20%2Fagent/changes?scope=branch', maxBytes: REMOTE_CHANGES_MAX_BYTES },
      ] as const;

      it.each(readers)('routes request-only $name once without minting snapshot authority', async ({ read, value, path, maxBytes }) => {
        const body = value();
        vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) });
        const result = await read();
        expect(https.get).not.toHaveBeenCalled();
        expect(https.request).not.toHaveBeenCalled();
        expect(annexClient.getSatellite(fingerprint)?.snapshot).toBeFalsy();
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        expect(result).toEqual({ status: 'ok', value: body });
        expect(annexControl.request).toHaveBeenCalledExactlyOnceWith(fingerprint,
          expect.objectContaining({ method: 'GET', path }),
          expect.objectContaining({ maxResponseBytes: maxBytes, timeoutMs: 30_000, signal: expect.any(AbortSignal) }));
      });

      it.each(readers)('preserves old-host $name unavailability without fallback or admission', async ({ read }) => {
        vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 404, headers: {}, body: Buffer.from('{}') });
        const result = await read();
        expect(https.request).not.toHaveBeenCalled();
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        expect(result).toEqual({ status: 'unavailable' });
        expect(annexControl.request).toHaveBeenCalledOnce();
      });

      it('mints and exports a local receipt only from the accepted current reverse snapshot', () => {
        subscriptionCapable = true;
        devicesChanged();
        expect(subscriptions).toHaveLength(1);
        subscriptions[0].handlers.onFrame({ type: 'snapshot', payload: {
          protocolVersion: 2, lastSeq: 1, projects: [], agents: {}, quickAgents: {}, snapshotReceipt: 'HOST_FORGED',
        } });
        const current = annexClient.getSatellite(fingerprint);
        expect(current?.state).toBe('connected');
        expect(current?.snapshot?.lastSeq).toBe(1);
        expect(current?.snapshotReceipt).toEqual(expect.any(String));
        expect(current?.snapshotReceipt).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(current?.snapshotReceipt).not.toBe('HOST_FORGED');
        expect(annexClient.getSatellites().find((sat) => sat.fingerprint === fingerprint)?.snapshotReceipt).toBe(current?.snapshotReceipt);
      });

      function hold() {
        let finish!: (result: annexControl.ControlResult) => void;
        let signal: AbortSignal | undefined;
        vi.mocked(annexControl.request).mockImplementation((_key, _request, options) => new Promise((resolve) => {
          finish = resolve;
          signal = options?.signal;
        }));
        return {
          signal: () => signal,
          finish: (status: number, body: object) => finish({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) }),
        };
      }
      const snapshot = (lastSeq: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
        type: 'snapshot', payload: { protocolVersion: 2, lastSeq, projects: [], agents: {}, quickAgents: {}, ...extra },
      });
      function ownSnapshot(lastSeq = 1) {
        subscriptionCapable = true;
        devicesChanged();
        expect(subscriptions).toHaveLength(1);
        subscriptions[0].handlers.onFrame(snapshot(lastSeq));
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toEqual(expect.any(String));
        return annexClient.getSatellite(fingerprint)!.snapshotReceipt!;
      }

      describe.each(readers)('captured $name Details transport', ({ read, value }) => {
        it('never adopts a replacement satellite while the original reverse signal stays live', async () => {
          const held = hold(), pending = read();
          expect(held.signal()?.aborted).toBe(false);
          annexClient._addConnectedSatelliteForTesting(fingerprint);
          annexClient._receiveSatelliteDisconnectForTesting(fingerprint);
          devicesChanged();
          expect(held.signal()?.aborted).toBe(false);
          held.finish(200, value());
          expect(await pending).toEqual({ status: 'offline' });
          expect(annexControl.request).toHaveBeenCalledOnce();
          expect(https.request).not.toHaveBeenCalled();
        });

        it('does not adopt a newly owned stream after capturing stream absence on the same link and generation', async () => {
          const generation = annexClient.getSatellite(fingerprint)?.connectionGeneration;
          const held = hold(), pending = read();
          subscriptionCapable = true;
          devicesChanged();
          expect(subscriptions).toHaveLength(1);
          expect(annexClient.getSatellite(fingerprint)?.connectionGeneration).toBe(generation);
          expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
          expect(held.signal()?.aborted).toBe(false);
          held.finish(200, value());
          expect(await pending).toEqual({ status: 'offline' });
          expect(annexControl.request).toHaveBeenCalledOnce();
        });

        it('rejects owned stream retirement and its generation withdrawal even when the request link remains live', async () => {
          subscriptionCapable = true;
          devicesChanged();
          const generation = annexClient.getSatellite(fingerprint)!.connectionGeneration!;
          const held = hold(), pending = read();
          subscriptions[0].handlers.onEnd('not_supported');
          expect(annexClient.getSatellite(fingerprint)!.connectionGeneration!).toBeGreaterThan(generation);
          expect(annexControl.getAcceptedLinkEpoch(fingerprint)).toBe(1);
          expect(held.signal()?.aborted).toBe(false);
          held.finish(200, value());
          expect(await pending).toEqual({ status: 'offline' });
          expect(annexControl.request).toHaveBeenCalledOnce();
        });
      });

      it.each(['phone', 'pending', 'unpaired', 'opposite', 'off', 'paused'] as const)(
        'never sends Details on ineligible %s request-only authority', async (reason) => {
          if (reason === 'phone') peer.kind = 'phone';
          if (reason === 'pending') peer.networkPending = true;
          if (reason === 'unpaired') vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(true);
          if (reason === 'opposite') accepted = false;
          if (reason === 'off') vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), enableClient: false });
          if (reason === 'paused') annexClient.disconnect(fingerprint);
          expect(await annexClient.requestAgentSettings(fingerprint, agentId)).toEqual({ status: 'offline' });
          expect(annexControl.request).not.toHaveBeenCalled();
          expect(https.request).not.toHaveBeenCalled();
        },
      );

      it.each(['stop', 'disconnect', 'forget', 'pin', 'trust', 'role', 'kind', 'pending', 'link', 'pairing', 'off', 'network-off'] as const)(
        'cancels a held Details read on %s and discards its valid late body without fallback', async (reason) => {
          if (reason === 'trust') vi.mocked(annexPeers.trustOf).mockImplementation((row) => ({
            fingerprint: row.fingerprint, publicKey: row.publicKey, role: row.role,
            tlsCertificateFingerprint: row.tlsCertificateFingerprint, tlsCertificatePem: row.tlsCertificatePem,
            pairingId: row.pairingId, pairedAt: row.pairedAt, networkPending: row.networkPending,
          }));
          const held = hold(), pending = annexClient.requestAgentDetails(fingerprint, agentId);
          expect(held.signal()?.aborted).toBe(false);
          if (reason === 'stop') annexClient.stopClient();
          if (reason === 'disconnect') annexClient.disconnect(fingerprint);
          if (reason === 'forget') annexClient.forgetSatellite(fingerprint);
          if (reason === 'pin') peer.tlsCertificateFingerprint = 'replacement-pin';
          if (reason === 'trust') { peer.publicKey = 'replacement-public'; peer.tlsCertificatePem = 'replacement-certificate'; }
          if (reason === 'role') peer.role = 'satellite';
          if (reason === 'kind') peer.kind = 'phone';
          if (reason === 'pending') peer.networkPending = true;
          if (reason === 'link') epoch++;
          if (reason === 'pairing') vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(true);
          if (reason === 'off') vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), enableClient: false });
          if (reason === 'network-off') vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), networkEnabled: false });
          devicesChanged();
          expect(held.signal()?.aborted).toBe(true);
          held.finish(200, { ...details(), providerId: 'PRIVATE_LATE_DETAILS' });
          expect(await pending).toEqual({ status: 'offline' });
          expect(JSON.stringify(annexClient.getSatellites())).not.toContain('PRIVATE_LATE_DETAILS');
          expect(annexControl.request).toHaveBeenCalledOnce();
          expect(https.request).not.toHaveBeenCalled();
        },
      );

      it('does not recapture an eligible trust revision after pin withdrawal and return', async () => {
        const held = hold(), pending = annexClient.requestAgentDetails(fingerprint, agentId);
        const pin = peer.tlsCertificateFingerprint;
        peer.tlsCertificateFingerprint = 'temporary-replacement';
        devicesChanged();
        expect(held.signal()?.aborted).toBe(true);
        peer.tlsCertificateFingerprint = pin;
        devicesChanged();
        expect(annexClient.getControllerReadObservation(fingerprint).ready).toBe(true);
        held.finish(200, details());
        expect(await pending).toEqual({ status: 'offline' });
        expect(annexControl.request).toHaveBeenCalledOnce();
      });

      it.each(['agent', 'role'] as const)('a same-stream %s denial clears only its exact old receipt before publication', async (kind) => {
        const receipt = ownSnapshot(), cached = annexClient.getSatellite(fingerprint)?.snapshot;
        const held = hold(), pending = kind === 'role' ? annexClient.requestDispatcherDetails(fingerprint)
          : annexClient.requestAgentDetails(fingerprint, agentId);
        held.finish(403, {});
        expect(await pending).toEqual({ status: 'forbidden' });
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        expect(annexClient.getSatellite(fingerprint)?.snapshot).toBe(cached);
        const publications = vi.mocked(broadcastToAllWindows).mock.calls.filter(([channel]) => channel === IPC.ANNEX_CLIENT.SATELLITES_CHANGED);
        const published = publications[publications.length - 1]?.[1];
        expect(published).toEqual(expect.arrayContaining([expect.not.objectContaining({ snapshotReceipt: receipt })]));
        vi.mocked(annexControl.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(kind === 'role'
          ? { version: 1, role: 'dispatcher', agentId, details: details() } : details())) });
        expect((await (kind === 'role' ? annexClient.requestDispatcherDetails(fingerprint) : annexClient.requestAgentDetails(fingerprint, agentId))).status).toBe('ok');
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
      });

      it.each(['agent', 'role'] as const)('a late same-stream %s 403 cannot clear a newer receipt', async (kind) => {
        const oldReceipt = ownSnapshot();
        const held = hold(), pending = kind === 'role' ? annexClient.requestDispatcherDetails(fingerprint)
          : annexClient.requestAgentDetails(fingerprint, agentId);
        subscriptions[0].handlers.onFrame(snapshot(2));
        const newerReceipt = annexClient.getSatellite(fingerprint)?.snapshotReceipt;
        expect(newerReceipt).toEqual(expect.any(String));
        expect(newerReceipt).not.toBe(oldReceipt);
        const publications = vi.mocked(broadcastToAllWindows).mock.calls.length;
        held.finish(403, {});
        expect(await pending).toEqual({ status: kind === 'role' ? 'offline' : 'forbidden' });
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBe(newerReceipt);
        expect(broadcastToAllWindows).toHaveBeenCalledTimes(publications);
      });

      it.each(['agent', 'role'] as const)('keeps %s receipt equality semantics distinct across a same-stream 200', async (kind) => {
        ownSnapshot();
        const held = hold(), pending = kind === 'role' ? annexClient.requestDispatcherDetails(fingerprint)
          : annexClient.requestAgentDetails(fingerprint, agentId);
        subscriptions[0].handlers.onFrame(snapshot(2));
        const receipt = annexClient.getSatellite(fingerprint)?.snapshotReceipt;
        const body = kind === 'role' ? { version: 1, role: 'dispatcher', agentId, details: details() } : details();
        held.finish(200, body);
        expect(await pending).toEqual(kind === 'role' ? { status: 'offline' } : { status: 'ok', value: body });
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBe(receipt);
      });

      it('cannot attest retained cache, old frames or a replacement stream until its own compatible first snapshot', () => {
        const oldReceipt = ownSnapshot(50);
        subscriptions[0].handlers.onFrame(snapshot(1));
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBe(oldReceipt);
        epoch++;
        devicesChanged();
        expect(subscriptions).toHaveLength(2);
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        expect(annexClient.getSatellite(fingerprint)?.snapshot?.lastSeq).toBe(50);
        const before = vi.mocked(broadcastToAllWindows).mock.calls.length;
        subscriptions[0].handlers.onFrame(snapshot(99, { snapshotReceipt: 'HOST_FORGED' }));
        expect(broadcastToAllWindows).toHaveBeenCalledTimes(before);
        expect(JSON.parse(JSON.stringify(annexClient.getSatellites()))[0].snapshotReceipt).toBeUndefined();
        subscriptions[1].handlers.onFrame(snapshot(1));
        const receipt = annexClient.getSatellite(fingerprint)?.snapshotReceipt;
        expect(receipt).toEqual(expect.any(String));
        expect(receipt).not.toBe(oldReceipt);
        expect(annexClient.getSatellite(fingerprint)?.snapshot?.lastSeq).toBe(1);
        subscriptions[0].handlers.onFrame(snapshot(100));
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBe(receipt);
      });

      it('withdraws incompatible reverse admission before owned close and public notification', () => {
        const receipt = ownSnapshot(10);
        let closed = false;
        subscriptions[0].close.mockImplementation(() => {
          closed = true;
          expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
          expect(annexClient.getSatellite(fingerprint)?.state).toBe('disconnected');
        });
        subscriptions[0].handlers.onFrame(snapshot(11, { protocolVersion: 1, snapshotReceipt: 'HOST_FORGED' }));
        expect(closed).toBe(true);
        expect(annexClient.getSatellite(fingerprint)?.snapshot?.lastSeq).toBe(10);
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        const publications = vi.mocked(broadcastToAllWindows).mock.calls.filter(([channel]) => channel === IPC.ANNEX_CLIENT.SATELLITES_CHANGED);
        const published = publications[publications.length - 1]?.[1];
        expect(published).toEqual(expect.arrayContaining([expect.not.objectContaining({ snapshotReceipt: receipt })]));
      });

      it('pause, resume, failure and successful request responses never restore reverse snapshot admission', async () => {
        const oldReceipt = ownSnapshot();
        subscriptions[0].handlers.onFrame({ type: 'session:paused', payload: {} });
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        subscriptions[0].handlers.onFrame({ type: 'session:resumed', payload: {} });
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        subscriptions[0].handlers.onFrame(snapshot(2, { sessionPaused: true }));
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        subscriptions[0].handlers.onFrame(snapshot(3));
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toEqual(expect.any(String));
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).not.toBe(oldReceipt);
        subscriptions[0].handlers.onFrame({ type: 'error', payload: { message: 'snapshot_failed' } });
        expect(annexClient.getSatellite(fingerprint)?.snapshotUnavailable).toBe(true);
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        vi.mocked(annexControl.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(settings())) });
        expect(await annexClient.requestAgentSettings(fingerprint, agentId)).toEqual({ status: 'ok', value: settings() });
        expect(JSON.parse(JSON.stringify(annexClient.getSatellites()))[0].snapshotReceipt).toBeUndefined();
        subscriptions[0].handlers.onFrame(snapshot(4));
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toEqual(expect.any(String));
      });
    });

    it('says which computer tells of group changes, passes them on, and catches up when they begin (#5470)', () => {
      let agreed = false;
      vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((key, feature) => key === fingerprint && agreed && feature === 'group-change-events-v1');
      const rosters = vi.fn();
      onHostRosterChanged(rosters);
      const events = () => vi.mocked(broadcastToAllWindows).mock.calls
        .filter(([channel]) => channel === IPC.ANNEX_CLIENT.SATELLITE_EVENT)
        .map(([, event]) => event as { satelliteId: string; type: string; payload: unknown });
      const boards = () => events().filter((event) => event.type === 'bulletin:changed').map((event) => event.payload);
      const snapshot = { type: 'snapshot', payload: { protocolVersion: 2, lastSeq: 1, projects: [], agents: {}, quickAgents: {} } };
      try {
        subscriptionCapable = true;
        devicesChanged();
        subscriptions[0].handlers.onFrame(snapshot);
        // An older computer: connected, and nothing said about change events.
        expect(annexClient.getSatellite(fingerprint)).toMatchObject({ state: 'connected' });
        expect(annexClient.getSatellites()[0]).not.toHaveProperty('groupChangeEvents');
        expect(rosters).not.toHaveBeenCalled();
        expect(boards()).toEqual([]);

        agreed = true;
        devicesChanged();
        expect(annexClient.getSatellites()[0].groupChangeEvents).toBe(true);
        expect(rosters.mock.calls).toEqual([[fingerprint, null]]);
        expect(boards()).toEqual([{ projectIds: null }]);
        devicesChanged();
        expect(rosters).toHaveBeenCalledTimes(1);

        subscriptions[0].handlers.onFrame({ type: 'bulletin:changed', payload: { projectIds: ['gp1'] } });
        subscriptions[0].handlers.onFrame({ type: 'group-project:roster-changed', payload: { projectIds: ['gp2'] } });
        subscriptions[0].handlers.onFrame({ type: 'group-project:roster-changed', payload: { projectIds: 'gp2' } });
        expect(boards()).toEqual([{ projectIds: null }, { projectIds: ['gp1'] }]);
        expect(rosters.mock.calls).toEqual([[fingerprint, null], [fingerprint, ['gp2']]]);

        // A new stream: what the old one would have said is lost, so everything is read again.
        rosters.mockClear();
        vi.mocked(broadcastToAllWindows).mockClear();
        epoch++;
        devicesChanged();
        subscriptions[1].handlers.onFrame(snapshot);
        expect(rosters).toHaveBeenCalledWith(fingerprint, null);
        expect(boards()).toContainEqual({ projectIds: null });

        agreed = false;
        devicesChanged();
        expect(annexClient.getSatellites()[0]).not.toHaveProperty('groupChangeEvents');
      } finally {
        resetGroupChangeSignalForTests();
        vi.mocked(annexControl.peerAgreedFeature).mockRestore();
      }
    });

    it('says which computer tells of import changes, passes them on, and catches up when they begin (#5470)', () => {
      let agreed = false;
      vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((key, feature) => key === fingerprint && agreed && feature === 'import-change-events-v1');
      const told = () => vi.mocked(broadcastToAllWindows).mock.calls
        .filter(([channel, event]) => channel === IPC.ANNEX_CLIENT.SATELLITE_EVENT && (event as { type: string }).type === 'project-imports:changed').length;
      const snapshot = { type: 'snapshot', payload: { protocolVersion: 2, lastSeq: 1, projects: [], agents: {}, quickAgents: {} } };
      try {
        subscriptionCapable = true;
        devicesChanged();
        subscriptions[0].handlers.onFrame(snapshot);
        expect(annexClient.getSatellites()[0]).toMatchObject({ state: 'connected' });
        expect(annexClient.getSatellites()[0]).not.toHaveProperty('importChangeEvents');
        expect(told()).toBe(0);

        agreed = true;
        devicesChanged();
        expect(annexClient.getSatellites()[0].importChangeEvents).toBe(true);
        expect(annexClient.getSatellites()[0]).not.toHaveProperty('groupChangeEvents');
        expect(told()).toBe(1);
        devicesChanged();
        expect(told()).toBe(1);
        subscriptions[0].handlers.onFrame({ type: 'project-imports:changed', payload: {} });
        expect(told()).toBe(2);

        // A new stream: what the old one would have said is lost, so they are read again.
        vi.mocked(broadcastToAllWindows).mockClear();
        epoch++;
        devicesChanged();
        subscriptions[1].handlers.onFrame(snapshot);
        expect(told()).toBeGreaterThanOrEqual(1);

        agreed = false;
        devicesChanged();
        expect(annexClient.getSatellites()[0]).not.toHaveProperty('importChangeEvents');
      } finally {
        vi.mocked(annexControl.peerAgreedFeature).mockRestore();
      }
    });

    it('owns one reverse subscription and accepts its lower-sequence replacement snapshot', () => {
      subscriptionCapable = true;
      devicesChanged();
      expect(annexControl.subscribe).toHaveBeenCalledOnce();
      const snapshot = (lastSeq: number): Record<string, unknown> => ({
        type: 'snapshot', payload: { protocolVersion: 2, lastSeq, projects: [], agents: {}, quickAgents: {} },
      });
      subscriptions[0].handlers.onFrame(snapshot(50));
      expect(annexClient.getSatellite(fingerprint)?.snapshot?.lastSeq).toBe(50);
      expect(annexClient.getSatellite(fingerprint)?.state).toBe('connected');
      expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toEqual(expect.any(String));
      expect(annexClient.isMachineConnected(fingerprint)).toBe(false);
      devicesChanged();
      expect(annexControl.subscribe).toHaveBeenCalledOnce();
      epoch++;
      devicesChanged();
      expect(subscriptions[0].close).toHaveBeenCalledOnce();
      expect(annexControl.subscribe).toHaveBeenCalledTimes(2);
      subscriptions[1].handlers.onFrame(snapshot(1));
      subscriptions[0].handlers.onFrame(snapshot(100));
      expect(annexClient.getSatellite(fingerprint)?.snapshot?.lastSeq).toBe(1);
    });

    it.each(['end', 'authorization'] as const)('re-baselines Scribe after reverse %s retirement and an offline lifecycle change', async reason => {
      vi.useFakeTimers();
      const events: RemoteObservedEvent[] = [];
      const read = vi.fn(async (): Promise<RemoteObserveReadResult> => ({ ok: false, reason: 'unexpected_poll' }));
      const observer = new ScribeRemoteObserver({ now: () => 1, localMachineId: () => 'local',
        onRemoteAgentEvent: subscribeRemoteAgentEvents, onSatelliteSnapshot: annexClient.onSatelliteSnapshot,
        getSatellite: annexClient.getSatellite, getSatellites: annexClient.getSatellites,
        readRemoteStatus: read, inspectRemoteHelper: read,
      }, event => { events.push(event); });
      const snapshot = (lastSeq: number, running: boolean): Record<string, unknown> => ({ type: 'snapshot', payload: {
        protocolVersion: 2, lastSeq, projects: [], quickAgents: {}, agents: { project: [{ id: 'durable', status: running ? 'running' : 'sleeping' }] },
        agentObservation: { version: 1, lastSeq, states: { durable: {
          running, runtime: running ? 'chat' : null, turnState: 'idle', pendingQuestions: [], pendingPermissions: [],
        } } },
      } });
      try {
        subscriptionCapable = true; devicesChanged();
        subscriptions[0].handlers.onFrame(snapshot(50, false));
        observer.syncTargets([{ id: 's', kind: 'scribe', targets: [{ kind: 'machine', machineId: fingerprint }] }]);
        expect(events).toEqual([]);
        if (reason === 'end') subscriptions[0].handlers.onEnd('closed');
        else { accepted = false; devicesChanged(); }
        expect(annexClient.getSatellite(fingerprint)?.snapshotReceipt).toBeUndefined();
        await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS);
        accepted = true; epoch++; devicesChanged();
        expect(subscriptions).toHaveLength(2);
        subscriptions[1].handlers.onFrame(snapshot(1, true)); // The agent woke while this stream was offline.
        await vi.advanceTimersByTimeAsync(DEFAULT_REMOTE_POLL_INTERVAL_MS * 2);
        expect(events).toEqual([]); // Fresh baseline, without a synthetic awake/asleep/create/delete.
        subscriptions[1].handlers.onFrame({ type: 'agent:observation', seq: 2, payload: { agentId: 'durable', state: {
          running: true, runtime: 'chat', turnState: 'running', pendingQuestions: [], pendingPermissions: [],
        } } });
        expect(events.map(event => event.type)).toEqual(['turn.started']);
        expect(read).not.toHaveBeenCalled();
      } finally { observer.reset(); vi.useRealTimers(); }
    });

    it.each(['stop', 'disconnect', 'forget', 'pin', 'link'] as const)('retires the owned stream before late frames after %s', (reason) => {
      subscriptionCapable = true;
      devicesChanged();
      expect(annexControl.subscribe).toHaveBeenCalledOnce();
      subscriptions[0].handlers.onFrame({ type: 'pty:data', payload: { agentId: 'a', data: 'before', outputSeq: 1 } });
      if (reason === 'stop') annexClient.stopClient();
      if (reason === 'disconnect') annexClient.disconnect(fingerprint);
      if (reason === 'forget') annexClient.forgetSatellite(fingerprint);
      if (reason === 'pin') { peer = { ...peer, tlsCertificateFingerprint: 'replacement-pin' }; devicesChanged(); }
      if (reason === 'link') { accepted = false; devicesChanged(); }
      expect(subscriptions[0].close).toHaveBeenCalledOnce();
      const before = vi.mocked(broadcastToAllWindows).mock.calls.length;
      subscriptions[0].handlers.onFrame({ type: 'pty:data', payload: { agentId: 'a', data: 'late', outputSeq: 2 } });
      expect(broadcastToAllWindows).toHaveBeenCalledTimes(before);
    });

    it('does not resubscribe a refused stream until a new link epoch or explicit retry', () => {
      subscriptionCapable = true;
      devicesChanged();
      expect(annexControl.subscribe).toHaveBeenCalledOnce();
      subscriptions[0].handlers.onEnd('not_supported');
      devicesChanged();
      devicesChanged();
      expect(annexControl.subscribe).toHaveBeenCalledOnce();
      annexClient.retry(fingerprint);
      expect(annexControl.subscribe).toHaveBeenCalledTimes(2);
      subscriptions[1].handlers.onEnd('not_supported');
      devicesChanged();
      expect(annexControl.subscribe).toHaveBeenCalledTimes(2);
      epoch++;
      devicesChanged();
      expect(annexControl.subscribe).toHaveBeenCalledTimes(3);
    });

    it.each(['active', 'legacy', 'retired', 'gone'] as const)('watch broker stays on the original reverse transport with private headers: %s', async mode => {
      subscriptionCapable = true; devicesChanged(); subscriptions[0].handlers.onFrame(iconSnapshot());
      const connection = '12345678-1234-4234-8234-123456789abc';
      subscriptions[0].handlers.onFrame({ type: 'annex:stream-scope', payload: { version: 1, token: connection } });
      const ticket = { version: 1, watch: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', generation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', token: 'c'.repeat(64) };
      const send = vi.fn(), watched: Array<{ method: string; path: string; headers?: object; signal?: AbortSignal }> = [];
      vi.mocked(annexControl.request).mockClear(); vi.mocked(https.request).mockClear(); vi.mocked(https.get).mockClear();
      let finish!: () => void;
      vi.mocked(annexControl.request).mockImplementation(async (_host, request, options) => {
        if (!request.path.includes('file-watches') && !request.path.endsWith('/files/watches')) return { status: 404, headers: {}, body: Buffer.from('{}') };
        watched.push({ method: request.method, path: request.path, headers: request.headers, signal: options?.signal });
        if (request.method === 'POST') return { status: mode === 'legacy' ? 404 : 200, headers: {}, body: Buffer.from(JSON.stringify(mode === 'legacy' ? { error: 'not_found' } : ticket)) };
        if (request.method === 'DELETE') return { status: 200, headers: {}, body: Buffer.from('{"version":1}') };
        if (mode === 'gone') return { status: 404, headers: {}, body: Buffer.from('{"error":"watch_gone"}') };
        return new Promise((resolve, reject) => {
          finish = () => resolve({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ version: 1, watch: ticket.watch, generation: ticket.generation, sequence: 1, state: 'reset', events: [] })) });
          options?.signal?.addEventListener('abort', () => reject(new Error('retired')), { once: true });
        });
      });
      const begin = annexClient.startRemoteFileWatch(499, fingerprint, 'local-watch', { version: 1, target: { projectId: 'project' }, glob: '**/*' }, send, () => true);
      try {
        if (mode === 'legacy') { await expect(begin).rejects.toThrow('watch_not_supported'); expect(watched.map(call => call.method)).toEqual(['POST']); }
        else {
          await begin;
          if (mode === 'gone') await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ watch: 'local-watch', state: 'closed', events: [], error: 'watch_gone' }));
          else expect(watched.map(call => call.method)).toEqual(['POST', 'GET']);
          expect(watched[1].headers).toHaveProperty('x-clubhouse-file-watch'); expect(watched[1].path).not.toContain(ticket.token);
          if (mode === 'retired') { epoch++; devicesChanged(); expect(watched[1].signal?.aborted).toBe(true); }
          else if (mode === 'active') { finish(); await vi.waitFor(() => expect(watched.map(call => call.method)).toEqual(['POST', 'GET', 'DELETE'])); }
        }
        expect(https.get).not.toHaveBeenCalled(); expect(https.request).not.toHaveBeenCalled();
        expect(JSON.stringify(send.mock.calls)).not.toContain(ticket.token); expect(JSON.stringify(send.mock.calls)).not.toContain(connection);
        expect(JSON.stringify(vi.mocked(broadcastToAllWindows).mock.calls)).not.toContain(ticket.token);
      } finally { annexClient.retireRemoteFileWatchWindow(499); }
    });

    it('K private scope reverse frames stay in the original main stream and retire with it', () => {
      subscriptionCapable = true; devicesChanged(); subscriptions[0].handlers.onFrame(iconSnapshot());
      const token = '12345678-1234-4234-8234-123456789abc';
      vi.mocked(broadcastToAllWindows).mockClear();
      subscriptions[0].handlers.onFrame({ type: 'annex:stream-scope', payload: { version: 1, token } });
      const original = annexClient.captureAnnexStreamScope(fingerprint);
      const retired = vi.fn(); original.onRetired(retired);
      expect(original.token).toBe(token); expect(original.current()).toBe(true);
      subscriptions[0].handlers.onFrame({ type: 'annex:stream-scope', payload: { version: 1, token } }); expect(retired).not.toHaveBeenCalled();
      expect(broadcastToAllWindows).not.toHaveBeenCalled();
      subscriptions[0].handlers.onFrame({ type: 'annex:stream-scope', payload: { version: 1, token, unexpected: 'private' } });
      expect(() => annexClient.captureAnnexStreamScope(fingerprint)).toThrow('scope_unavailable');
      expect(original.current()).toBe(false); expect(retired).toHaveBeenCalledTimes(1); expect(broadcastToAllWindows).not.toHaveBeenCalled();
      subscriptions[0].handlers.onFrame({ type: 'annex:stream-scope', payload: { version: 1, token } });
      epoch++; devicesChanged();
      expect(original.current()).toBe(false);
      expect(() => annexClient.captureAnnexStreamScope(fingerprint)).toThrow('scope_unavailable');
      const visible = JSON.stringify(vi.mocked(broadcastToAllWindows).mock.calls);
      expect(visible).not.toContain(token);
    });

    it.each(['stop', 'disconnect', 'forget', 'pin', 'link'] as const)('never sends queued reverse icons directly after %s retirement', async (reason) => {
      const signals: AbortSignal[] = [];
      vi.mocked(annexControl.request).mockImplementation((_key, _request, options) => new Promise((_resolve, reject) => {
        const signal = options?.signal;
        if (!signal) throw new Error('Expected an owned icon request signal');
        signals.push(signal);
        signal.addEventListener('abort', () => reject(new annexControl.ControlRequestError('cancelled', false, 'retired-icon')), { once: true });
      }));
      subscriptionCapable = true;
      devicesChanged();
      subscriptions[0].handlers.onFrame(iconSnapshot());
      expect(annexControl.request).toHaveBeenCalledTimes(4);
      expect(signals.every((signal) => !signal.aborted)).toBe(true);
      expect(https.get).not.toHaveBeenCalled();
      if (reason === 'stop') annexClient.stopClient();
      if (reason === 'disconnect') annexClient.disconnect(fingerprint);
      if (reason === 'forget') annexClient.forgetSatellite(fingerprint);
      if (reason === 'pin') { peer = { ...peer, tlsCertificateFingerprint: 'replacement-pin' }; devicesChanged(); }
      if (reason === 'link') { accepted = false; devicesChanged(); }
      expect(subscriptions[0].close).toHaveBeenCalledOnce();
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      const published = vi.mocked(broadcastToAllWindows).mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(https.get).not.toHaveBeenCalled();
      expect(https.request).not.toHaveBeenCalled();
      expect(annexControl.request).toHaveBeenCalledTimes(4);
      expect(broadcastToAllWindows).toHaveBeenCalledTimes(published);
    });

    it('keeps the same omitted icons live on a fresh stream after link retirement', async () => {
      vi.mocked(annexControl.request).mockImplementation((_key, _request, options) => new Promise((_resolve, reject) => {
        const signal = options?.signal;
        if (!signal) throw new Error('Expected an owned icon request signal');
        signal.addEventListener('abort', () => reject(new annexControl.ControlRequestError('cancelled', false, 'retired-icon')), { once: true });
      }));
      subscriptionCapable = true;
      devicesChanged();
      subscriptions[0].handlers.onFrame(iconSnapshot());
      expect(annexControl.request).toHaveBeenCalledTimes(4);
      accepted = false;
      devicesChanged();
      expect(annexControl.request).toHaveBeenCalledTimes(4);
      vi.mocked(annexControl.request).mockResolvedValue({
        status: 200, headers: { 'content-type': 'image/png' }, body: Buffer.from([0, 255]),
      });
      accepted = true;
      epoch++;
      devicesChanged();
      expect(annexControl.subscribe).toHaveBeenCalledTimes(2);
      subscriptions[1].handlers.onFrame(iconSnapshot());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(annexControl.request).toHaveBeenCalledTimes(13);
      expect(https.get).not.toHaveBeenCalled();
      expect(annexClient.getSatellite(fingerprint)?.snapshot).toMatchObject({
        projectIcons: Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`icon-${index}`, 'data:image/png;base64,AP8='])),
      });
    });

    it('asks for an icon by version, and shows only an answer that names it', async () => {
      const versioned = (version: string) => ({ type: 'snapshot', payload: {
        protocolVersion: 2, lastSeq: 1, projects: [{ id: 'p', icon: 'p.png' }], agents: {}, quickAgents: {}, projectIcons: {}, agentIcons: {},
        iconRefs: { agents: {}, projects: { p: { version } } },
      } });
      const paths: string[] = [];
      // The satellite always sends its current image, already v2 when v1 is asked for.
      vi.mocked(annexControl.request).mockImplementation(async (_key, request) => {
        paths.push(request.path);
        return { status: 200, headers: { 'content-type': 'image/png', etag: '"v2"' }, body: Buffer.from([0, 255]) };
      });
      subscriptionCapable = true;
      devicesChanged();
      subscriptions[0].handlers.onFrame(versioned('v1'));
      await vi.waitFor(() => expect(paths).toEqual(['/api/v1/icons/project/p?v=v1']));
      await new Promise((resolve) => setImmediate(resolve));
      expect(annexClient.getSatellite(fingerprint)?.snapshot).toHaveProperty('projectIcons', {});
      subscriptions[0].handlers.onFrame(versioned('v2'));
      await vi.waitFor(() => expect(annexClient.getSatellite(fingerprint)?.snapshot).toHaveProperty('projectIcons', { p: 'data:image/png;base64,AP8=' }));
      expect(paths).toEqual(['/api/v1/icons/project/p?v=v1', '/api/v1/icons/project/p?v=v2']);
    });
  });

  describe('independent control connection lifecycle', () => {
    it('does not close the independently maintained control connection when /ws drops', () => {
      const close = vi.spyOn(annexControl, 'closeFor');
      try {
        annexClient._addConnectedSatelliteForTesting('control-peer');
        annexClient._receiveSatelliteDisconnectForTesting('control-peer');
        expect(close).not.toHaveBeenCalledWith('control-peer', 'out');
      } finally {
        close.mockRestore();
      }
    });

    it('seeds only eligible pinned desktop members and keeps their saved forward local', () => {
      const setSource = vi.spyOn(annexControl, 'setConnectionSource');
      const member = {
        fingerprint: 'control-peer', publicKey: 'key', alias: 'Studio', icon: 'computer', color: 'indigo',
        role: 'member' as const, kind: 'desktop' as const, pairedAt: '2026-01-01', lastSeen: '2026-01-01',
        tlsCertificateFingerprint: 'AB:CD', tlsCertificatePem: 'pem', typedHost: 'localhost:7555', typedHostCert: 'AB:CD',
      };
      vi.mocked(annexPeers.listPeers).mockReturnValue([
        member,
        { ...member, fingerprint: 'phone', kind: 'phone', typedHost: undefined },
        { ...member, fingerprint: 'pending', networkPending: true, typedHost: undefined },
        { ...member, fingerprint: 'one-to-one', role: 'satellite', typedHost: undefined },
        { ...member, fingerprint: 'old-pairing', tlsCertificateFingerprint: undefined, typedHost: undefined },
      ]);
      try {
        annexClient.startClient();
        const source = setSource.mock.calls.at(-1)?.[0];
        expect(source?.plans()).toMatchObject([{
          fingerprint: 'control-peer', pin: 'AB:CD',
          routes: [{ host: 'localhost', port: 7555, privateTo: LOCAL_IDENTITY.fingerprint }],
        }]);
        expect(source?.plans()).toHaveLength(1);
        annexClient.stopClient();
        expect(setSource).toHaveBeenLastCalledWith(null);
      } finally {
        setSource.mockRestore();
      }
    });
  });

  describe('separate authenticated control lifetime', () => {
    class Socket extends EventEmitter {
      readyState = 0;
      bufferedAmount = 0;
      sent: Record<string, unknown>[] = [];
      constructor(readonly url: string) { super(); }
      send(text: string, written?: () => void): void { this.sent.push(JSON.parse(text)); written?.(); }
      ping(): void { this.emit('pong'); }
      close(code = 1000): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit('close', code, Buffer.from(''));
      }
      terminate(): void { this.close(1006); }
    }

    function setup() {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const fingerprint = 'control-lifetime-peer';
      const pin = 'AB:CD';
      const world: { peer?: AnnexPeer } = { peer: {
        fingerprint, publicKey: 'key', alias: 'Studio', icon: 'computer', color: 'indigo',
        role: 'member', kind: 'desktop', pairedAt: '2026-01-01', lastSeen: '2026-01-01',
        tlsCertificateFingerprint: pin, tlsCertificatePem: 'pem', knownHosts: ['studio.local'], mainPort: 9443,
      } };
      const sockets: Socket[] = [];
      WebSocketMock.mockImplementation(function (url: string) {
        const socket = new Socket(url);
        sockets.push(socket);
        return socket;
      });
      vi.mocked(annexPeers.listPeers).mockImplementation(() => world.peer ? [world.peer] : []);
      vi.mocked(annexPeers.getPeer).mockImplementation((fp) => fp === fingerprint ? world.peer : undefined);
      vi.mocked(annexPeers.removePeer).mockImplementation(() => { world.peer = undefined; return true; });
      vi.mocked(annexTls.extractPeerFingerprint).mockReturnValue(fingerprint);
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValue(pin);
      const deps = {
        findPeer: (fp: string) => fp === fingerprint ? world.peer : undefined,
        isSessionOnly: () => false,
        networkEnabled: () => annexSettings.networkEnabled(annexSettings.getSettings()),
      };
      const dispatch = vi.fn(async () => ({ complete: true, status: 200, headers: {}, body: Buffer.from('ok') }));
      annexControl.setControlTarget({
        authorize: (caller) => authorize(caller, deps),
        stillAuthorized: (principal) => stillAuthorized(principal, deps),
        dispatch,
      });
      annexClient.startClient();
      const control = sockets.find((socket) => socket.url.endsWith('/control'));
      const main = sockets.find((socket) => socket.url.includes('/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review'));
      if (!control || !main) throw new Error('Expected independent control and main dials');
      const openControl = (socket = control) => {
        const tlsSocket = new tls.TLSSocket(new NetSocket());
        socket.emit('upgrade', { socket: tlsSocket });
        tlsSocket.destroy();
        if (socket.readyState === 3) return;
        socket.readyState = 1;
        socket.emit('open');
        socket.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request'] })), false);
      };
      main.readyState = 1;
      main.emit('open');
      return { fingerprint, pin, world, sockets, control, main, openControl, dispatch };
    }

    afterEach(() => {
      annexControl.resetControlForTests();
      vi.mocked(Math.random).mockRestore();
    });

    it('keeps a negotiated control connection usable after the ordinary main socket drops', async () => {
      const fixture = setup();
      fixture.openControl();
      fixture.main.close(1006);
      expect(annexClient.getSatellite(fixture.fingerprint)?.state).toBe('disconnected');
      expect(fixture.control.readyState).toBe(1);
      fixture.control.emit('message', Buffer.from(JSON.stringify({
        v: 1, type: 'request', id: 'after-main-drop', method: 'GET', path: '/api/v1/mobile/capabilities',
      })), false);
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.dispatch).toHaveBeenCalledOnce();
      expect(fixture.control.sent).toContainEqual(expect.objectContaining({ type: 'response', id: 'after-main-drop', status: 200 }));
    });

    it('closes control exactly once on explicit disconnect and does not reopen it on refresh bursts', async () => {
      const fixture = setup();
      fixture.openControl();
      const close = vi.spyOn(annexControl, 'closeFor');
      try {
        annexClient.disconnect(fixture.fingerprint);
        expect(close).toHaveBeenCalledExactlyOnceWith(fixture.fingerprint, 'out');
        expect(fixture.control.readyState).toBe(3);
        for (let i = 0; i < 20; i++) annexControl.refreshConnections();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(fixture.sockets.filter((socket) => socket.url.endsWith('/control'))).toHaveLength(1);
      } finally { close.mockRestore(); }
    });

    it.each(['forget', 'pin-mismatch', 'pairing-loss', 'client-off', 'network-off', 'stop'])(
      'withdraws independent control authority on %s and ignores stale callbacks',
      async (reason) => {
        const fixture = setup();
        fixture.openControl();
        if (reason === 'forget') annexClient.forgetSatellite(fixture.fingerprint);
        if (reason === 'pin-mismatch') fixture.main.emit('error', Object.assign(new Error('pin'), { code: 'ERR_ANNEX_PIN_MISMATCH' }));
        if (reason === 'pairing-loss') {
          const response = Object.assign(new EventEmitter(), { statusCode: 401 });
          fixture.main.emit('unexpected-response', { destroy: vi.fn() }, response);
          response.emit('data', Buffer.from('{"error":"peer_not_paired"}'));
          response.emit('end');
          await vi.advanceTimersByTimeAsync(0);
        }
        if (reason === 'client-off') vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), enableClient: false });
        if (reason === 'network-off') vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), networkEnabled: false });
        if (reason === 'stop') annexClient.stopClient();
        annexControl.refreshConnections();
        expect(fixture.control.readyState).toBe(3);
        fixture.control.emit('message', Buffer.from(JSON.stringify({
          v: 1, type: 'request', id: 'stale-control', method: 'POST', path: '/api/v1/mobile/commands',
        })), false);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fixture.dispatch).not.toHaveBeenCalled();
        expect(fixture.sockets.filter((socket) => socket.url.endsWith('/control'))).toHaveLength(1);
      },
    );

    it('fences an old route handshake and its callbacks when the saved host is replaced', async () => {
      const fixture = setup();
      const member = fixture.world.peer;
      if (!member) throw new Error('Expected the paired member');
      fixture.world.peer = { ...member, knownHosts: ['replacement.local'] };
      annexControl.refreshConnections();
      fixture.openControl();
      expect(fixture.control.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);
      const replacement = fixture.sockets.find((socket) => socket.url === 'wss://replacement.local:9443/control');
      if (!replacement) throw new Error('Expected a replacement route');
      fixture.openControl(replacement);
      fixture.control.emit('error', Object.assign(new Error('stale pin error'), { code: 'ERR_ANNEX_PIN_MISMATCH' }));
      fixture.control.emit('close', 4403);
      expect(replacement.readyState).toBe(1);
      expect(replacement.sent).toHaveLength(1);
    });

    it('does not let explicit control Retry bypass client-off settings', () => {
      const fixture = setup();
      vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), enableClient: false });
      annexControl.retryConnection(fixture.fingerprint);
      expect(fixture.control.readyState).toBe(3);
      expect(fixture.sockets.filter((socket) => socket.url.endsWith('/control'))).toHaveLength(1);
    });

    it('retires negotiated control on saved-host withdrawal after a main drop and refuses stale writes', async () => {
      const fixture = setup();
      fixture.openControl();
      fixture.main.close(1006);
      const member = fixture.world.peer;
      if (!member) throw new Error('Expected the paired member');
      fixture.world.peer = { ...member, knownHosts: ['replacement.local'] };
      annexControl.refreshConnections();
      expect(fixture.control.readyState).toBe(3);
      fixture.control.emit('message', Buffer.from(JSON.stringify({
        v: 1, type: 'request', id: 'withdrawn-route-write', method: 'POST', path: '/api/v1/mobile/commands',
      })), false);
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.dispatch).not.toHaveBeenCalled();
      const replacement = fixture.sockets.find((socket) => socket.url === 'wss://replacement.local:9443/control');
      if (!replacement) throw new Error('Expected a replacement route');
      fixture.openControl(replacement);
      fixture.control.emit('error', Object.assign(new Error('stale pin error'), { code: 'ERR_ANNEX_PIN_MISMATCH' }));
      fixture.control.emit('close', 4403);
      replacement.emit('message', Buffer.from(JSON.stringify({
        v: 1, type: 'request', id: 'replacement-route-read', method: 'GET', path: '/api/v1/mobile/capabilities',
      })), false);
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.dispatch).toHaveBeenCalledOnce();
      expect(replacement.sent).toContainEqual(expect.objectContaining({ type: 'response', id: 'replacement-route-read', status: 200 }));
    });

    it('ignores an old main refusal after Retry while independently authenticated control stays usable', async () => {
      const fixture = setup();
      fixture.openControl();
      fixture.main.close(1006);
      annexClient.retry(fixture.fingerprint);
      const firstRetry = fixture.sockets.filter((socket) => socket.url.includes('/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review'))[1];
      if (!firstRetry) throw new Error('Expected the first main retry');
      const request = { destroy: vi.fn() };
      const response = Object.assign(new EventEmitter(), { statusCode: 401 });
      firstRetry.emit('unexpected-response', request, response);
      annexClient.disconnect(fixture.fingerprint);
      annexClient.retry(fixture.fingerprint);
      const replacement = fixture.sockets.filter((socket) => socket.url.includes('/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review'))[2];
      if (!replacement) throw new Error('Expected a replacement main connection');
      const replacementControl = fixture.sockets.filter((socket) => socket.url.endsWith('/control'))[1];
      if (!replacementControl) throw new Error('Expected a replacement control connection');
      fixture.openControl(replacementControl);
      replacement.readyState = 1;
      replacement.emit('open');
      response.emit('data', Buffer.from('{"error":"peer_not_paired"}'));
      response.emit('end');
      await vi.advanceTimersByTimeAsync(0);
      expect({
        mainState: annexClient.getSatellite(fixture.fingerprint)?.state,
        needsPairing: annexClient.getSatellite(fixture.fingerprint)?.needsPairing ?? false,
        controlState: replacementControl.readyState,
      }).toEqual({ mainState: 'connected', needsPairing: false, controlState: 1 });
      replacementControl.emit('message', Buffer.from(JSON.stringify({
        v: 1, type: 'request', id: 'after-stale-main-refusal', method: 'GET', path: '/api/v1/mobile/capabilities',
      })), false);
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.dispatch).toHaveBeenCalledOnce();
      expect(replacementControl.sent).toContainEqual(expect.objectContaining({ type: 'response', id: 'after-stale-main-refusal', status: 200 }));
    });
  });

  // ---- startClient / stopClient ----

  describe('startClient', () => {
    it.each([
      ['loopback', 'CLUBHOUSE_ANNEX_LOOPBACK_ONLY', '1'],
      ['selected interface', 'CLUBHOUSE_ANNEX_BIND_ADDRESS', '192.0.2.10'],
    ])('does not browse in an environment-selected %s profile, including scan and wake', (_profile, variable, value) => {
      vi.mocked(networkInterfaces).mockReturnValue({
        en0: [{ address: '192.0.2.10', internal: false, family: 'IPv4', netmask: '255.255.255.0', mac: '00:00:00:00:00:01', cidr: '192.0.2.10/24' }],
      });
      vi.stubEnv(variable, value);
      annexClient.startClient();
      annexClient.scan();
      annexClient.resumeAllConnections();
      expect(BonjourConstructor).not.toHaveBeenCalled();
      expect(mockBonjourInstance.find).not.toHaveBeenCalled();
    });

    it('does not identify a service after an environment isolation profile is enabled', async () => {
      mockHttpGetIdentity({ fingerprint: 'remote', alias: 'Remote', publicKey: 'key' });
      annexClient.startClient();
      vi.stubEnv('CLUBHOUSE_ANNEX_LOOPBACK_ONLY', '1');
      await bonjourFindCallback!(makeService());
      expect(http.get).not.toHaveBeenCalled();
      expect(annexClient.getDiscoveredServices()).toEqual([]);
    });

    it('ignores an identity response when the environment becomes isolated while it is pending', async () => {
      mockHttpGetIdentity({ fingerprint: 'remote', alias: 'Remote', publicKey: 'key' });
      annexClient.startClient();
      const pending = bonjourFindCallback!(makeService());
      vi.stubEnv('CLUBHOUSE_ANNEX_LOOPBACK_ONLY', '1');
      await pending;
      expect(annexClient.getDiscoveredServices()).toEqual([]);
    });

    it('aborts in-flight discovery identity requests when loopback mode is enabled', async () => {
      const actualHttp = await vi.importActual<typeof import('http')>('http');
      const sockets = new Set<import('net').Socket>();
      let sawRequest!: () => void;
      const requested = new Promise<void>((resolve) => { sawRequest = resolve; });
      const server = actualHttp.createServer(() => sawRequest());
      server.on('connection', (socket) => sockets.add(socket));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      try {
        await vi.mocked(http.get).withImplementation(actualHttp.get, async () => {
          annexClient.startClient();
          const discover = bonjourFindCallback!;
          const pending = discover(makeService({
            addresses: [], referer: { address: '127.0.0.1' }, txt: { pairingPort: String(address.port) },
          }));
          await requested;
          vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly: true });
          annexClient.scan();
          await vi.waitFor(() => expect([...sockets].every((socket) => socket.destroyed)).toBe(true));
          await pending;
          await discover(makeService());
          annexClient.resumeAllConnections();
          expect(http.get).toHaveBeenCalledTimes(1);
          expect(annexClient.getDiscoveredServices()).toEqual([]);
          expect(mockBrowser.stop).toHaveBeenCalledOnce();
          expect(mockBonjourInstance.destroy).toHaveBeenCalledOnce();
          expect(mockBonjourInstance.find).toHaveBeenCalledTimes(1);
        });
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('does not browse in loopback mode, even after a manual scan or wake', () => {
      vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly: true });
      annexClient.startClient();
      annexClient.scan();
      annexClient.resumeAllConnections();
      expect(BonjourConstructor).not.toHaveBeenCalled();
      expect(mockBonjourInstance.find).not.toHaveBeenCalled();
    });

    it('stops browsing when loopback is enabled and resumes when disabled without forgetting a paired connection', () => {
      annexClient.startClient();
      annexClient._addConnectedSatelliteForTesting('paired');
      vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly: true });
      annexClient.scan();
      expect(mockBrowser.stop).toHaveBeenCalledOnce();
      expect(mockBonjourInstance.destroy).toHaveBeenCalledOnce();
      expect(mockBonjourInstance.find).toHaveBeenCalledTimes(1);
      expect(annexClient.getSatellite('paired')?.state).toBe('connected');
      vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly: false });
      annexClient.scan();
      expect(mockBonjourInstance.find).toHaveBeenCalledTimes(2);
      expect(annexClient.getSatellite('paired')?.state).toBe('connected');
      expect(annexPeers.removePeer).not.toHaveBeenCalled();
    });

    it('ignores a discovery result that finishes after loopback mode is enabled', async () => {
      mockHttpGetIdentity({ fingerprint: 'remote', alias: 'Remote', publicKey: 'key' });
      annexClient.startClient();
      const pending = bonjourFindCallback!(makeService());
      vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly: true });
      annexClient.scan();
      await pending;
      expect(annexClient.getDiscoveredServices()).toEqual([]);
    });

    it('starts Bonjour discovery', () => {
      annexClient.startClient();
      expect(mockBonjourInstance.find).toHaveBeenCalledWith(
        { type: 'clubhouse-annex' },
        expect.any(Function),
      );
    });

    it('does not start twice when called again', () => {
      annexClient.startClient();
      annexClient.startClient();
      // find should only be called once because bonjourBrowser is already set
      expect(mockBonjourInstance.find).toHaveBeenCalledTimes(1);
    });
  });

  describe('stopClient', () => {
    it('stops Bonjour and clears state', () => {
      annexClient.startClient();
      annexClient.stopClient();
      expect(mockBrowser.stop).toHaveBeenCalled();
      expect(annexClient.getSatellites()).toEqual([]);
      expect(annexClient.getDiscoveredServices()).toEqual([]);
    });
  });

  // ---- Discovery — the core bug fix ----

  describe('discovery — unpaired services', () => {
    it('adds unpaired services to discoveredServices instead of dropping them', async () => {
      mockHttpGetIdentity({
        fingerprint: 'XX:YY:ZZ:11',
        alias: 'Remote Mac',
        icon: 'laptop',
        color: 'blue',
        publicKey: 'remote-pub-key',
      });

      annexClient.startClient();
      expect(bonjourFindCallback).not.toBeNull();

      // Simulate Bonjour finding a service
      await bonjourFindCallback!(makeService());

      const discovered = annexClient.getDiscoveredServices();
      expect(discovered).toHaveLength(1);
      expect(discovered[0]).toMatchObject({
        fingerprint: 'XX:YY:ZZ:11',
        alias: 'Remote Mac',
        icon: 'laptop',
        color: 'blue',
        host: '192.168.1.50',
        publicKey: 'remote-pub-key',
      });

      // Should NOT appear in satellites
      expect(annexClient.getSatellites()).toHaveLength(0);

      // Should broadcast discovered change
      expect(broadcastToAllWindows).toHaveBeenCalledWith(
        IPC.ANNEX_CLIENT.DISCOVERED_CHANGED,
        expect.any(Array),
      );
    });

    it('skips our own identity', async () => {
      mockHttpGetIdentity({
        fingerprint: 'AA:BB:CC:DD', // Same as local identity
        alias: 'Self',
        icon: 'computer',
        color: 'indigo',
        publicKey: 'local-pub-key',
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());

      expect(annexClient.getDiscoveredServices()).toHaveLength(0);
      expect(annexClient.getSatellites()).toHaveLength(0);
    });

    it.each(['99999', '-1', 'none'])('ignores a service whose pairing port %s is outside 1-65535, without dialing it (#4406)', async (pairingPort) => {
      mockHttpGetIdentity({ fingerprint: 'XX:YY:ZZ:11', alias: 'Remote Mac', icon: 'laptop', color: 'blue', publicKey: 'remote-pub-key' });
      annexClient.startClient();
      await bonjourFindCallback!(makeService({ txt: { pairingPort } }));
      expect(http.get).not.toHaveBeenCalled();
      expect(annexClient.getDiscoveredServices()).toHaveLength(0);
    });

    it('updates host/port for already-discovered services', async () => {
      mockHttpGetIdentity({
        fingerprint: 'XX:YY:ZZ:11',
        alias: 'Remote Mac',
        icon: 'laptop',
        color: 'blue',
        publicKey: 'remote-pub-key',
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      expect(annexClient.getDiscoveredServices()[0].host).toBe('192.168.1.50');

      // Same fingerprint, different host/address
      await bonjourFindCallback!(makeService({ host: 'new-host.local', port: 9999, addresses: ['10.0.0.5'] }));
      const discovered = annexClient.getDiscoveredServices();
      expect(discovered).toHaveLength(1);
      expect(discovered[0].host).toBe('10.0.0.5');
      expect(discovered[0].mainPort).toBe(9999);
    });
  });

  describe('discovery — paired services', () => {
    it('adds paired services to satellites and auto-connects', async () => {
      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());

      expect(annexClient.getSatellites()).toHaveLength(1);
      expect(annexClient.getSatellites()[0]).toMatchObject({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
      });
      // State is 'connecting' or 'disconnected' (mock WS error fires synchronously)
      // The key assertion is that it's no longer stuck in 'discovering'
      expect(['connecting', 'disconnected']).toContain(annexClient.getSatellites()[0].state);
      expect(annexClient.getDiscoveredServices()).toHaveLength(0);
    });

    it('moves a service from discovered to satellites when it becomes paired', async () => {
      mockHttpGetIdentity({
        fingerprint: 'XX:YY:ZZ:11',
        alias: 'Remote Mac',
        icon: 'laptop',
        color: 'blue',
        publicKey: 'remote-pub-key',
      });

      // First discovery: unpaired

      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      expect(annexClient.getDiscoveredServices()).toHaveLength(1);

      // Second discovery: now paired

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'XX:YY:ZZ:11',
        alias: 'Remote Mac',
        icon: 'laptop',
        color: 'blue',
        publicKey: 'remote-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });
      await bonjourFindCallback!(makeService());

      expect(annexClient.getDiscoveredServices()).toHaveLength(0);
      expect(annexClient.getSatellites()).toHaveLength(1);
    });
  });

  // ---- scan ----

  describe('scan', () => {
    it('clears discovered services and restarts discovery', async () => {
      mockHttpGetIdentity({
        fingerprint: 'XX:YY:ZZ:11',
        alias: 'Remote Mac',
        icon: 'laptop',
        color: 'blue',
        publicKey: 'remote-pub-key',
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      expect(annexClient.getDiscoveredServices()).toHaveLength(1);

      annexClient.scan();
      // Discovered should be cleared
      expect(annexClient.getDiscoveredServices()).toHaveLength(0);
      // Discovery should be restarted (find called again)
      expect(mockBonjourInstance.find).toHaveBeenCalledTimes(2);
    });
  });

  // ---- pairWithService ----

  // ---- getDiscoveredServices / getSatellites ----

  describe('getDiscoveredServices', () => {
    it('returns empty array initially', () => {
      expect(annexClient.getDiscoveredServices()).toEqual([]);
    });
  });

  describe('getSatellites', () => {
    it('returns empty array initially', () => {
      expect(annexClient.getSatellites()).toEqual([]);
    });
  });

  // ---- forgetSatellite ----

  describe('forgetSatellite', () => {
    it('disconnects, removes peer, and clears satellite from state', async () => {
      // Set up a paired satellite via discovery
      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      expect(annexClient.getSatellites()).toHaveLength(1);

      // Now forget
      annexClient.forgetSatellite('PP:QQ:RR:SS');

      expect(annexClient.getSatellites()).toHaveLength(0);
      expect(annexPeers.removePeer).toHaveBeenCalledWith('PP:QQ:RR:SS');
    });

    it('is a no-op for unknown fingerprints', () => {
      annexClient.forgetSatellite('unknown:fingerprint');
      expect(annexPeers.removePeer).toHaveBeenCalledWith('unknown:fingerprint');
      expect(annexClient.getSatellites()).toHaveLength(0);
    });
  });

  describe('legacy peer-removal IPC outgoing retirement (#3711)', () => {
    type PeerSocket = EventEmitter & {
      readyState: number;
      socket: ReturnType<typeof makeMockSocket>;
      send: ReturnType<typeof vi.fn>;
      ping: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
    };
    let handlers: Map<string, (...args: unknown[]) => unknown>;
    let peers: Map<string, AnnexPeer>;
    let sockets: Map<string, PeerSocket>;

    const frame = (socket: PeerSocket, lastSeq: number, id: string): void => {
      socket.emit('message', Buffer.from(JSON.stringify({ type: 'snapshot', payload: {
        protocolVersion: 2, lastSeq, projects: [{ id }], agents: {}, quickAgents: {},
      } })));
    };

    beforeEach(async () => {
      vi.useFakeTimers();
      peers = new Map<string, AnnexPeer>(['remove-one', 'remove-two'].map((fingerprint, index) => [fingerprint, {
        fingerprint, publicKey: fingerprint, alias: fingerprint, icon: 'computer', color: 'indigo',
        pairedAt: '', lastSeen: '', role: 'satellite', kind: 'desktop',
        tlsCertificateFingerprint: `${fingerprint}-pin`, tlsCertificatePem: `${fingerprint}-cert`,
        knownHosts: ['satellite.local'], mainPort: 9000 + index,
      }]));
      sockets = new Map();
      vi.mocked(annexPeers.getPeer).mockImplementation((fingerprint) => peers.get(fingerprint));
      vi.mocked(annexPeers.listPeers).mockImplementation(() => [...peers.values()]);
      vi.mocked(annexPeers.removePeer).mockImplementation((fingerprint) => peers.delete(fingerprint));
      vi.mocked(annexPeers.removeAllPeers).mockImplementation(() => { peers.clear(); });
      WebSocketMock.mockImplementation(function (url: string) {
        const peer = [...peers.values()].find((candidate) => candidate.mainPort === Number(new URL(url).port));
        if (!peer) throw new Error(`Unexpected removal-fixture dial: ${url}`);
        const socket = Object.assign(new EventEmitter(), {
          readyState: WebSocketMock.OPEN, socket: makeMockSocket(peer.fingerprint),
          send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn(),
        });
        socket.ping.mockImplementation(() => { setTimeout(() => socket.emit('pong'), 0); });
        sockets.set(peer.fingerprint, socket);
        return socket;
      });
      const { BrowserWindow } = await import('electron');
      const { installTestHostEntryUrl, wrapTestHostHandler } = await import('../ipc/__test-utils__/mock-host-event');
      installTestHostEntryUrl();
      vi.spyOn(BrowserWindow, 'fromWebContents').mockReturnValue({ isDestroyed: () => false } as never);
      handlers = new Map();
      vi.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => { handlers.set(channel, wrapTestHostHandler(handler)); });
      const { registerAnnexHandlers } = await import('../ipc/annex-handlers');
      registerAnnexHandlers();
      annexClient.startClient();
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets.size).toBe(2);
      for (const [fingerprint, socket] of sockets) {
        socket.emit('open');
        frame(socket, 1, `${fingerprint}-before`);
        expect(annexClient.isMachineConnected(fingerprint)).toBe(true);
        expect(annexClient.getSatellite(fingerprint)?.snapshot?.projects).toEqual([{ id: `${fingerprint}-before` }]);
        expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX_CLIENT.SATELLITE_EVENT, expect.objectContaining({
          satelliteId: fingerprint, type: 'snapshot',
        }));
        expect(annexClient.sendToSatellite(fingerprint, { type: 'ping' })).toEqual({ sent: true });
        expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'ping' }));
      }
    }, 30_000);

    afterEach(() => {
      vi.mocked(ipcMain.handle).mockRestore();
      resetDeviceSignalForTests();
    });

    it.each(['REMOVE_PEER', 'REMOVE_ALL_PEERS'] as const)('%s retires sends and late frames without reviving its outgoing owner', async (channel) => {
      const removed = channel === 'REMOVE_PEER' ? ['remove-one'] : [...peers.keys()];
      expect(handlers.get(IPC.ANNEX[channel])!({}, 'remove-one')).toBe(channel === 'REMOVE_PEER' ? true : undefined);
      vi.mocked(broadcastToAllWindows).mockClear();
      const observed = removed.map((fingerprint) => {
        const socket = sockets.get(fingerprint)!;
        const writesBefore = socket.send.mock.calls.length;
        const sent = annexClient.sendToSatellite(fingerprint, { type: 'agent:kill', payload: { agentId: 'removed-agent' } });
        frame(socket, 2, `${fingerprint}-late`);
        const result = {
          fingerprint, connected: annexClient.isMachineConnected(fingerprint),
          satellite: annexClient.getSatellite(fingerprint), sent,
          extraWrites: socket.send.mock.calls.length - writesBefore,
          socketClosed: socket.close.mock.calls.length,
        };
        socket.emit('close', 1006, Buffer.from('late close'));
        socket.emit('error', new Error('late socket failure'));
        socket.emit('open');
        return result;
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect({
        retired: observed,
        lateEvents: vi.mocked(broadcastToAllWindows).mock.calls.filter(([event]) => event === IPC.ANNEX_CLIENT.SATELLITE_EVENT),
        dials: WebSocketMock.mock.calls.length,
        retainedRemoved: removed.filter((fingerprint) => annexClient.getSatellite(fingerprint) !== null),
      }).toEqual({
        retired: removed.map<(typeof observed)[number]>((fingerprint) => ({
          fingerprint, connected: false, satellite: null, sent: { sent: false, error: 'not_connected' },
          extraWrites: 0, socketClosed: 1,
        })),
        lateEvents: [], dials: 2, retainedRemoved: [],
      });
      if (channel === 'REMOVE_PEER') {
        const other = sockets.get('remove-two')!;
        other.emit('pong');
        expect(peers.has('remove-two')).toBe(true);
        expect(annexClient.isMachineConnected('remove-two')).toBe(true);
        expect(annexClient.sendToSatellite('remove-two', { type: 'ping' })).toEqual({ sent: true });
        frame(other, 2, 'unremoved-live');
        expect(annexClient.getSatellite('remove-two')?.snapshot?.projects).toEqual([{ id: 'unremoved-live' }]);
      } else {
        expect(peers.size).toBe(0);
      }
    }, 30_000);
  });

  // ---- forgetAllSatellites ----

  describe('forgetAllSatellites', () => {
    it('disconnects all, removes the satellite pairings, and clears all state', async () => {
      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      expect(annexClient.getSatellites()).toHaveLength(1);

      vi.mocked(annexPeers.listPeers).mockReturnValue([
        { fingerprint: 'PP:QQ:RR:SS', role: 'satellite' },
        { fingerprint: 'PHONE:01', role: 'controller' },
        { fingerprint: 'OLD:01' },
      ] as any);
      annexClient.forgetAllSatellites();

      expect(annexClient.getSatellites()).toHaveLength(0);
      expect(annexClient.getDiscoveredServices()).toHaveLength(0);
      // Devices that control this machine are left alone; they're managed in Annex settings.
      expect(vi.mocked(annexPeers.removePeer).mock.calls.map(([fp]) => fp)).toEqual(['PP:QQ:RR:SS', 'OLD:01']);
      expect(annexPeers.removeAllPeers).not.toHaveBeenCalled();
    });
  });

  // ---- protocol version rejection ----

  describe('snapshot protocol version validation', () => {
    it.each([
      [99, undefined, 'incompatible-local', 'snapshot'],
      [undefined, { min: 3, max: 4 }, 'incompatible-local', 'snapshot:incompatible'],
      [1, undefined, 'incompatible-remote'],
      [3, { min: 2, max: 3 }, 'incompatible'],
      [2, { min: 3, max: 3 }, 'incompatible-local'],
      [2, null, 'incompatible'],
    ])('rejects invalid selected version %s / %j and closes its socket', async (version, range, problem, type) => {
      const { WebSocket: WsMock } = await import('ws');
      const FINGERPRINT = 'PROT:V1:MISMATCH';
      let messageHandler: ((data: any) => void) | null = null;

      mockHttpGetIdentity({
        fingerprint: FINGERPRINT,
        alias: 'Protocol Mismatch',
        icon: 'server',
        color: 'green',
        publicKey: 'protocol-mismatch-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: FINGERPRINT,
        alias: 'Protocol Mismatch',
        icon: 'server',
        color: 'green',
        publicKey: 'protocol-mismatch-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') setTimeout(cb, 0);
          if (event === 'message') messageHandler = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await new Promise((resolve) => setTimeout(resolve, 0));

      const accepted: Record<string, unknown> = {
        projects: [],
        agents: {},
        quickAgents: {},
        theme: null,
        orchestrators: null,
        pendingPermissions: [],
        lastSeq: 7,
        protocolVersion: 2,
        agentRunStateVersion: 1,
      };
      // Optional fields keep shape 2 admissible. A shape-2 consumer that only
      // knows the old enum still sees Needs you when it ignores terminalPrompt.
      accepted.agentsMeta = { a: { detailedStatus: {
        state: 'needs_permission', message: 'Sign in required in terminal', timestamp: 1,
        terminalPrompt: { state: 'waiting_input', kind: 'login', label: 'Sign in required in terminal' },
      } } };
      messageHandler!(JSON.stringify({ type: 'snapshot', payload: accepted }));
      expect(annexClient.getSatellite(FINGERPRINT)?.snapshot).toMatchObject({ agentRunStateVersion: 1 });
      expect((annexClient.getSatellite(FINGERPRINT)?.snapshot?.agentsMeta as any).a.detailedStatus.state).toBe('needs_permission');
      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX_CLIENT.SATELLITE_EVENT,
        expect.objectContaining({ type: 'snapshot', payload: expect.objectContaining({ agentRunStateVersion: 1 }) }));

      const mismatched = {
        ...accepted,
        lastSeq: 8,
        protocolVersion: version,
        ...(range !== undefined && { snapshotVersions: range }),
      };
      messageHandler!(JSON.stringify({ type: type ?? 'snapshot', payload: type === 'snapshot:incompatible' ? range : mismatched }));

      const sat = annexClient.getSatellites().find((s) => s.id === FINGERPRINT);
      expect(sat?.snapshot?.lastSeq).toBe(7);
      expect(sat?.state).toBe('disconnected');
      expect(sat?.problem?.code).toBe(problem);
      expect(vi.mocked(WsMock).mock.results.at(-1)!.value.terminate).toHaveBeenCalledOnce();
      expect(vi.mocked(WsMock).mock.calls.at(-1)![0]).toContain('snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review');
      // Frames queued on the retired socket cannot revive the cached snapshot.
      messageHandler!(JSON.stringify({ type: 'snapshot', payload: { ...accepted, lastSeq: 99 } }));
      expect(annexClient.getSatellite(FINGERPRINT)?.snapshot?.lastSeq).toBe(7);
    });
  });

  it('retains pinned update recovery after disjoint snapshots without admitting ordinary commands or unrelated approvals', async () => {
    const fingerprint = 'RECOVERY:HOST';
    annexClient.startClient();
    vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint, alias: 'Host', publicKey: 'key', role: 'satellite', pairedAt: '', lastSeen: '' } as never);
    annexClient._addConnectedSatelliteForTesting(fingerprint);
    annexClient._receiveSatelliteMessageForTesting(fingerprint, { type: 'snapshot:incompatible', payload: { min: 99, max: 99 } });
    expect(annexClient.getSatellite(fingerprint)?.state).toBe('disconnected');
    const posts: Record<string, unknown>[] = [];
    const state = { version: 1, epoch: 'recovery-epoch', machine: { fingerprint, name: 'Host' }, snapshotVersions: { min: 99, max: 99 },
      update: { state: 'ready', currentVersion: '1', availableVersion: '2', downloadProgress: 100, reason: null, request: null },
      approval: { requestId: 'update-only', version: '2', workingAgents: [], expiresAt: '2099-01-01', answers: ['allow_once', 'decline'] } };
    vi.mocked(https.request).mockImplementation(((url: string, options: { method: string }, cb: (res: unknown) => void) => {
      const req = new EventEmitter() as any;
      let body = '';
      req.write = (chunk: string) => { body += chunk; };
      req.destroy = vi.fn();
      req.end = () => {
        if (options.method === 'POST') posts.push(JSON.parse(body));
        const res = new EventEmitter() as any;
        res.statusCode = 200; res.headers = {};
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(options.method === 'GET' ? state : { status: 'completed' })));
        res.emit('end');
      };
      return req;
    }) as never);
    expect(await annexClient.requestUpdateRecovery(fingerprint)).toMatchObject({ snapshotVersions: { min: 99, max: 99 } });
    await annexClient.requestUpdateRecovery(fingerprint, { kind: 'request' });
    await annexClient.requestUpdateRecovery(fingerprint, { kind: 'answer', requestId: 'update-only', choice: 'allow_once', updateMode: 'when_idle' });
    expect(posts.map((p) => p.type)).toEqual(['app.update.request', 'grant.answer']);
    expect(posts[1]).toMatchObject({ requestId: 'update-only', updateMode: 'when_idle' });
    await expect(annexClient.requestUpdateRecovery(fingerprint, { kind: 'answer', requestId: 'other-grant', choice: 'decline' })).rejects.toThrow('expired or changed');
    await expect(annexClient.postToMachine(fingerprint, '/api/v1/mobile/commands', { type: 'agent.start' })).rejects.toThrow('not connected');
    expect(posts).toHaveLength(2);
    annexClient.connect(fingerprint);
    expect(annexClient.getSatellite(fingerprint)?.state).toBe('connecting');
    expect(await annexClient.requestUpdateRecovery(fingerprint)).toMatchObject({ epoch: 'recovery-epoch' });
    await expect(annexClient.postToMachine(fingerprint, '/api/v1/mobile/commands', { type: 'agent.start' })).rejects.toThrow('not connected');
    // Malformed pinned-host responses must never reach the renderer or authorize an answer.
    Object.assign(state, { snapshotVersions: null });
    await expect(annexClient.requestUpdateRecovery(fingerprint, { kind: 'answer', requestId: 'update-only', choice: 'decline' })).rejects.toThrow('Invalid host update recovery response');
    expect(posts).toHaveLength(2);
    vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
    await expect(annexClient.requestUpdateRecovery(fingerprint)).rejects.toThrow();
  });

  it.each(['lost restart read', 'http refusal', 'non-JSON receipt'])('reports a confirmed restart honestly and handles %s', async (scenario) => {
    const fingerprint = 'RECOVERY:RESULT';
    annexClient.startClient();
    vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint, alias: 'Host', publicKey: 'key', role: 'satellite', pairedAt: '', lastSeen: '' } as never);
    annexClient._addConnectedSatelliteForTesting(fingerprint);
    annexClient._receiveSatelliteMessageForTesting(fingerprint, { type: 'snapshot:incompatible', payload: { min: 99, max: 99 } });
    const state = { version: 1, epoch: 'epoch', machine: { fingerprint, name: 'Host' }, snapshotVersions: { min: 99, max: 99 },
      update: { state: 'ready', currentVersion: '1', availableVersion: '2', downloadProgress: 100, reason: null, request: null },
      approval: { requestId: 'update', version: '2', workingAgents: [], expiresAt: '2099-01-01', answers: ['allow_once'] } };
    let reads = 0;
    const posts: Record<string, unknown>[] = [];
    vi.mocked(https.request).mockImplementation(((_url: string, options: { method: string }, cb: (res: unknown) => void) => {
      const req = new EventEmitter() as any;
      let body = '';
      req.write = (chunk: string) => { body += chunk; }; req.destroy = vi.fn();
      req.end = () => {
        const post = options.method === 'POST';
        if (post) posts.push(JSON.parse(body)); else reads++;
        const res = new EventEmitter() as any;
        res.statusCode = post && scenario === 'http refusal' ? 403 : !post && reads > 1 ? 503 : 200;
        res.headers = {};
        cb(res);
        res.emit('data', Buffer.from(post ? scenario === 'lost restart read' ? JSON.stringify({ status: 'completed' }) : '<html>Unavailable</html>' : JSON.stringify(state)));
        res.emit('end');
      };
      return req;
    }) as never);
    const outcome = annexClient.requestUpdateRecovery(fingerprint, { kind: 'answer', requestId: 'update', choice: 'allow_once', updateMode: 'now' });
    if (scenario === 'lost restart read') {
      expect(await outcome).toMatchObject({ approval: null, update: { reason: 'Update approved; host is restarting.', request: { requestId: 'update', state: 'restarting' } } });
      expect(reads).toBe(2);
    } else {
      await expect(outcome).rejects.toThrow(scenario === 'http refusal' ? 'refused update access' : 'unreadable update response');
      expect(reads).toBe(1);
    }
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ type: 'grant.answer', requestId: 'update', updateMode: 'now' });
  });

  // ---- mTLS reconnection ----

  describe('snapshot order', () => {
    const FINGERPRINT = 'SNAP:ORDER';
    const snapshot = (lastSeq: number, name: string, extra: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ type: 'snapshot', payload: {
      protocolVersion: 2, projects: [{ id: name }], agents: {}, quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq, ...extra,
    } }));

    it('drops an older snapshot on one connection, but always takes a new connection\'s first', async () => {
      const { WebSocket: WsMock } = await import('ws');
      let messageHandler: ((data: any) => void) | null = null;
      mockHttpGetIdentity({ fingerprint: FINGERPRINT, alias: 'Order', icon: 'server', color: 'green', publicKey: 'order-key' });
      vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FINGERPRINT, alias: 'Order', icon: 'server', color: 'green', publicKey: 'order-key', pairedAt: '2024-01-01', lastSeen: '2024-01-01' });
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') setTimeout(cb, 0);
          if (event === 'message') messageHandler = cb;
          return this;
        });
        this.send = vi.fn(); this.ping = vi.fn(); this.close = vi.fn(); this.terminate = vi.fn(); this.removeListener = vi.fn();
        return this;
      });
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.waitFor(() => expect(messageHandler).not.toBeNull());
      await vi.waitFor(() => expect(annexClient.isMachineConnected(FINGERPRINT)).toBe(true));
      const shown = () => (annexClient.getSatellite(FINGERPRINT)!.snapshot!.projects[0] as { id: string }).id;

      messageHandler!(snapshot(100, 'first', { snapshotVersions: { min: 2, max: 3 } }));
      expect(shown()).toBe('first');
      messageHandler!(snapshot(50, 'stale', { snapshotVersions: { min: 2, max: 3 } }));
      expect(shown()).toBe('first');

      // The satellite restarted, so its seq began again.
      const before = messageHandler;
      annexClient.disconnect(FINGERPRINT);
      annexClient.connect(FINGERPRINT);
      await vi.waitFor(() => expect(messageHandler).not.toBe(before));
      await vi.waitFor(() => expect(annexClient.isMachineConnected(FINGERPRINT)).toBe(true));
      messageHandler!(snapshot(0, 'after restart'));
      expect(shown()).toBe('after restart');

      const { appLog } = await import('./log-service');
      vi.mocked(appLog).mockClear();
      const grantRequests = [{ requestId: 'grant-receipt', arguments: 'PRIVATE arguments', reason: 'PRIVATE reason' }];
      messageHandler!(snapshot(1, 'with approval', { grantRequests }));
      messageHandler!(snapshot(2, 'same approval', { grantRequests }));
      messageHandler!(snapshot(3, 'resolved approval'));
      const diagnostics = vi.mocked(appLog).mock.calls.filter((call) => call[2].startsWith('Remote approval'));
      expect(diagnostics).toEqual([
        ['core:annex', 'info', 'Remote approval received', { meta: { machine: FINGERPRINT, requestId: 'grant-receipt', source: 'snapshot' } }],
        ['core:annex', 'info', 'Remote approval resolved', { meta: { machine: FINGERPRINT, requestId: 'grant-receipt', source: 'snapshot' } }],
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE');
      messageHandler!(Buffer.from(JSON.stringify({ type: 'grant_request:resolved', payload: { requestIds: ['grant-receipt'], reason: 'PRIVATE reason' } })));
      expect(appLog).toHaveBeenLastCalledWith('core:annex', 'info', 'Remote approval resolved', {
        meta: { machine: FINGERPRINT, source: 'event', count: 1 },
      });
    });
  });

  describe('a satellite that cannot build a snapshot', () => {
    const FINGERPRINT = 'SNAP:FAILED';
    const frame = (value: object) => Buffer.from(JSON.stringify(value));
    const snapshot: { type: string; payload: Record<string, unknown> } = { type: 'snapshot', payload: { protocolVersion: 2, projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq: 1 } };

    async function connected() {
      const { WebSocket: WsMock } = await import('ws');
      let messageHandler: ((data: any) => void) | null = null;
      mockHttpGetIdentity({ fingerprint: FINGERPRINT, alias: 'Failed', icon: 'server', color: 'green', publicKey: 'failed-key' });
      vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FINGERPRINT, alias: 'Failed', icon: 'server', color: 'green', publicKey: 'failed-key', pairedAt: '2024-01-01', lastSeen: '2024-01-01' });
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') setTimeout(cb, 0);
          if (event === 'message') messageHandler = cb;
          return this;
        });
        this.send = vi.fn(); this.ping = vi.fn(); this.close = vi.fn(); this.terminate = vi.fn(); this.removeListener = vi.fn();
        return this;
      });
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.waitFor(() => expect(messageHandler).not.toBeNull());
      return () => messageHandler!;
    }
    const sat = () => annexClient.getSatellite(FINGERPRINT)!;

    it('says so until a snapshot arrives, and stays connected', async () => {
      const handler = await connected();
      await vi.waitFor(() => expect(sat().state).toBe('connected'));
      handler()(frame({ type: 'error', payload: { message: 'snapshot_failed' } }));
      expect(sat().snapshotUnavailable).toBe(true);
      expect(sat().state).toBe('connected');

      handler()(frame(snapshot));
      expect(sat().snapshotUnavailable).toBeUndefined();
    });

    it('is not set by any other error', async () => {
      const handler = await connected();
      handler()(frame({ type: 'error', payload: { message: 'project_not_found' } }));
      expect(sat().snapshotUnavailable).toBeUndefined();
    });

    it('starts clear on a new connection', async () => {
      const handler = await connected();
      await vi.waitFor(() => expect(sat().state).toBe('connected'));
      handler()(frame({ type: 'error', payload: { message: 'snapshot_failed' } }));
      annexClient.disconnect(FINGERPRINT);
      annexClient.connect(FINGERPRINT);
      expect(sat().snapshotUnavailable).toBeUndefined();
    });
  });

  describe('canvases a satellite left out of its snapshot', () => {
    const FINGERPRINT = 'CANVAS:OMITTED';
    const STATE: { canvases: Array<{ id: string; name: string; views: unknown[] }>; activeCanvasId: string } =
      { canvases: [{ id: 'canvas_1', name: 'Main', views: [] }], activeCanvasId: 'canvas_1' };
    let send: (frame: object) => void;
    let routes: Record<string, { status: number; body: unknown }>;

    async function connectedSatellite() {
      const { WebSocket: WsMock } = await import('ws');
      let messageHandler: ((data: any) => void) | null = null;
      mockHttpGetIdentity({ fingerprint: FINGERPRINT, alias: 'Canvas', icon: 'server', color: 'green', publicKey: 'canvas-key' });
      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: FINGERPRINT, alias: 'Canvas', icon: 'server', color: 'green', publicKey: 'canvas-key', pairedAt: '2024-01-01', lastSeen: '2024-01-01',
      });
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') setTimeout(cb, 0);
          if (event === 'message') messageHandler = cb;
          return this;
        });
        this.send = vi.fn(); this.ping = vi.fn(); this.close = vi.fn(); this.terminate = vi.fn(); this.removeListener = vi.fn();
        return this;
      });
      vi.mocked(https.request).mockImplementation(((url: string, _options: unknown, cb: (res: unknown) => void) => {
        const { status, body } = routes[new URL(url).pathname] ?? { status: 404, body: {} };
        const req = new EventEmitter() as any;
        req.write = vi.fn();
        req.destroy = vi.fn();
        req.end = () => {
          const res = new EventEmitter() as any;
          res.statusCode = status;
          cb(res);
          res.emit('data', Buffer.from(JSON.stringify(body)));
          res.emit('end');
        };
        return req;
      }) as never);
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.waitFor(() => expect(messageHandler).not.toBeNull());
      send = (frame) => messageHandler!(Buffer.from(JSON.stringify(frame)));
      await vi.waitFor(() => expect(annexClient.getSatellites()[0]?.state).toBe('connected'));
    }

    const truncated = (lastSeq: number): { type: string; payload: { projects: Array<{ id: string }> } & Record<string, unknown> } => ({
      type: 'snapshot',
      payload: {
        protocolVersion: 2, projects: [{ id: 'proj_1' }], agents: {}, quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq,
        snapshotTruncated: { version: 1, reason: 'frame_limit', omitted: ['canvasState', 'appCanvasState'], bytes: 9_000_000 },
      },
    });
    const snapshotEvents = () => vi.mocked(broadcastToAllWindows).mock.calls
      .filter(([channel, event]) => channel === IPC.ANNEX_CLIENT.SATELLITE_EVENT && (event as { type: string }).type === 'snapshot')
      .map(([, event]) => (event as { payload: any }).payload);
    const requested = () => vi.mocked(https.request).mock.calls.map(([url]) => new URL(url as string).pathname);

    beforeEach(() => {
      vi.mocked(https.request).mockClear();
      routes = {
        '/api/v1/mobile/canvas/proj_1': { status: 200, body: { projectId: 'proj_1', state: STATE } },
        '/api/v1/mobile/canvas': { status: 200, body: { state: { ...STATE, activeCanvasId: 'app' } } },
      };
    });

    it('a controller connecting fresh still gets them, through the routes, as a snapshot', async () => {
      await connectedSatellite();
      send(truncated(5));

      await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState).toEqual({ proj_1: STATE }));
      expect(snapshotEvents().at(-1).appCanvasState.activeCanvasId).toBe('app');
      expect(annexClient.getSatellites().find((s) => s.fingerprint === FINGERPRINT)?.snapshot).toMatchObject({ canvasState: { proj_1: STATE } });
    });

    it('fetches once per connection, and keeps them through later truncated snapshots', async () => {
      await connectedSatellite();
      send(truncated(5));
      await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState).toBeDefined());
      const fetches = requested().length;

      send(truncated(6));
      await new Promise((r) => setTimeout(r, 10));

      expect(requested()).toHaveLength(fetches);
      expect(snapshotEvents().at(-1).lastSeq).toBe(6);
      expect(snapshotEvents().at(-1).canvasState).toEqual({ proj_1: STATE });
    });

    it('does not fetch when nothing was left out', async () => {
      await connectedSatellite();
      send({ type: 'snapshot', payload: { ...truncated(5).payload, snapshotTruncated: undefined, canvasState: { proj_1: STATE }, appCanvasState: null } });
      await new Promise((r) => setTimeout(r, 10));
      expect(requested()).toEqual([]);
      expect(snapshotEvents().at(-1).canvasState).toEqual({ proj_1: STATE });
    });

    it('stays connected if a satellite can not serve them, and tries on the next snapshot', async () => {
      routes = {};
      await connectedSatellite();
      const { appLog } = await import('./log-service');
      vi.mocked(appLog).mockClear();
      send(truncated(5));
      await vi.waitFor(() => expect(requested().length).toBeGreaterThan(0));
      // This warning follows clearing the failed fetch's in-flight state, before it returns.
      await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith(
        'core:annex', 'warn', 'Could not fetch canvases a satellite left out of its snapshot', expect.any(Object),
      ));
      expect(requested()).toEqual(['/api/v1/mobile/canvas/proj_1']);
      expect(annexClient.getSatellites().find((s) => s.fingerprint === FINGERPRINT)?.state).toBe('connected');

      routes = { '/api/v1/mobile/canvas/proj_1': { status: 200, body: { state: STATE } }, '/api/v1/mobile/canvas': { status: 200, body: { state: null } } };
      send(truncated(6));
      await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState).toEqual({ proj_1: STATE }));
      expect(requested()).toEqual(['/api/v1/mobile/canvas/proj_1', '/api/v1/mobile/canvas/proj_1', '/api/v1/mobile/canvas']);
    });

    describe('with a canvas changed after it was known', () => {
      const edit = (name: string): { type: string; payload: { projectId: string; state: Record<string, unknown> } } => ({
        type: 'canvas:state',
        payload: { projectId: 'proj_1', state: { canvasId: 'canvas_1', name, views: [{ id: 'v' }], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 1, zoomedViewId: null, allCanvasTabs: [{ id: 'canvas_1', name }], activeCanvasId: 'canvas_1' } },
      });
      const canvasNames = (payload: any) => payload.canvasState.proj_1.canvases.map((c: { name: string }) => c.name);

      it('a later truncated snapshot does not put the old canvas back', async () => {
        await connectedSatellite();
        send(truncated(5));
        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState).toBeDefined());

        send(edit('Edited'));
        send(truncated(6));

        expect(canvasNames(snapshotEvents().at(-1))).toEqual(['Edited']);
        expect(canvasNames(annexClient.getSatellite(FINGERPRINT)!.snapshot)).toEqual(['Edited']);
      });

      it('keeps the other canvases and wires when one changes', async () => {
        const other = { id: 'canvas_2', name: 'Other', views: [{ id: 'kept' }] };
        const wireDefinitions = [{ agentId: 'a', targetId: 'b' }];
        routes['/api/v1/mobile/canvas/proj_1'] = { status: 200, body: { state: { canvases: [{ id: 'canvas_1', name: 'Main' }, other], activeCanvasId: 'canvas_1', wireDefinitions } } };
        await connectedSatellite();
        send(truncated(5));
        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState).toBeDefined());

        send({ type: 'canvas:state', payload: { projectId: 'proj_1', state: { canvasId: 'canvas_1', name: 'Edited', views: [], viewport: {}, nextZIndex: 0, zoomedViewId: null } } });
        send(truncated(6));

        const state = snapshotEvents().at(-1).canvasState.proj_1;
        expect(state.canvases).toHaveLength(2);
        expect(state.canvases[0].name).toBe('Edited');
        expect(state.canvases[1]).toEqual(other);
        expect(state.wireDefinitions).toEqual(wireDefinitions);
      });

      it('keeps a change made while the fetch was running', async () => {
        await connectedSatellite();
        send(truncated(5));
        send(edit('During'));
        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState).toBeDefined());
        expect(canvasNames(snapshotEvents().at(-1))).toEqual(['During']);
      });

      it('updates a full snapshot too, and app canvases by scope', async () => {
        await connectedSatellite();
        send({ type: 'snapshot', payload: { ...truncated(5).payload, snapshotTruncated: undefined, canvasState: { proj_1: STATE }, appCanvasState: STATE } });
        send(edit('Edited'));
        send({ type: 'canvas:state', payload: { projectId: null, scope: 'global', state: { ...edit('App').payload.state } } });
        const kept = annexClient.getSatellite(FINGERPRINT)!.snapshot as any;
        expect(canvasNames(kept)).toEqual(['Edited']);
        expect(kept.appCanvasState.canvases[0].name).toBe('App');
      });

      it('does not make up a whole project from one canvas it knows nothing else about', async () => {
        await connectedSatellite();
        send({ type: 'snapshot', payload: { ...truncated(5).payload, snapshotTruncated: undefined, canvasState: {} } });
        send(edit('Lonely'));
        expect((annexClient.getSatellite(FINGERPRINT)!.snapshot as any).canvasState).toEqual({});
        expect(vi.mocked(broadcastToAllWindows).mock.calls.some(([, e]) => (e as { type?: string })?.type === 'canvas:state')).toBe(true);
      });
    });

    describe('with a project that appears after the fetch', () => {
      const NEW_ROUTE = '/api/v1/mobile/canvas/proj_new';
      const NEW_STATE: typeof STATE = { canvases: [{ id: 'new_canvas', name: 'New', views: [] }], activeCanvasId: 'new_canvas' };
      const withNew = (lastSeq: number) => {
        const frame = truncated(lastSeq);
        return { ...frame, payload: { ...frame.payload, projects: [{ id: 'proj_1' }, { id: 'proj_new' }] } };
      };
      const fetched = async () => {
        await connectedSatellite();
        send(truncated(5));
        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState).toBeDefined());
        vi.mocked(https.request).mockClear();
      };

      beforeEach(() => { routes[NEW_ROUTE] = { status: 200, body: { projectId: 'proj_new', state: NEW_STATE } }; });

      it('fetches only that project, and sends it on as a snapshot', async () => {
        await fetched();
        send(withNew(6));

        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState.proj_new).toEqual(NEW_STATE));
        expect(snapshotEvents().at(-1).canvasState.proj_1).toEqual(STATE);
        expect(requested()).toEqual([NEW_ROUTE]);
      });

      it('asks once, however many truncated snapshots follow, even when it has no canvases', async () => {
        routes[NEW_ROUTE] = { status: 200, body: { projectId: 'proj_new', state: null } };
        await fetched();
        for (let seq = 6; seq < 12; seq++) send(withNew(seq));
        await new Promise((r) => setTimeout(r, 20));
        send(withNew(12));
        await new Promise((r) => setTimeout(r, 20));

        expect(requested()).toEqual([NEW_ROUTE]);
      });

      it('fetches each of several, one at a time, including one that appears during the first', async () => {
        routes['/api/v1/mobile/canvas/proj_other'] = { status: 200, body: { state: STATE } };
        await fetched();
        send(withNew(6));
        const frame = withNew(7);
        send({ ...frame, payload: { ...frame.payload, projects: [...frame.payload.projects, { id: 'proj_other' }] } });

        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState.proj_other).toEqual(STATE));
        expect(snapshotEvents().at(-1).canvasState.proj_new).toEqual(NEW_STATE);
        expect(requested()).toEqual([NEW_ROUTE, '/api/v1/mobile/canvas/proj_other']);
      });

      it('picks up one that appeared while the first fetch was running', async () => {
        await connectedSatellite();
        send(truncated(5));
        send(withNew(6));

        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState?.proj_new).toEqual(NEW_STATE));
        expect(snapshotEvents().at(-1).canvasState.proj_1).toEqual(STATE);
        expect(requested().filter((path) => path === NEW_ROUTE)).toHaveLength(1);
      });

      it('tries again on the next snapshot if the fetch fails, one request each time', async () => {
        routes[NEW_ROUTE] = { status: 500, body: {} };
        await fetched();
        const { appLog } = await import('./log-service');
        vi.mocked(appLog).mockClear();
        send(withNew(6));
        await vi.waitFor(() => expect(requested()).toEqual([NEW_ROUTE]));
        // The failure warning and finally cleanup finish in the same turn, before a retry can start.
        await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith(
          'core:annex', 'warn', 'Could not fetch canvases for a new project on a satellite', expect.any(Object),
        ));
        expect(requested()).toEqual([NEW_ROUTE]);

        routes[NEW_ROUTE] = { status: 200, body: { state: NEW_STATE } };
        send(withNew(7));
        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState.proj_new).toEqual(NEW_STATE));
        expect(requested()).toEqual([NEW_ROUTE, NEW_ROUTE]);
      });

      it('keeps a change made to it during its fetch', async () => {
        await fetched();
        send(withNew(6));
        send({ type: 'canvas:state', payload: { projectId: 'proj_new', state: { canvasId: 'new_canvas', name: 'During', views: [], viewport: {}, nextZIndex: 0, zoomedViewId: null } } });

        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState.proj_new).toBeDefined());
        expect(snapshotEvents().at(-1).canvasState.proj_new.canvases[0].name).toBe('During');
      });

      it('does not fetch one a snapshot already gave it', async () => {
        await fetched();
        const frame = withNew(6);
        send({ type: 'snapshot', payload: { ...frame.payload, snapshotTruncated: undefined, canvasState: { proj_1: STATE, proj_new: NEW_STATE } } });
        send(withNew(7));
        await new Promise((r) => setTimeout(r, 20));

        expect(requested()).toEqual([]);
        expect(snapshotEvents().at(-1).canvasState.proj_new).toEqual(NEW_STATE);
      });
    });

    describe('with a canvas too large for a frame', () => {
      const full = (): { type: string; payload: Record<string, unknown> } => ({ type: 'snapshot', payload: { ...truncated(5).payload, snapshotTruncated: undefined, canvasState: { proj_1: STATE }, appCanvasState: STATE } });
      const marker = { type: 'canvas:state', payload: { projectId: 'proj_1', stateOmitted: { version: 1, reason: 'frame_limit', bytes: 9_000_000 } } };
      const edit = (name: string): { type: string; payload: Record<string, unknown> } => ({ type: 'canvas:state', payload: { projectId: 'proj_1', state: { canvasId: 'canvas_1', name, views: [], viewport: {}, nextZIndex: 0, zoomedViewId: null } } });
      const big = (name: string) => ({ canvases: [{ id: 'canvas_1', name }], activeCanvasId: 'canvas_1' });
      const held = () => {
        const release: Array<() => void> = [];
        vi.mocked(https.request).mockImplementation(((url: string, _options: unknown, cb: (res: unknown) => void) => {
          const { status, body } = routes[new URL(url).pathname] ?? { status: 404, body: {} };
          const req = new EventEmitter() as any;
          req.write = vi.fn();
          req.destroy = vi.fn();
          req.end = () => release.push(() => {
            const res = new EventEmitter() as any;
            res.statusCode = status;
            cb(res);
            res.emit('data', Buffer.from(JSON.stringify(body)));
            res.emit('end');
          });
          return req;
        }) as never);
        return release;
      };

      it('fetches that one project, and sends it on as a snapshot', async () => {
        await connectedSatellite();
        send(full());
        routes['/api/v1/mobile/canvas/proj_1'] = { status: 200, body: { state: big('Fetched') } };
        send(marker);
        await vi.waitFor(() => expect(snapshotEvents().at(-1).canvasState.proj_1.canvases[0].name).toBe('Fetched'));
        expect(requested()).toEqual(['/api/v1/mobile/canvas/proj_1']);
        expect(vi.mocked(broadcastToAllWindows).mock.calls.some(([, e]) => (e as any)?.type === 'canvas:state' && (e as any)?.payload?.stateOmitted)).toBe(false);
      });

      it('fetches the app\'s for a global one', async () => {
        await connectedSatellite();
        send(full());
        routes['/api/v1/mobile/canvas'] = { status: 200, body: { state: big('App') } };
        send({ type: 'canvas:state', payload: { projectId: null, scope: 'global', stateOmitted: { version: 1, bytes: 1 } } });
        await vi.waitFor(() => expect(snapshotEvents().at(-1).appCanvasState.canvases[0].name).toBe('App'));
      });

      it('keeps a change made during the fetch on top of what it returns', async () => {
        await connectedSatellite();
        send(full());
        routes['/api/v1/mobile/canvas/proj_1'] = { status: 200, body: { state: big('Fetched') } };
        const release = held();
        send(marker);
        send(edit('During'));
        await vi.waitFor(() => expect(release.length).toBe(1));
        release[0]();
        await vi.waitFor(() => expect(snapshotEvents().at(-1).canvasState.proj_1.canvases[0].name).toBe('During'));
      });

      it('fetches once more for a marker during a fetch, not once each', async () => {
        await connectedSatellite();
        send(full());
        routes['/api/v1/mobile/canvas/proj_1'] = { status: 200, body: { state: big('First') } };
        const release = held();
        send(marker);
        send(marker);
        send(marker);
        await vi.waitFor(() => expect(release.length).toBe(1));
        routes['/api/v1/mobile/canvas/proj_1'] = { status: 200, body: { state: big('Second') } };
        release[0]();
        await vi.waitFor(() => expect(release.length).toBe(2));
        release[1]();
        await vi.waitFor(() => expect(snapshotEvents().at(-1).canvasState.proj_1.canvases[0].name).toBe('Second'));
        expect(release).toHaveLength(2);
      });

      it('does not put a fetch over a full snapshot that came meanwhile', async () => {
        await connectedSatellite();
        send(full());
        routes['/api/v1/mobile/canvas/proj_1'] = { status: 200, body: { state: big('Older') } };
        const release = held();
        send(marker);
        await vi.waitFor(() => expect(release.length).toBe(1));
        send({ type: 'snapshot', payload: { ...full().payload, lastSeq: 6, canvasState: { proj_1: big('Newer') } } });
        release[0]();
        await new Promise((r) => setTimeout(r, 20));
        expect(snapshotEvents().at(-1).canvasState.proj_1.canvases[0].name).toBe('Newer');
      });

      it('keeps what it has and stays connected when the fetch fails, and tries on the next marker', async () => {
        await connectedSatellite();
        send(full());
        routes = {};
        send(marker);
        await vi.waitFor(() => expect(requested().length).toBeGreaterThan(0));
        await new Promise((r) => setTimeout(r, 10));
        const satellite = annexClient.getSatellites().find((s) => s.fingerprint === FINGERPRINT);
        expect(satellite?.state).toBe('connected');
        expect((satellite?.snapshot as any).canvasState).toEqual({ proj_1: STATE });

        routes = { '/api/v1/mobile/canvas/proj_1': { status: 200, body: { state: big('Later') } } };
        send(marker);
        await vi.waitFor(() => expect(snapshotEvents().at(-1).canvasState.proj_1.canvases[0].name).toBe('Later'));
      });

      it('fetches again after the first fetch, if a marker came during it', async () => {
        await connectedSatellite();
        const release = held();
        send(truncated(5));
        await vi.waitFor(() => expect(release.length).toBe(1));
        send(marker);
        await vi.waitFor(() => expect(release.length).toBe(2));
        routes['/api/v1/mobile/canvas/proj_1'] = { status: 200, body: { state: big('After') } };
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 5));
          for (const go of release.splice(0)) go();
        }
        await vi.waitFor(() => expect(snapshotEvents().at(-1)?.canvasState?.proj_1?.canvases[0].name).toBe('After'));
      });
    });

    it('does not put an older fetch over a full snapshot that came meanwhile', async () => {
      await connectedSatellite();
      send(truncated(5));
      const newer: typeof STATE = { canvases: [], activeCanvasId: 'newer' };
      send({ type: 'snapshot', payload: { ...truncated(6).payload, snapshotTruncated: undefined, canvasState: { proj_1: newer } } });
      await new Promise((r) => setTimeout(r, 20));
      expect(snapshotEvents().at(-1).canvasState).toEqual({ proj_1: newer });
    });
  });

  describe('a socket a newer connection has replaced', () => {
    const FINGERPRINT = 'OLD:SOCKET';
    type Handlers = Record<string, (...args: any[]) => void>;
    let sockets: Array<{ handlers: Handlers; send: ReturnType<typeof vi.fn> }>;

    /** Connected on a second socket, with the first's disconnect not yet finished. */
    async function replacedSocket() {
      const { WebSocket: WsMock } = await import('ws');
      sockets = [];
      mockHttpGetIdentity({ fingerprint: FINGERPRINT, alias: 'Old', icon: 'server', color: 'green', publicKey: 'old-key' });
      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: FINGERPRINT, alias: 'Old', icon: 'server', color: 'green', publicKey: 'old-key', pairedAt: '2024-01-01', lastSeen: '2024-01-01',
      });
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        const handlers: Handlers = {};
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          handlers[event] = cb;
          if (event === 'open') setTimeout(cb, 0);
          return this;
        });
        this.send = vi.fn(); this.ping = vi.fn(); this.close = vi.fn(); this.terminate = vi.fn(); this.removeListener = vi.fn();
        sockets.push({ handlers, send: this.send });
        return this;
      });
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      const connected = () => vi.waitFor(() => expect(annexClient.getSatellite(FINGERPRINT)?.state).toBe('connected'));
      await connected();
      annexClient.disconnect(FINGERPRINT);
      annexClient.connect(FINGERPRINT);
      await connected();
      expect(sockets).toHaveLength(2);
    }

    const snapshot = (lastSeq: number, name: string) => Buffer.from(JSON.stringify({
      type: 'snapshot',
      payload: { protocolVersion: 2, projects: [{ id: name }], agents: {}, quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq },
    }));

    it('its late close leaves the new connection able to send', async () => {
      await replacedSocket();
      sockets[0].handlers.close();

      expect(annexClient.getSatellite(FINGERPRINT)?.state).toBe('connected');
      expect(annexClient.sendToSatellite(FINGERPRINT, { type: 'probe' })).toEqual({ sent: true });
      expect(sockets[1].send).toHaveBeenCalledTimes(1);
    });

    it('its late error does not bring the new connection down or start another', async () => {
      await replacedSocket();
      sockets[0].handlers.error(new Error('closed before the connection was established'));
      await new Promise((r) => setTimeout(r, 10));

      expect(annexClient.getSatellite(FINGERPRINT)?.state).toBe('connected');
      expect(annexClient.getSatellite(FINGERPRINT)?.lastError).toBeFalsy();
      expect(sockets).toHaveLength(2);
    });

    it('its last frames are not taken as the new connection\'s', async () => {
      await replacedSocket();
      sockets[0].handlers.message(snapshot(5, 'from_old'));
      expect(annexClient.getSatellite(FINGERPRINT)?.snapshot).toBeNull();

      sockets[1].handlers.message(snapshot(1, 'from_new'));
      expect((annexClient.getSatellite(FINGERPRINT)?.snapshot as any).projects).toEqual([{ id: 'from_new' }]);
    });

    it('the current socket closing still reconnects', async () => {
      await replacedSocket();
      sockets[1].handlers.close();
      expect(annexClient.getSatellite(FINGERPRINT)?.state).toBe('disconnected');
    });
  });

  describe('mTLS reconnection', () => {
    it('attempts connection for discovered paired satellite without bearer token', async () => {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      vi.mocked(WsMock).mockClear();
      annexClient.startClient();
      await bonjourFindCallback!(makeService());

      expect(WsMock).toHaveBeenCalled();
      const wsUrl = vi.mocked(WsMock).mock.calls[0][0] as string;
      expect(wsUrl).not.toContain('token=');
      expect(wsUrl).toContain('wss://');
    });

    it('retry works without bearer token', async () => {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());

      annexClient.disconnect('PP:QQ:RR:SS');
      expect(annexClient.getSatellites()[0].state).toBe('disconnected');

      vi.mocked(WsMock).mockClear();
      annexClient.retry('PP:QQ:RR:SS');
      expect(WsMock).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Directional peer role filtering
  // -------------------------------------------------------------------------

  describe('directional peer roles', () => {
    it('does not auto-connect to peers with role "controller"', async () => {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: 'CC:CC:CC:CC',
        alias: 'Controller Machine',
        icon: 'laptop',
        color: 'blue',
        publicKey: 'controller-pub-key',
      });

      // This peer paired with us as a controller (we are their satellite)
      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'CC:CC:CC:CC',
        alias: 'Controller Machine',
        icon: 'laptop',
        color: 'blue',
        publicKey: 'controller-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
        role: 'controller', // This peer controls us, we should NOT connect to it as a satellite
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());

      // Should NOT create a satellite entry or connect
      expect(annexClient.getSatellites()).toHaveLength(0);
      expect(WsMock).not.toHaveBeenCalled();
    });

    it('auto-connects to peers with role "satellite"', async () => {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: 'SS:SS:SS:SS',
        alias: 'Satellite Machine',
        icon: 'server',
        color: 'green',
        publicKey: 'satellite-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'SS:SS:SS:SS',
        alias: 'Satellite Machine',
        icon: 'server',
        color: 'green',
        publicKey: 'satellite-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
        role: 'satellite',
      });

      annexClient.startClient();
      await bonjourFindCallback!(makeService());

      // Should create satellite and attempt connection
      expect(annexClient.getSatellites()).toHaveLength(1);
      expect(WsMock).toHaveBeenCalled();
    });

    it('lists a legacy peer without a role as a satellite that needs pairing again, and never dials it', async () => {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: 'LL:LL:LL:LL',
        alias: 'Legacy Machine',
        icon: 'computer',
        color: 'indigo',
        publicKey: 'legacy-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'LL:LL:LL:LL',
        alias: 'Legacy Machine',
        icon: 'computer',
        color: 'indigo',
        publicKey: 'legacy-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
        // No role field — legacy peer
      });

      // The real rule: an entry with no role (or no pin) needs pairing again.
      const { peerNeedsPairing } = await vi.importActual<typeof import('./annex-peers')>('./annex-peers');
      vi.mocked(annexPeers.peerNeedsPairing).mockImplementation(peerNeedsPairing);
      vi.mocked(WsMock).mockClear();
      annexClient.startClient();
      await bonjourFindCallback!(makeService());

      expect(annexClient.getSatellites()).toHaveLength(1);
      expect(annexClient.getSatellite('LL:LL:LL:LL')).toMatchObject({ needsPairing: true, state: 'disconnected' });
      expect(WsMock).not.toHaveBeenCalled();
    });

  });

  // Settles once this satellite socket's synchronous `open` handler has run.
  // Call it before discovery so the notification can't be missed.
  function nextSatelliteConnection(fingerprint: string): Promise<void> {
    return new Promise((resolve) => {
      const unsubscribe = annexClient.onSatelliteConnected((machine) => {
        if (machine !== fingerprint.toLowerCase()) return;
        unsubscribe();
        resolve();
      });
      // Listeners survive stopClient(), so a timed-out test must not resume on a later connection.
      onTestFinished(unsubscribe);
    });
  }

  // -------------------------------------------------------------------------
  // Bug fix: sendToSatellite returns { sent, error } (1c)
  // -------------------------------------------------------------------------

  describe('sendToSatellite error reporting', () => {
    it('returns { sent: false, error: "not_connected" } when WS is not open', () => {
      // No satellites connected
      const result = annexClient.sendToSatellite('nonexistent', { type: 'test' });
      expect(result).toEqual({ sent: false, error: 'not_connected' });
    });

    it('returns { sent: false, error } when ws.send() throws', async () => {
      const { WebSocket: WsMock } = await import('ws');

      // Set up a paired satellite
      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      // Mock WebSocket instance to have OPEN state but throw on send
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1; // WebSocket.OPEN
        this.socket = makeMockSocket('PP:QQ:RR:SS');
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') setTimeout(cb, 0);
          return this;
        });
        this.send = vi.fn().mockImplementation(() => { throw new Error('connection reset'); });
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      const connected = nextSatelliteConnection('PP:QQ:RR:SS');
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await connected;

      const result = annexClient.sendToSatellite('PP:QQ:RR:SS', { type: 'pty:input', payload: { data: 'test' } });
      expect(result.sent).toBe(false);
      expect(result.error).toContain('send_failed');
      expect(result.error).toContain('connection reset');
    });

    it('returns { sent: true } on successful send (backward-compat truthy check)', async () => {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket('PP:QQ:RR:SS');
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') setTimeout(cb, 0);
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      const connected = nextSatelliteConnection('PP:QQ:RR:SS');
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await connected;

      const result = annexClient.sendToSatellite('PP:QQ:RR:SS', { type: 'test' });
      expect(result.sent).toBe(true);
      expect(result.error).toBeUndefined();
      // Backward compat: truthy check still works
      expect(!!result).toBe(true);
    });

    it('sendRemoteVoiceFrame preserves playbackDrained: true in the wire envelope only when set (#5281)', async () => {
      const { WebSocket: WsMock } = await import('ws');
      const sent: string[] = [];

      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });
      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });
      vi.mocked(WsMock).mockImplementation(function (this: Record<string, unknown>) {
        this.readyState = 1;
        this.socket = makeMockSocket('PP:QQ:RR:SS');
        this.on = vi.fn().mockImplementation((event: string, cb: () => void) => {
          if (event === 'open') setTimeout(cb, 0);
          return this;
        });
        this.send = vi.fn((raw: string) => { sent.push(raw); });
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as never);

      const connected = nextSatelliteConnection('PP:QQ:RR:SS');
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await connected;
      sent.length = 0;

      const sid = `vb_${'a'.repeat(32)}`;
      annexClient.sendRemoteVoiceFrame('PP:QQ:RR:SS', { type: 'voice.heartbeat', sessionId: sid, seq: 1 });
      annexClient.sendRemoteVoiceFrame('PP:QQ:RR:SS', { type: 'voice.heartbeat', sessionId: sid, seq: 2, playbackDrained: true });

      const frames = sent.map((raw) => JSON.parse(raw));
      expect(frames).toEqual([
        { type: 'voice.heartbeat', payload: { type: 'voice.heartbeat', sessionId: sid, seq: 1 } },
        { type: 'voice.heartbeat', payload: { type: 'voice.heartbeat', sessionId: sid, seq: 2, playbackDrained: true } },
      ]);
      expect(Object.keys(frames[0].payload).sort()).toEqual(['seq', 'sessionId', 'type']);
      expect(Object.keys(frames[1].payload).sort()).toEqual(['playbackDrained', 'seq', 'sessionId', 'type']);
    });

    it('adds a traceparent (tc) to agent:spawn and agent:wake only while telemetry is on', async () => {
      const { WebSocket: WsMock } = await import('ws');
      mockHttpGetIdentity({ fingerprint: 'PP:QQ:RR:SS', alias: 'Paired Mac', icon: 'server', color: 'green', publicKey: 'paired-pub-key' });
      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS', alias: 'Paired Mac', icon: 'server', color: 'green',
        publicKey: 'paired-pub-key', pairedAt: '2024-01-01', lastSeen: '2024-01-01',
      });
      const sent: string[] = [];
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket('PP:QQ:RR:SS');
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') setTimeout(cb, 0);
          return this;
        });
        this.send = vi.fn((d: string) => { sent.push(d); });
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);
      const connected = nextSatelliteConnection('PP:QQ:RR:SS');
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await connected;

      const tc = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
      const flows: string[] = [];
      setProducingRuntime({
        level: 'standard',
        flow: (name: string, _o: unknown, fn: () => unknown) => { flows.push(name); return fn(); },
        traceparent: () => tc,
        replaySpan: vi.fn(),
        count: vi.fn(),
      } as unknown as TelemetryRuntime);
      try {
        annexClient.sendToSatellite('PP:QQ:RR:SS', { type: 'agent:spawn', payload: { projectId: 'p', prompt: 'x' } });
        annexClient.sendToSatellite('PP:QQ:RR:SS', { type: 'pty:input', payload: { data: 'y' } });
      } finally {
        setProducingRuntime(null);
      }
      annexClient.sendToSatellite('PP:QQ:RR:SS', { type: 'agent:wake', payload: { agentId: 'a' } });

      const last3 = sent.slice(-3).map((d) => JSON.parse(d));
      expect(last3[0]).toMatchObject({ type: 'agent:spawn', tc });
      expect(last3[1].tc).toBeUndefined();
      expect(last3[2].tc).toBeUndefined();
      expect(flows).toEqual(['clubhouse.annex.remote_spawn']);
    });
  });

  // -------------------------------------------------------------------------
  // Bug fix: malformed JSON from satellite logs warning (1d client)
  // -------------------------------------------------------------------------

  describe('malformed JSON from satellite', () => {
    it.each(['not valid json!!!', '{"type":"annex:stream-scope","payload":{"token":"PRIVATE-TOKEN"', '{"type":"annex:\\u0073tream-scope","payload":{"token":"PRIVATE-TOKEN"'])('logs payload-free warning for malformed satellite frame: %s', async malformed => {
      const { WebSocket: WsMock } = await import('ws');
      const { appLog } = await import('./log-service');

      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      let messageHandler: ((data: any) => void) | null = null;
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket('PP:QQ:RR:SS');
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') setTimeout(cb, 0);
          if (event === 'message') messageHandler = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      const connected = nextSatelliteConnection('PP:QQ:RR:SS');
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await connected;

      vi.mocked(appLog).mockClear();

      // Simulate receiving malformed JSON
      if (messageHandler) {
        messageHandler(Buffer.from(malformed));
      }

      expect(appLog).toHaveBeenCalledWith(
        'core:annex-client', 'warn', 'Malformed JSON from satellite',
        expect.objectContaining({
          meta: expect.objectContaining({
            fingerprint: 'PP:QQ:RR:SS',
            preview: '[malformed satellite frame]',
          }),
        }),
      );
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE-TOKEN');
    });
  });

  // -------------------------------------------------------------------------
  // Bug fix: heartbeat ping failure transitions state (1e)
  // -------------------------------------------------------------------------

  describe('heartbeat ping failure', () => {
    it('pins the heartbeat and pong timeout constants', () => {
      expect(annexClient.HEARTBEAT_INTERVAL_MS).toBe(30_000);
      expect(annexClient.PONG_TIMEOUT_MS).toBe(30_000);
    });

    it('transitions to disconnected and schedules reconnect on ping throw', async () => {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      let openCb: (() => void) | null = null;
      let wsInstance: any = null;

      vi.mocked(WsMock).mockImplementation(function (this: any) {
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- Capture the constructed mock WebSocket so the test can drive its connection callbacks.
        wsInstance = this;
        this.readyState = 1;
        this.socket = makeMockSocket('PP:QQ:RR:SS');
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') openCb = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      // Use fake timers from the start so the heartbeat interval is faked
      vi.useFakeTimers();

      annexClient.startClient();
      // bonjourFindCallback is set synchronously by startClient's Bonjour mock
      await bonjourFindCallback!(makeService());

      // Flush microtasks to let async discovery complete
      await vi.advanceTimersByTimeAsync(0);

      // Trigger open callback to transition to 'connected' and start heartbeat
      expect(openCb).not.toBeNull();
      openCb!();

      // Verify state is now 'connected'
      const stateAfterOpen = annexClient.getSatellites()[0]?.state;
      expect(stateAfterOpen).toBe('connected');

      // Now make ping throw
      wsInstance.ping = vi.fn().mockImplementation(() => { throw new Error('socket closed'); });

      // Advance timers to trigger exactly one heartbeat (30s interval)
      // Don't advance further — reconnect timer (1s) would transition back to 'connecting'
      vi.advanceTimersByTime(30_000);

      const satsAfter = annexClient.getSatellites();
      expect(satsAfter[0].state).toBe('disconnected');
      expect(satsAfter[0].lastError).toMatch(/stopped answering\. Clubhouse is reconnecting/);

      vi.useRealTimers();
    });

    it('keeps last seen at the last confirmed heartbeat of a long-lived connection, written once at disconnect (#3349)', async () => {
      const { WebSocket: WsMock } = await import('ws');
      mockHttpGetIdentity({ fingerprint: 'LL:MM:NN:OO', alias: 'Long Mac', icon: 'server', color: 'green', publicKey: 'long-pub-key' });
      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'LL:MM:NN:OO', alias: 'Long Mac', icon: 'server', color: 'green', publicKey: 'long-pub-key', pairedAt: '2024-01-01', lastSeen: '2024-01-01',
      });
      let openCb: (() => void) | null = null;
      let pongCb: (() => void) | null = null;
      const sockets: any[] = [];
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        sockets.push(this);
        this.readyState = 1;
        this.socket = makeMockSocket('LL:MM:NN:OO');
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') openCb = cb;
          if (event === 'pong') pongCb = cb;
          return this;
        });
        this.send = vi.fn(); this.ping = vi.fn(); this.close = vi.fn(); this.terminate = vi.fn(); this.removeListener = vi.fn();
        return this;
      } as any);
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2026-11-13T08:00:00.000Z'));
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.advanceTimersByTimeAsync(0);
      openCb!();
      vi.mocked(annexPeers.recordLastSeen).mockClear();
      // Three hours of heartbeats, each answered.
      for (let i = 0; i < 360; i++) {
        vi.advanceTimersByTime(30_000);
        pongCb!();
      }
      expect(annexClient.lastConfirmedConnectivity('ll:mm:nn:oo')).toBe('2026-11-13T11:00:00.000Z');
      // A heartbeat costs no disk write.
      expect(annexPeers.recordLastSeen).not.toHaveBeenCalled();
      // Then it stops answering: last seen is the last answered heartbeat, not the open or the timeout.
      sockets[sockets.length - 1].ping = vi.fn().mockImplementation(() => { throw new Error('socket closed'); });
      vi.advanceTimersByTime(30_000);
      expect(annexClient.getSatellites()[0].state).toBe('disconnected');
      expect(annexPeers.recordLastSeen).toHaveBeenCalledExactlyOnceWith('LL:MM:NN:OO', new Date('2026-11-13T11:00:00.000Z'));
      vi.useRealTimers();
    });

    it('bridges a pong timeout to telemetry with no attributes', async () => {
      const { WebSocket: WsMock } = await import('ws');
      const { appLog } = await import('./log-service');

      mockHttpGetIdentity({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
      });
      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'PP:QQ:RR:SS',
        alias: 'Paired Mac',
        icon: 'server',
        color: 'green',
        publicKey: 'paired-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      let openCb: (() => void) | null = null;
      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket('PP:QQ:RR:SS');
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') openCb = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      vi.useFakeTimers();
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.advanceTimersByTimeAsync(0);
      openCb!();
      vi.mocked(appLog).mockClear();

      // One heartbeat ping, then no pong within the timeout.
      vi.advanceTimersByTime(annexClient.HEARTBEAT_INTERVAL_MS + annexClient.PONG_TIMEOUT_MS);

      expect(annexClient.getSatellites()[0].problem?.code).toBe('stopped-answering');
      const call = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'Heartbeat pong timeout — closing connection');
      expect(call?.[3]).toMatchObject({ telemetry: { event: 'clubhouse.annex.heartbeat_timeout' } });
      expect((call?.[3] as { telemetry: { attrs?: unknown } }).telemetry.attrs).toBeUndefined();

      vi.useRealTimers();
    });
  });

  // -------------------------------------------------------------------------
  // LB-AN-001: REST error handlers log warnings instead of swallowing errors
  // -------------------------------------------------------------------------

  describe('LB-AN-001: REST endpoint error logging', () => {
    const FINGERPRINT = 'AA:BB:CC:EE';

    async function connectSatellite() {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: FINGERPRINT,
        alias: 'Rest Satellite',
        icon: 'server',
        color: 'blue',
        publicKey: 'rest-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: FINGERPRINT,
        alias: 'Rest Satellite',
        icon: 'server',
        color: 'blue',
        publicKey: 'rest-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      let openCb: (() => void) | null = null;

      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') openCb = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      vi.useFakeTimers();
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.advanceTimersByTimeAsync(0);
      openCb!();
      vi.useRealTimers();
    }

    /** The bulletin reads use the shared pinned request (#4406): its connection is refused. */
    function mockHttpsGetNetworkError() {
      vi.mocked(https.request).mockImplementation(((_url: any, _opts: any, _cb: any) => {
        const req = Object.assign(new EventEmitter(), {
          setTimeout: vi.fn(), destroy: vi.fn(), write: vi.fn(),
          end: () => { queueMicrotask(() => req.emit('error', new Error('ECONNREFUSED'))); },
        });
        return req;
      }) as any);
    }

    it('requestFileTree exposes failures instead of empty success', async () => {
      await connectSatellite();
      vi.mocked(https.request).mockImplementationOnce(() => { throw new Error('fixture network failure'); });
      await expect(annexClient.requestFileTree(FINGERPRINT, 'proj-1')).rejects.toThrow('fixture network failure');
    });

    it('requestBulletinDigest logs warn on network error', async () => {
      await connectSatellite();
      const { appLog } = await import('./log-service');
      vi.mocked(appLog).mockClear();
      mockHttpsGetNetworkError();

      await annexClient.requestBulletinDigest(FINGERPRINT, 'gp-1');

      expect(appLog).toHaveBeenCalledWith(
        'core:annex-client', 'warn', 'Bulletin digest request failed',
        expect.objectContaining({ meta: expect.objectContaining({ fingerprint: FINGERPRINT }) }),
      );
    });

    it('requestBulletinTopicMessages logs warn on network error', async () => {
      await connectSatellite();
      const { appLog } = await import('./log-service');
      vi.mocked(appLog).mockClear();
      mockHttpsGetNetworkError();

      await annexClient.requestBulletinTopicMessages(FINGERPRINT, 'gp-1', 'progress');

      expect(appLog).toHaveBeenCalledWith(
        'core:annex-client', 'warn', 'Bulletin topic messages request failed',
        expect.objectContaining({ meta: expect.objectContaining({ fingerprint: FINGERPRINT }) }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Per-channel bulletin read state over the annex REST call (#1556)
  // -------------------------------------------------------------------------
  describe('requestBulletinDigest since encoding', () => {
    const ISO = '2026-07-25T10:00:00.000Z';
    const FINGERPRINT = 'AA:BB:CC:FF';

    async function connectSatellite() {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: FINGERPRINT,
        alias: 'Digest Satellite',
        icon: 'server',
        color: 'blue',
        publicKey: 'digest-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: FINGERPRINT,
        alias: 'Digest Satellite',
        icon: 'server',
        color: 'blue',
        publicKey: 'digest-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      let openCb: (() => void) | null = null;

      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') openCb = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      vi.useFakeTimers();
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.advanceTimersByTimeAsync(0);
      openCb!();
      vi.useRealTimers();
    }

    /** Capture the URL the client builds and answer with an empty digest. */
    function captureUrl(): { get: () => string } {
      let captured = '';
      // The digest read uses the shared pinned request (#4406).
      vi.mocked(https.request).mockImplementation(((url: any, _opts: any, cb: any) => {
        captured = String(url);
        const req = Object.assign(new EventEmitter(), {
          setTimeout: vi.fn(), destroy: vi.fn(), write: vi.fn(),
          end: () => {
            const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, resume: vi.fn() });
            cb(res);
            res.emit('data', Buffer.from('[]'));
            res.emit('end');
          },
        });
        return req;
      }) as any);
      return { get: () => captured };
    }

    function queryOf(url: string): URLSearchParams {
      return new URLSearchParams(url.slice(url.indexOf('?') + 1));
    }

    it('sends no cutoff params when since is omitted', async () => {
      await connectSatellite();
      const url = captureUrl();

      await annexClient.requestBulletinDigest(FINGERPRINT, 'gp-1');

      expect(url.get()).not.toContain('?');
    });

    it('sends a single timestamp as `since`', async () => {
      await connectSatellite();
      const url = captureUrl();

      await annexClient.requestBulletinDigest(FINGERPRINT, 'gp-1', ISO);

      expect(queryOf(url.get()).get('since')).toBe(ISO);
    });

    it('sends a per-channel map as JSON in `sinceChannels`, not `since`', async () => {
      await connectSatellite();
      const url = captureUrl();
      const map = { general: ISO, 'inbox-warm-alpaca': '2026-07-25T11:00:00.000Z' };

      await annexClient.requestBulletinDigest(FINGERPRINT, 'gp-1', map);

      const params = queryOf(url.get());
      expect(JSON.parse(params.get('sinceChannels')!)).toEqual(map);
      // Overloading `since` would make an older satellite parse JSON as a date.
      expect(params.get('since')).toBeNull();
    });

    it('omits the cutoff and warns when the map is too large for a URL', async () => {
      await connectSatellite();
      const { appLog } = await import('./log-service');
      vi.mocked(appLog).mockClear();
      const url = captureUrl();
      const huge: Record<string, string> = {};
      for (let i = 0; i < 400; i++) huge[`channel-with-a-long-name-${i}`] = ISO;

      await annexClient.requestBulletinDigest(FINGERPRINT, 'gp-1', huge);

      expect(url.get()).not.toContain('sinceChannels');
      expect(appLog).toHaveBeenCalledWith(
        'core:annex-client', 'warn',
        'Per-channel read map too large for digest request; requesting without a cutoff',
        expect.objectContaining({ meta: expect.objectContaining({ channels: 400 }) }),
      );
    });

    it('sends no params for an empty map', async () => {
      await connectSatellite();
      const url = captureUrl();

      await annexClient.requestBulletinDigest(FINGERPRINT, 'gp-1', {});

      expect(url.get()).not.toContain('?');
    });
  });

  // -------------------------------------------------------------------------
  // Bug fix LB-AN-003: pong timeout clears heartbeat interval before reconnect
  // -------------------------------------------------------------------------

  describe('heartbeat pong timeout clears interval (LB-AN-003)', () => {
    it('calls clearInterval on heartbeat before reconnecting after pong timeout', async () => {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: 'TT:UU:VV:WW',
        alias: 'Pong Test Mac',
        icon: 'server',
        color: 'blue',
        publicKey: 'pong-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: 'TT:UU:VV:WW',
        alias: 'Pong Test Mac',
        icon: 'server',
        color: 'blue',
        publicKey: 'pong-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      let openCb: (() => void) | null = null;

      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket('TT:UU:VV:WW');
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') openCb = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn(); // ping succeeds — pong just never arrives
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      vi.useFakeTimers();

      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.advanceTimersByTimeAsync(0);

      expect(openCb).not.toBeNull();
      openCb!();

      expect(annexClient.getSatellites()[0]?.state).toBe('connected');

      // Wrap clearInterval AFTER connection is established so we only capture
      // the heartbeat-related call, not any setup calls.
      const clearIntervalSpy = vi.fn(globalThis.clearInterval);
      vi.stubGlobal('clearInterval', clearIntervalSpy);
      try {
        // Advance 30s: heartbeat fires, ping sent (no throw), pongTimeout armed
        vi.advanceTimersByTime(30_000);
        expect(annexClient.getSatellites()[0]?.state).toBe('connected');

        // Still connected just before the pong timeout, and gone once it passes (no pong was received).
        vi.advanceTimersByTime(annexClient.PONG_TIMEOUT_MS - 1);
        expect(annexClient.getSatellites()[0]?.state).toBe('connected');
        vi.advanceTimersByTime(1);

        // After pong timeout, the heartbeat interval must have been cleared
        expect(clearIntervalSpy).toHaveBeenCalled();

        const satsAfter = annexClient.getSatellites();
        expect(satsAfter[0].state).toBe('disconnected');
        expect(satsAfter[0].problem?.code).toBe('stopped-answering');
      } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
    });
  });

  // -------------------------------------------------------------------------
  // LB-AN-002: Buffer fetch promise double-resolve prevention
  // -------------------------------------------------------------------------

  describe('LB-AN-002: buffer fetch timeout does not double-resolve promise', () => {
    const FINGERPRINT = 'AN002:AA:BB';

    async function connectAN002() {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: FINGERPRINT,
        alias: 'Timeout Sat',
        icon: 'server',
        color: 'red',
        publicKey: 'timeout-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: FINGERPRINT,
        alias: 'Timeout Sat',
        icon: 'server',
        color: 'red',
        publicKey: 'timeout-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      let openCb: (() => void) | null = null;

      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') openCb = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      vi.useFakeTimers();
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.advanceTimersByTimeAsync(0);
      openCb!();
      vi.useRealTimers();
    }

    it('resolves cleanly when timeout fires and then error fires (req.destroy side-effect)', async () => {
      await connectAN002();

      let timeoutCb: (() => void) | null = null;
      let errorCb: ((err: Error) => void) | null = null;

      vi.mocked(https.request).mockImplementation((_url: any, _opts: any, _cb: any) => {
        const req = {
          on: vi.fn().mockImplementation((event: string, cb: any) => {
            if (event === 'timeout') timeoutCb = cb;
            if (event === 'error') errorCb = cb;
            return req;
          }),
          destroy: vi.fn(),
          write: vi.fn(),
          end: vi.fn(),
        };
        return req as any;
      });

      const bufferPromise = annexClient.requestPtyBuffer(FINGERPRINT, 'agent-1');

      expect(timeoutCb).not.toBeNull();
      expect(errorCb).not.toBeNull();

      // Fire timeout then error (the exact sequence that caused double-resolve before the fix)
      timeoutCb!();
      errorCb!(new Error('destroyed'));

      // Should settle to '' without hanging or rejecting
      await expect(bufferPromise).resolves.toBe('');
    });

    it('resolves cleanly when error fires before timeout is cancelled', async () => {
      await connectAN002();

      let errorCb: ((err: Error) => void) | null = null;
      let timeoutCb: (() => void) | null = null;

      vi.mocked(https.request).mockImplementation((_url: any, _opts: any, _cb: any) => {
        const req = {
          on: vi.fn().mockImplementation((event: string, cb: any) => {
            if (event === 'error') errorCb = cb;
            if (event === 'timeout') timeoutCb = cb;
            return req;
          }),
          destroy: vi.fn(),
          write: vi.fn(),
          end: vi.fn(),
        };
        return req as any;
      });

      const bufferPromise = annexClient.requestPtyBuffer(FINGERPRINT, 'agent-2');

      errorCb!(new Error('ECONNREFUSED'));
      // Firing timeout after error should not cause unhandled rejection
      timeoutCb!();

      await expect(bufferPromise).resolves.toBe('');
    });
  });

  // -------------------------------------------------------------------------
  // LB-AN-005: Stale snapshot sequence guard
  // -------------------------------------------------------------------------

  describe('LB-AN-005: stale snapshot sequences discarded on reconnect', () => {
    const FINGERPRINT = 'AN005:CC:DD';

    async function connectSatelliteAN005() {
      const { WebSocket: WsMock } = await import('ws');

      mockHttpGetIdentity({
        fingerprint: FINGERPRINT,
        alias: 'Seq Sat',
        icon: 'server',
        color: 'purple',
        publicKey: 'seq-pub-key',
      });

      vi.mocked(annexPeers.getPeer).mockReturnValue({
        fingerprint: FINGERPRINT,
        alias: 'Seq Sat',
        icon: 'server',
        color: 'purple',
        publicKey: 'seq-pub-key',
        pairedAt: '2024-01-01',
        lastSeen: '2024-01-01',
      });

      let openCb: (() => void) | null = null;
      let messageCb: ((data: any) => void) | null = null;

      vi.mocked(WsMock).mockImplementation(function (this: any) {
        this.readyState = 1;
        this.socket = makeMockSocket(FINGERPRINT);
        this.on = vi.fn().mockImplementation((event: string, cb: any) => {
          if (event === 'open') openCb = cb;
          if (event === 'message') messageCb = cb;
          return this;
        });
        this.send = vi.fn();
        this.ping = vi.fn();
        this.close = vi.fn();
        this.terminate = vi.fn();
        this.removeListener = vi.fn();
        return this;
      } as any);

      vi.useFakeTimers();
      annexClient.startClient();
      await bonjourFindCallback!(makeService());
      await vi.advanceTimersByTimeAsync(0);
      openCb!();
      vi.useRealTimers();

      return { messageCb: () => messageCb };
    }

    it('watch private direct scope listeners retire before replacement frames or disconnect can deliver events', async () => {
      const { messageCb } = await connectSatelliteAN005();
      const frame = (type: string, payload: object) => messageCb()!(JSON.stringify({ type, payload }));
      frame('snapshot', { projects: [], agents: {}, quickAgents: {}, lastSeq: 1, protocolVersion: 2 });
      const token = '12345678-1234-4234-8234-123456789abc'; frame('annex:stream-scope', { version: 1, token });
      const original = annexClient.captureAnnexStreamScope(FINGERPRINT), retired = vi.fn(); original.onRetired(retired);
      expect(original.via).toBe('direct'); expect(original.current()).toBe(true);
      frame('annex:stream-scope', { version: 1, token }); expect(retired).not.toHaveBeenCalled();
      frame('annex:stream-scope', { version: 1, token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }); expect(retired).toHaveBeenCalledTimes(1); expect(original.current()).toBe(false);
      const next = annexClient.captureAnnexStreamScope(FINGERPRINT), closed = vi.fn(); next.onRetired(closed);
      annexClient.disconnect(FINGERPRINT); expect(closed).toHaveBeenCalledTimes(1); expect(next.current()).toBe(false);
      expect(JSON.stringify(vi.mocked(broadcastToAllWindows).mock.calls)).not.toContain(token);
    });

    it('applies snapshot with higher sequence number', async () => {
      const { messageCb } = await connectSatelliteAN005();

      const snapshot1: Record<string, unknown> = { projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq: 5, protocolVersion: 2 };
      messageCb()!(JSON.stringify({ type: 'snapshot', payload: snapshot1 }));

      expect(annexClient.getSatellites().find((s) => s.id === FINGERPRINT)?.snapshot?.lastSeq).toBe(5);

      const snapshot2 = { ...snapshot1, lastSeq: 10 };
      messageCb()!(JSON.stringify({ type: 'snapshot', payload: snapshot2 }));

      expect(annexClient.getSatellites().find((s) => s.id === FINGERPRINT)?.snapshot?.lastSeq).toBe(10);
    });

    it('discards snapshot with lower sequence number (stale on reconnect)', async () => {
      const { messageCb } = await connectSatelliteAN005();

      const snapshot_new: Record<string, unknown> = { projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq: 20, protocolVersion: 2 };
      messageCb()!(JSON.stringify({ type: 'snapshot', payload: snapshot_new }));

      expect(annexClient.getSatellites().find((s) => s.id === FINGERPRINT)?.snapshot?.lastSeq).toBe(20);

      // Stale snapshot from a reconnect — lower seq should be discarded
      const snapshot_stale = { ...snapshot_new, lastSeq: 5 };
      messageCb()!(JSON.stringify({ type: 'snapshot', payload: snapshot_stale }));

      // Still 20 — stale was discarded
      expect(annexClient.getSatellites().find((s) => s.id === FINGERPRINT)?.snapshot?.lastSeq).toBe(20);
    });

    it('applies first snapshot when no snapshot exists yet', async () => {
      const { messageCb } = await connectSatelliteAN005();

      expect(annexClient.getSatellites().find((s) => s.id === FINGERPRINT)?.snapshot).toBeNull();

      const snapshot: Record<string, unknown> = { projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq: 1, protocolVersion: 2 };
      messageCb()!(JSON.stringify({ type: 'snapshot', payload: snapshot }));

      expect(annexClient.getSatellites().find((s) => s.id === FINGERPRINT)?.snapshot?.lastSeq).toBe(1);
    });

    it('does not broadcast when stale snapshot is discarded', async () => {
      const { messageCb } = await connectSatelliteAN005();
      const { broadcastToAllWindows: bcast } = await import('../util/ipc-broadcast');
      vi.mocked(bcast).mockClear();

      const snapshot_new: Record<string, unknown> = { projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq: 15, protocolVersion: 2 };
      messageCb()!(JSON.stringify({ type: 'snapshot', payload: snapshot_new }));
      const broadcastCountAfterNew = vi.mocked(bcast).mock.calls.length;

      // Stale snapshot — should not trigger any broadcast
      const snapshot_stale = { ...snapshot_new, lastSeq: 3 };
      messageCb()!(JSON.stringify({ type: 'snapshot', payload: snapshot_stale }));

      expect(vi.mocked(bcast).mock.calls.length).toBe(broadcastCountAfterNew);
    });
  });

  // -------------------------------------------------------------------------
  // Pinned satellite connections and pairing over TLS
  // -------------------------------------------------------------------------

  describe('pinned satellite connections', () => {
    const FP = 'aa:01:aa:01';
    const peer = { fingerprint: FP, alias: 'Pinned Mac', icon: 'server', color: 'green', publicKey: 'sat-pk', pairedAt: '2026-01-01',
      lastSeen: '2026-01-01', role: 'satellite' as const, tlsCertificateFingerprint: 'AB:CD', tlsCertificatePem: 'SATELLITE-PEM' };
    let sockets: Array<{ handlers: Record<string, (...args: any[]) => void>; terminate: ReturnType<typeof vi.fn>; ping: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>;

    beforeEach(() => {
      sockets = [];
      WebSocketMock.mockImplementation(function (this: any) {
        const handlers: Record<string, (...args: any[]) => void> = {};
        Object.assign(this, { handlers, readyState: WebSocketMock.OPEN, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn(),
          removeListener: vi.fn(), on: vi.fn((event: string, cb: any) => { handlers[event] = cb; return this; }) });
        sockets.push(this);
        return this;
      });
      vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === FP ? { ...peer } : undefined) as any);
      mockHttpGetIdentity({ fingerprint: FP, alias: 'Pinned Mac', icon: 'server', color: 'green', publicKey: 'sat-pk' });
    });

    async function discover(address = '192.168.1.50') {
      annexClient.startClient();
      await bonjourFindCallback!(makeService({ addresses: [address] }));
    }

    function refusal(status: number, body: object) {
      const res = Object.assign(new EventEmitter(), { statusCode: status });
      sockets.at(-1)!.handlers['unexpected-response']({ destroy: vi.fn() }, res);
      res.emit('data', Buffer.from(JSON.stringify(body)));
      res.emit('end');
    }

    describe('loaded alias projection', () => {
      it('projects the loaded alias without changing the connected snapshot or authority', async () => {
        await discover(); sockets[0].handlers.open();
        annexClient._receiveSatelliteMessageForTesting(FP, { type: 'snapshot', payload: {
          protocolVersion: 2, lastSeq: 1, projects: [], agents: {}, quickAgents: {},
        } });
        const before = annexClient.getSatellite(FP)!;
        expect(before.snapshotReceipt).toEqual(expect.any(String));
        const dials = WebSocketMock.mock.calls.length;
        vi.mocked(annexPeers.getPeer).mockClear();
        vi.mocked(annexPeers.listPeers).mockClear();
        vi.mocked(broadcastToAllWindows).mockClear();
        vi.mocked(annexPeers.peekPeerAlias).mockImplementation((key) => key === FP ? 'Current peer alias' : undefined);
        const after = annexClient.getSatellite(FP)!;
        expect(after).toEqual({ ...before, alias: 'Current peer alias' });
        expect(after.snapshot).toBe(before.snapshot);
        expect(annexClient.getSatellites()).toEqual([after]);
        expect(WebSocketMock).toHaveBeenCalledTimes(dials);
        expect(annexPeers.getPeer).not.toHaveBeenCalled();
        expect(annexPeers.listPeers).not.toHaveBeenCalled();
        expect(broadcastToAllWindows).not.toHaveBeenCalled();
        // Reverting the display lookup proves the retained connection alias was not mutated.
        vi.mocked(annexPeers.peekPeerAlias).mockReturnValue(undefined);
        expect(annexClient.getSatellite(FP)).toEqual(before);
      });

      it.each([undefined, ''])('retains the connection fallback when the loaded alias is %s', async (alias) => {
        await discover();
        const before = annexClient.getSatellite(FP);
        vi.mocked(annexPeers.peekPeerAlias).mockReturnValue(alias);
        expect(annexClient.getSatellite(FP)).toEqual(before);
        expect(annexClient.getSatellite(FP)?.alias).toBe('Pinned Mac');
      });

      it('cannot mint positive admission merely by projecting a loaded alias', () => {
        annexClient._addConnectedSatelliteForTesting(FP);
        const before = annexClient.getSatellite(FP)!;
        expect(before.snapshotReceipt).toBeUndefined();
        vi.mocked(annexPeers.peekPeerAlias).mockReturnValue('Current peer alias');
        expect(annexClient.getSatellite(FP)).toEqual({ ...before, alias: 'Current peer alias' });
        expect(annexClient.getSatellites()[0].snapshotReceipt).toBeUndefined();
      });

      it('uses the loaded alias only in the derived problem label', async () => {
        await discover();
        sockets[0].handlers.error(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        const before = annexClient.getSatellite(FP)!;
        expect(before.problem?.code).toBe('refused');
        vi.mocked(annexPeers.peekPeerAlias).mockReturnValue('Current peer alias');
        const after = annexClient.getSatellite(FP)!;
        expect(after).toEqual({ ...before, alias: 'Current peer alias', problem: {
          ...before.problem, message: "Current peer alias isn't accepting connections.",
        } });
        expect(after.lastError).toBe(before.lastError);
        expect(after.snapshotReceipt).toBeUndefined();
      });
    });

    describe('local positive snapshot receipts', () => {
      const payload = (lastSeq = 1): Record<string, unknown> => ({ protocolVersion: 2, projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq,
        dispatcher: { enabled: true, agent: null }, dispatcherPresence: { remotes: [] } });
      const send = (index: number, type: string, body: object) => sockets[index].handlers.message(Buffer.from(JSON.stringify({ type, payload: body })));
      const current = () => annexClient.getSatellite(FP)!;
      const publicBroadcast = () => vi.mocked(broadcastToAllWindows).mock.calls.filter(([channel]) => channel === IPC.ANNEX_CLIENT.SATELLITES_CHANGED).at(-1)![1] as Array<{ snapshotReceipt?: string }>;

      const metadata = (): RemoteAgentDetails => ({ version: 1, agentId: 'role1', readOnly: true, readAt: 1, providerId: 'PRIVATE_ROLE_RESPONSE', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1 })) });
      const roleResponse = (): SelectedDispatcherDetails => ({ version: 1, role: 'dispatcher', agentId: 'role1', details: metadata() });
      const broadcasts = () => vi.mocked(broadcastToAllWindows).mock.calls.filter(([channel]) => channel === IPC.ANNEX_CLIENT.SATELLITES_CHANGED).length;
      function answer(status: number, body: object, hold = false) {
        let finish!: () => void;
        vi.mocked(https.request).mockImplementation(((_url: string, _options: unknown, callback: (response: unknown) => void) => {
          const req = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn(), end: () => {
            finish = () => { const res = Object.assign(new EventEmitter(), { statusCode: status, headers: {} }); callback(res); res.emit('data', Buffer.from(JSON.stringify(body))); res.emit('end'); };
            if (!hold) finish();
          } }); return req;
        }) as never);
        return () => finish();
      }

      it('keeps the admitted observation cursor through invalid sequence frames and rejects stale state', async () => {
        const events: RemoteAgentFeedEvent[] = [];
        const stop = subscribeRemoteAgentEvents(event => { events.push(event); });
        const state = { running: true, runtime: 'chat', turnState: 'running', pendingQuestions: [], pendingPermissions: [] };
        const observe = (seq: unknown, turnState = 'running') => annexClient._receiveSatelliteMessageForTesting(FP, {
          type: 'agent:observation', seq, payload: { agentId: 'durable', state: { ...state, turnState }, toolInput: { token: 'PRIVATE' } },
        });
        const delivered = () => events.filter(event => event.kind === 'agent:observation');
        const baseline = (lastSeq: number) => ({ ...payload(lastSeq), agents: { project: [{ id: 'durable', status: 'sleeping' }] },
          agentObservation: { version: 1, lastSeq, states: { durable: state } } });
        try {
          await discover(); sockets[0].handlers.open();
          observe(3); expect(delivered()).toHaveLength(0);
          send(0, 'snapshot', payload()); // Synthetic older peer, same snapshot protocol v2.
          observe(3); expect(delivered()).toHaveLength(0);
          send(0, 'snapshot', baseline(2));
          observe(8);
          expect(delivered()).toEqual([{ machineId: FP, kind: 'agent:observation', agentId: 'durable', state }]);
          expect(current().snapshot?.agentObservation?.lastSeq).toBe(8);
          for (const seq of [undefined, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '9']) {
            observe(seq, 'idle');
            expect(current().snapshot?.agentObservation?.lastSeq).toBe(8);
            expect(current().snapshot?.agentObservation?.states.durable).toEqual(state);
            expect(delivered()).toHaveLength(1);
          }
          observe(7, 'idle');
          expect(current().snapshot?.agentObservation?.lastSeq).toBe(8);
          expect(current().snapshot?.agentObservation?.states.durable).toEqual(state);
          expect(delivered()).toHaveLength(1); // No unsequenced or stale state reaches Scribe.
          send(0, 'snapshot', { ...payload(3), agents: { project: [{ id: 'durable', status: 'sleeping' }] } });
          expect(current().snapshot?.lastSeq).toBe(8);
          expect(current().snapshot?.agents.project).toEqual([{ id: 'durable', status: 'running' }]);
          send(0, 'session:paused', {}); observe(9);
          expect(delivered()).toHaveLength(1);
          expect(current().snapshotReceipt).toBeUndefined();
          expect(events[events.length - 1].kind).toBe('connection');
          send(0, 'session:resumed', {}); observe(9);
          expect(delivered()).toHaveLength(1);
          expect(current().snapshot?.agentObservation?.lastSeq).toBe(8);
          send(0, 'snapshot', baseline(9)); observe(10);
          expect(delivered()).toHaveLength(2);
          annexClient._receiveSatelliteDisconnectForTesting(FP); observe(11);
          expect(delivered()).toHaveLength(2);
          expect(JSON.stringify(events)).not.toMatch(/PRIVATE|toolInput/);
        } finally { stop(); }
      });

      it.each([undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('requires a valid observation baseline before accepting state (baseline=%s)', async lastSeq => {
        const events: RemoteAgentFeedEvent[] = [];
        const stop = subscribeRemoteAgentEvents(event => { events.push(event); });
        const state = { running: true, runtime: 'chat', turnState: 'running', pendingQuestions: [], pendingPermissions: [] };
        try {
          await discover(); sockets[0].handlers.open();
          send(0, 'snapshot', { ...payload(), agents: { project: [{ id: 'durable', status: 'sleeping' }] }, agentObservation: { version: 1, lastSeq, states: { durable: state } } });
          annexClient._receiveSatelliteMessageForTesting(FP, { type: 'agent:observation', seq: 8, payload: { agentId: 'durable', state } });
          expect(events.filter(event => event.kind === 'agent:observation')).toHaveLength(0);
          expect(current().snapshot?.agents.project).toEqual([{ id: 'durable', status: 'sleeping' }]);
        } finally { stop(); }
      });

      it.each(['agent', 'role'] as const)('invalidates only positive snapshot admission on %s denial, not retained cache or repeated-denial loops', async (kind) => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        const cached = current().snapshot, oldReceipt = current().snapshotReceipt;
        expect(oldReceipt).toEqual(expect.any(String));
        const invoke = () => kind === 'role' ? annexClient.requestDispatcherDetails(FP) : annexClient.requestAgentDetails(FP, 'role1');
        answer(403, {}); const before = broadcasts();
        expect(await invoke()).toEqual({ status: 'forbidden' });
        expect(current().snapshot).toBe(cached); expect(current().snapshotReceipt).toBeUndefined();
        expect(broadcasts()).toBe(before + 1);
        expect(await invoke()).toEqual({ status: 'forbidden' }); expect(broadcasts()).toBe(before + 1);
        answer(200, kind === 'role' ? roleResponse() : metadata());
        expect((await invoke()).status).toBe('ok'); expect(current().snapshotReceipt).toBeUndefined();
        expect(JSON.stringify(annexClient.getSatellites())).not.toContain('PRIVATE_ROLE_RESPONSE');
        send(0, 'snapshot', payload(2));
        expect(current().snapshotReceipt).toEqual(expect.any(String)); expect(current().snapshotReceipt).not.toBe(oldReceipt);
      });

      it.each([401, 403])('invalidates positive admission once on a Canvas page %s across selections, keeping the cached snapshot', async (status) => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        const cached = current().snapshot, oldReceipt = current().snapshotReceipt;
        const query = { card: 'canvases' as const, source: 'selected-canvas-memberships' as const, offset: 0 };
        answer(status, {}); const before = broadcasts();
        expect(await annexClient.requestAgentDetails(FP, 'role1', query)).toEqual({ status: 'forbidden' });
        expect(current().snapshot).toBe(cached); expect(current().snapshotReceipt).toBeUndefined();
        expect(publicBroadcast()[0].snapshotReceipt).toBeUndefined(); expect(broadcasts()).toBe(before + 1);
        expect(await annexClient.requestAgentDetails(FP, 'role1', { ...query, selection: 'a'.repeat(64) })).toEqual({ status: 'forbidden' });
        expect(broadcasts()).toBe(before + 1);
        send(0, 'snapshot', payload(2));
        expect(current().snapshotReceipt).toEqual(expect.any(String)); expect(current().snapshotReceipt).not.toBe(oldReceipt);
      });

      it.each(['agent', 'canvas', 'role-page', 'role-actions-page'] as const)('a late same-epoch %s denial read under an older receipt keeps the newer receipt', async (kind) => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        const oldReceipt = current().snapshotReceipt, generation = current().connectionGeneration;
        const finish = answer(403, {}, true);
        const pending = kind === 'role-page' ? annexClient.requestDispatcherDetails(FP, { card: 'connections', source: 'incoming', offset: 0, projectOffset: 0 }, 'role1')
          : kind === 'role-actions-page' ? annexClient.requestDispatcherDetails(FP, { card: 'actions', source: 'selected-action-relationships', offset: 25, selection: 'd'.repeat(64) }, 'role1')
          : annexClient.requestAgentDetails(FP, 'role1', kind === 'canvas' ? { card: 'canvases', source: 'selected-canvas-memberships', offset: 0 } : undefined);
        send(0, 'snapshot', payload(2));
        const newReceipt = current().snapshotReceipt;
        expect(newReceipt).toEqual(expect.any(String)); expect(newReceipt).not.toBe(oldReceipt); expect(current().connectionGeneration).toBe(generation);
        const count = broadcasts(); finish();
        // The role read also fences a changed receipt, so its late reply is offline; either way the newer receipt stays.
        expect(await pending).toEqual({ status: kind === 'role-page' || kind === 'role-actions-page' ? 'offline' : 'forbidden' });
        expect(current().snapshotReceipt).toBe(newReceipt); expect(broadcasts()).toBe(count);
      });

      it.each(['agent', 'canvas', 'role-page', 'role-actions-page', 'board'] as const)('a late %s denial still revokes the receipt it was read under', async (kind) => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        const finish = answer(401, {}, true);
        const pending = kind === 'role-page' ? annexClient.requestDispatcherDetails(FP, { card: 'connections', source: 'incoming', offset: 0, projectOffset: 0 }, 'role1')
          : kind === 'role-actions-page' ? annexClient.requestDispatcherDetails(FP, { card: 'actions', source: 'selected-action-relationships', offset: 25, selection: 'd'.repeat(64) }, 'role1')
          : kind === 'board' ? annexClient.requestAgentDetails(FP, 'role1', { card: 'canvases', source: 'selected-canvas-board', member: 'a'.repeat(64), selection: 'b'.repeat(64) })
          : annexClient.requestAgentDetails(FP, 'role1', kind === 'canvas' ? { card: 'canvases', source: 'selected-canvas-memberships', offset: 0 } : undefined);
        const count = broadcasts(); finish();
        expect(await pending).toEqual({ status: 'forbidden' });
        expect(current().snapshotReceipt).toBeUndefined(); expect(broadcasts()).toBe(count + 1);
      });

      it.each(['agent', 'role', 'canvas'] as const)('ignores a stale prior-epoch %s denial rather than clearing a fresh connection receipt', async (kind) => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        const finish = answer(403, {}, true);
        const pending = kind === 'role' ? annexClient.requestDispatcherDetails(FP)
          : annexClient.requestAgentDetails(FP, 'role1', kind === 'canvas' ? { card: 'canvases', source: 'selected-canvas-memberships', offset: 0 } : undefined);
        const generation = current().connectionGeneration;
        annexClient.disconnect(FP); annexClient.connect(FP); sockets[1].handlers.open(); send(1, 'snapshot', payload(2));
        const freshReceipt = current().snapshotReceipt;
        expect(current().connectionGeneration).toBeGreaterThan(generation!);
        const count = broadcasts(); finish();
        expect(await pending).toEqual({ status: 'offline' });
        expect(current().snapshotReceipt).toBe(freshReceipt); expect(broadcasts()).toBe(count);
      });

      it.each(['agent', 'canvas', 'role'] as const)('power-resume revalidation withdraws the receipt and fences an in-flight %s read until the new socket attests', async (kind) => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        const oldReceipt = current().snapshotReceipt, generation = current().connectionGeneration!;
        expect(oldReceipt).toEqual(expect.any(String));
        const finish = answer(200, kind === 'role' ? roleResponse() : metadata(), true);
        const pending = kind === 'role' ? annexClient.requestDispatcherDetails(FP)
          : annexClient.requestAgentDetails(FP, 'role1', kind === 'canvas' ? { card: 'canvases', source: 'selected-canvas-memberships', offset: 0 } : undefined);
        annexClient.resumeAllConnections();
        expect(current().snapshotReceipt).toBeUndefined(); expect(publicBroadcast()[0].snapshotReceipt).toBeUndefined();
        // The pre-sleep socket's late frame cannot re-attest the retired connection.
        send(0, 'snapshot', payload(5)); expect(current().snapshotReceipt).toBeUndefined();
        finish(); expect(await pending).toEqual({ status: 'offline' });
        sockets.at(-1)!.handlers.open(); send(sockets.length - 1, 'snapshot', payload(6));
        expect(current().snapshotReceipt).toEqual(expect.any(String)); expect(current().snapshotReceipt).not.toBe(oldReceipt);
        expect(current().connectionGeneration!).toBeGreaterThan(generation);
      });

      it('mints only on accepted current-socket snapshots, not cached serialization or ignored older frames', async () => {
        await discover(); sockets[0].handlers.open();
        expect(current().snapshotReceipt).toBeUndefined();
        send(0, 'snapshot', { ...payload(10), snapshotReceipt: 'HOST_FORGED' });
        const receipt = current().snapshotReceipt;
        expect(receipt).toEqual(expect.any(String));
        expect(receipt).not.toBe('HOST_FORGED');
        expect(JSON.parse(JSON.stringify(annexClient.getSatellites()))[0].snapshotReceipt).toBe(receipt);
        send(0, 'snapshot', payload(1));
        expect(current().snapshotReceipt).toBe(receipt);
        expect(publicBroadcast()[0].snapshotReceipt).toBe(receipt);
        send(0, 'snapshot', payload(11));
        expect(current().snapshotReceipt).not.toBe(receipt);
      });

      it('keeps offline caches but cannot reattest them on pairing return, transport open, old-socket messages or state broadcasts', async () => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload(10));
        const receipt = current().snapshotReceipt;
        sockets[0].handlers.close(1008, Buffer.from('peer_not_paired'));
        expect(current()).toMatchObject({ needsPairing: true, state: 'disconnected', snapshot: { lastSeq: 10 } });
        expect(current().snapshotReceipt).toBeUndefined();
        expect(publicBroadcast()[0].snapshotReceipt).toBeUndefined();
        annexClient.connect(FP); sockets[1].handlers.open();
        expect(current()).toMatchObject({ state: 'connected', snapshot: { lastSeq: 10 } });
        expect(current().needsPairing).toBeUndefined();
        expect(current().snapshotReceipt).toBeUndefined();
        expect(JSON.parse(JSON.stringify(publicBroadcast()))[0].snapshotReceipt).toBeUndefined();
        send(0, 'snapshot', payload(99));
        expect(current().snapshotReceipt).toBeUndefined();
        send(1, 'snapshot', payload(1)); // A new socket's valid first snapshot can restart its sequence.
        expect(current().snapshot).toMatchObject({ lastSeq: 1 });
        expect(current().snapshotReceipt).toEqual(expect.any(String));
        expect(current().snapshotReceipt).not.toBe(receipt);
      });

      it('does not expose a receipt on a closing socket even before its close callback', async () => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        expect(current().snapshotReceipt).toEqual(expect.any(String));
        Object.assign(sockets[0], { readyState: 2 });
        expect(current().snapshotReceipt).toBeUndefined();
        expect(current().snapshot).toMatchObject({ lastSeq: 1 });
      });

      it('keeps legacy pinned metadata transport separate from closing-socket snapshot export', async () => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        expect(current().snapshotReceipt).toEqual(expect.any(String));
        Object.assign(sockets[0], { readyState: 2 });
        expect(current().state).toBe('connected');
        expect(current().snapshotReceipt).toBeUndefined();
        answer(200, metadata());
        expect(await annexClient.requestAgentDetails(FP, 'role1')).toEqual({ status: 'ok', value: metadata() });
        expect(current().snapshotReceipt).toBeUndefined();
      });

      it('drops admission on snapshot failure while preserving its cache, then requires a real new snapshot', async () => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        const receipt = current().snapshotReceipt;
        send(0, 'error', { message: 'snapshot_failed' });
        expect(current()).toMatchObject({ state: 'connected', snapshotUnavailable: true, snapshot: { lastSeq: 1 } });
        expect(current().snapshotReceipt).toBeUndefined();
        expect(publicBroadcast()[0].snapshotReceipt).toBeUndefined();
        send(0, 'snapshot', payload());
        expect(current().snapshotReceipt).toEqual(expect.any(String));
        expect(current().snapshotReceipt).not.toBe(receipt);
      });

      it('does not restore admission on resume or a paused snapshot', async () => {
        await discover(); sockets[0].handlers.open(); send(0, 'snapshot', payload());
        send(0, 'session:paused', {});
        expect(current().snapshotReceipt).toBeUndefined();
        expect(current().snapshot).toMatchObject({ lastSeq: 1 });
        send(0, 'session:resumed', {});
        expect(current().snapshotReceipt).toBeUndefined();
        send(0, 'snapshot', { ...payload(2), sessionPaused: true });
        expect(current().snapshotReceipt).toBeUndefined();
        send(0, 'snapshot', payload(3));
        expect(current().snapshotReceipt).toEqual(expect.any(String));
      });
    });

    describe('resume freshness', () => {
      beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));
      });

      it('requires a new pinned connection after sleep even when the old socket still reports connected', async () => {
        await discover();
        const beforeSleep = sockets[0];
        beforeSleep.handlers.open();
        expect(annexClient.isMachineConnected(FP)).toBe(true);
        const confirmed = annexClient.lastConfirmedConnectivity(FP);

        // OS sleep advances wall time without running JS heartbeat timers.
        vi.setSystemTime(Date.now() + 109_000);
        annexClient.resumeAllConnections();

        expect(annexClient.isMachineConnected(FP)).toBe(false);
        expect(annexClient.getSatellite(FP)?.state).toBe('connecting');
        expect(sockets).toHaveLength(2);
        expect(beforeSleep.close).toHaveBeenCalledOnce();
        expect(WebSocketMock.mock.calls.at(-1)![1]).toMatchObject({ pinned: true, handshakeTimeout: 10_000 });
        beforeSleep.handlers.open();
        beforeSleep.handlers.pong();
        expect(annexClient.isMachineConnected(FP)).toBe(false);
        expect(annexClient.lastConfirmedConnectivity(FP)).toBe(confirmed);
        sockets[1].handlers.open();
        expect(annexClient.isMachineConnected(FP)).toBe(true);
        expect(annexClient.lastConfirmedConnectivity(FP)).toBe(new Date(Date.now()).toISOString());
      });

      it('replaces a handshake crossing sleep and ignores its captured callbacks', async () => {
        await discover();
        const beforeSleep = sockets[0];
        expect(annexClient.getSatellite(FP)?.state).toBe('connecting');
        vi.setSystemTime(Date.now() + 101_000);
        annexClient.resumeAllConnections();

        expect(sockets).toHaveLength(2);
        beforeSleep.handlers.open();
        beforeSleep.handlers.message(JSON.stringify({ type: 'snapshot', payload: { protocolVersion: 2, lastSeq: 9, projects: [], agents: {}, quickAgents: {} } }));
        beforeSleep.handlers.error(Object.assign(new Error('old certificate'), { code: 'CERT_HAS_EXPIRED' }));
        beforeSleep.handlers.close(4401, Buffer.from('peer_not_paired'));
        expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'connecting', snapshot: null });
        expect(annexClient.getSatellite(FP)?.needsPairing).toBeUndefined();
        sockets[1].handlers.open();
        expect(annexClient.isMachineConnected(FP)).toBe(true);
      });

      it('leaves the client off on resume', async () => {
        await discover();
        annexClient.stopClient();
        vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...peer, knownHosts: ['192.168.1.50'], mainPort: 9000 }]);
        vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), enableClient: false });
        WebSocketMock.mockClear();
        mockBonjourInstance.find.mockClear();
        vi.setSystemTime(Date.now() + 109_000);
        annexClient.resumeAllConnections();
        expect(WebSocketMock).not.toHaveBeenCalled();
        expect(mockBonjourInstance.find).not.toHaveBeenCalled();
        expect(annexClient.getSatellites()).toEqual([]);
      });

      it.each(['CERT_HAS_EXPIRED', 'ERR_ANNEX_PIN_MISMATCH'])('preserves the %s stop across resume', async (code) => {
        await discover();
        sockets[0].handlers.error(Object.assign(new Error(code), { code }));
        const stopped = annexClient.getSatellite(FP);
        vi.setSystemTime(Date.now() + 109_000);
        annexClient.resumeAllConnections();
        expect(sockets).toHaveLength(1);
        expect(annexClient.getSatellite(FP)).toEqual(stopped);
      });

      it('allows the existing pinned clock-recovery attempt on wake without bypassing certificate checks', async () => {
        await discover();
        const clockError = Object.assign(new Error('certificate is not yet valid'), { code: 'CERT_NOT_YET_VALID' });
        sockets[0].handlers.error(clockError);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(sockets).toHaveLength(1);
        vi.setSystemTime(Date.now() + 109_000);
        annexClient.resumeAllConnections();
        expect(sockets).toHaveLength(2);
        expect(WebSocketMock.mock.calls.at(-1)![1]).toMatchObject({ pinned: true, handshakeTimeout: 10_000 });
        expect(annexClient.isMachineConnected(FP)).toBe(false);
        // If the clock/certificate is still invalid, the same pinned path stops again.
        sockets[1].handlers.error(clockError);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(sockets).toHaveLength(2);
        expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', problem: { code: 'cert-not-yet-valid' } });
        annexClient.resumeAllConnections();
        expect(sockets).toHaveLength(3);
        sockets[2].handlers.open();
        expect(annexClient.isMachineConnected(FP)).toBe(true);
      });

      describe('delayed upgrade refusal', () => {
        const cases = [
          { status: 503, error: 'busy' },
          { status: 401, error: 'needs_pairing' },
          { status: 401, error: 'peer_not_paired' },
        ];

        function pendingRefusal(socket: (typeof sockets)[number], status: number) {
          const response = Object.assign(new EventEmitter(), { statusCode: status });
          const request = { destroy: vi.fn() };
          socket.handlers['unexpected-response'](request, response);
          return { request, finish: async (error: string) => {
            response.emit('data', Buffer.from(JSON.stringify({ error })));
            response.emit('end');
            await Promise.resolve();
          } };
        }

        for (const state of ['connecting', 'connected'] as const) {
          it.each(cases)(`ignores an old $status/$error body after resume while the replacement is ${state}`, async ({ status, error }) => {
            await discover();
            const old = sockets[0];
            const pending = pendingRefusal(old, status);
            vi.setSystemTime(Date.now() + 109_000);
            annexClient.resumeAllConnections();
            const current = sockets[1];
            if (state === 'connected') current.handlers.open();
            const beforeBody = annexClient.getSatellite(FP);
            const channels = await import('./annex-network-channel');
            vi.mocked(channels.closeFor).mockClear();
            const control = await import('./annex-control');
            const controlClose = vi.spyOn(control, 'closeFor');
            await pending.finish(error);

            expect(pending.request.destroy).toHaveBeenCalledOnce();
            expect(old.terminate).toHaveBeenCalledOnce();
            expect(annexClient.getSatellite(FP)).toEqual(beforeBody);
            expect(current.close).not.toHaveBeenCalled();
            expect(current.terminate).not.toHaveBeenCalled();
            expect(channels.closeFor).not.toHaveBeenCalled();
            expect(controlClose).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(2_000);
            expect(sockets).toHaveLength(2);
            if (state === 'connecting') current.handlers.open();
            current.handlers.message(JSON.stringify({ type: 'snapshot', payload: { protocolVersion: 2, lastSeq: 1, projects: [], agents: {}, quickAgents: {} } }));
            expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'connected', snapshot: { lastSeq: 1 } });
            expect(annexClient.sendToSatellite(FP, { type: 'ping' })).toEqual({ sent: true });
          });
        }

        it.each(cases)('still applies a current $status/$error refusal after resume', async ({ status, error }) => {
          await discover();
          annexClient.resumeAllConnections();
          const current = sockets[1];
          const pending = pendingRefusal(current, status);
          await pending.finish(error);
          expect(pending.request.destroy).toHaveBeenCalledOnce();
          expect(current.terminate).toHaveBeenCalledOnce();
          expect(annexClient.isMachineConnected(FP)).toBe(false);
          if (status === 401) {
            expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', needsPairing: true });
            await vi.advanceTimersByTimeAsync(120_000);
            expect(sockets).toHaveLength(2);
          } else {
            expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', problem: { code: 'tls-unavailable' } });
            await vi.advanceTimersByTimeAsync(2_000);
            expect(sockets).toHaveLength(3);
          }
        });

        it('does not apply a pending refusal after manual disconnect keeps the same record', async () => {
          await discover();
          const old = sockets[0];
          const pending = pendingRefusal(old, 401);
          annexClient.disconnect(FP);
          const disconnected = annexClient.getSatellite(FP);
          await pending.finish('peer_not_paired');
          expect(annexClient.getSatellite(FP)).toEqual(disconnected);
          expect(pending.request.destroy).toHaveBeenCalledOnce();
          expect(old.terminate).toHaveBeenCalledOnce();
          expect(vi.getTimerCount()).toBe(0);
        });
      });

      it('preserves a removed-pairing refusal across resume', async () => {
        await discover();
        sockets[0].handlers.open();
        sockets[0].handlers.close(4401, Buffer.from('peer_not_paired'));
        const stopped = annexClient.getSatellite(FP);
        vi.setSystemTime(Date.now() + 109_000);
        annexClient.resumeAllConnections();
        expect(sockets).toHaveLength(1);
        expect(annexClient.getSatellite(FP)).toEqual(stopped);
      });

      it('measures RTT once per ping across multiple heartbeat cycles', async () => {
        const telemetry = await import('../telemetry/annex-telemetry');
        const rtt = vi.spyOn(telemetry, 'recordHeartbeatRtt');
        await discover();
        const ws = sockets[0];
        ws.handlers.open();
        await vi.advanceTimersByTimeAsync(29_999);
        expect(ws.ping).not.toHaveBeenCalled();
        for (let cycle = 0; cycle < 3; cycle++) {
          await vi.advanceTimersByTimeAsync(cycle === 0 ? 1 : 29_975);
          await vi.advanceTimersByTimeAsync(25);
          ws.handlers.pong();
          ws.handlers.pong();
          expect(rtt).toHaveBeenCalledTimes(cycle + 1);
          expect(rtt).toHaveBeenLastCalledWith(25);
          expect(ws.terminate).not.toHaveBeenCalled();
        }
        expect(ws.ping).toHaveBeenCalledTimes(3);
      });

      it('accepts a synchronous pong without arming a stray timeout', async () => {
        await discover();
        const ws = sockets[0];
        ws.ping.mockImplementation((): void => { ws.handlers.pong(); });
        ws.handlers.open();
        await vi.advanceTimersByTimeAsync(100_000);
        expect(ws.ping).toHaveBeenCalledTimes(3);
        expect(ws.terminate).not.toHaveBeenCalled();
        expect(annexClient.isMachineConnected(FP)).toBe(true);
      });

      it('keeps the client interval and pong deadline referenced', async () => {
        const intervals = vi.fn(globalThis.setInterval);
        const timeouts = vi.fn(globalThis.setTimeout);
        vi.stubGlobal('setInterval', intervals);
        vi.stubGlobal('setTimeout', timeouts);
        try {
          await discover();
          sockets[0].handlers.open();
          await vi.advanceTimersByTimeAsync(30_000);
          const intervalIndex = intervals.mock.calls.findIndex(([, delay]) => delay === 30_000);
          const timeoutIndex = timeouts.mock.calls.findIndex(([, delay]) => delay === annexClient.PONG_TIMEOUT_MS);
          expect(intervals.mock.results[intervalIndex].value.hasRef()).toBe(true);
          expect(timeouts.mock.results[timeoutIndex].value.hasRef()).toBe(true);
        } finally { vi.unstubAllGlobals(); }
      });

      it('keeps the current socket pong effective', async () => {
        await discover();
        sockets[0].handlers.open();
        await vi.advanceTimersByTimeAsync(30_000);
        sockets[0].handlers.pong();
        expect(annexClient.lastConfirmedConnectivity(FP)).toBe(new Date(Date.now()).toISOString());
        await vi.advanceTimersByTimeAsync(annexClient.PONG_TIMEOUT_MS - 1);
        expect(sockets[0].terminate).not.toHaveBeenCalled();
        expect(annexClient.isMachineConnected(FP)).toBe(true);
      });

      it.each(['close', 'error'] as const)('retires heartbeat timers after the current socket reports %s with reconnect off', async (event) => {
        await discover();
        sockets[0].handlers.open();
        vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), autoReconnect: false });
        if (event === 'close') sockets[0].handlers.close(1000, Buffer.from(''));
        else sockets[0].handlers.error(new Error('lost route'));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(annexClient.isMachineConnected(FP)).toBe(false);
        expect(sockets[0].ping).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      it('does not let a replaced socket pong cancel the current socket heartbeat deadline', async () => {
        await discover();
        const old = sockets[0];
        old.handlers.open();
        annexClient.disconnect(FP);
        annexClient.retry(FP);
        const current = sockets[1];
        current.handlers.open();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(current.ping).toHaveBeenCalledOnce();
        const confirmed = annexClient.lastConfirmedConnectivity(FP);
        old.handlers.pong();
        expect(annexClient.lastConfirmedConnectivity(FP)).toBe(confirmed);
        await vi.advanceTimersByTimeAsync(annexClient.PONG_TIMEOUT_MS);
        expect(current.terminate).toHaveBeenCalledOnce();
        expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', problem: { code: 'stopped-answering' } });
      });

      it.each(['interval', 'deadline'] as const)('ignores a captured heartbeat %s callback belonging to a replaced socket', async (kind) => {
        const intervals = vi.fn(globalThis.setInterval);
        const timeouts = vi.fn(globalThis.setTimeout);
        vi.stubGlobal('setInterval', intervals);
        vi.stubGlobal('setTimeout', timeouts);
        try {
          await discover();
          sockets[0].handlers.open();
          const tick = intervals.mock.calls.find(([, delay]) => delay === 30_000)![0];
          await vi.advanceTimersByTimeAsync(30_000);
          const expire = timeouts.mock.calls.find(([, delay]) => delay === annexClient.PONG_TIMEOUT_MS)![0];
          annexClient.disconnect(FP);
          annexClient.retry(FP);
          const current = sockets[1];
          current.handlers.open();
          const callback = kind === 'interval' ? tick : expire;
          if (typeof callback !== 'function') throw new Error('Expected a heartbeat callback');
          callback();
          expect(current.ping).not.toHaveBeenCalled();
          expect(current.terminate).not.toHaveBeenCalled();
          expect(annexClient.isMachineConnected(FP)).toBe(true);
          // The current generation still owns its normal timeout.
          await vi.advanceTimersByTimeAsync(annexClient.HEARTBEAT_INTERVAL_MS + annexClient.PONG_TIMEOUT_MS);
          expect(current.ping).toHaveBeenCalledOnce();
          expect(current.terminate).toHaveBeenCalledOnce();
        } finally {
          // Restore wrappers before the outer cleanup restores real timers.
          vi.unstubAllGlobals();
        }
      });
    });

    it('opens the WebSocket with options pinned to the stored certificate, and no token', async () => {
      await discover();
      expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'SATELLITE-PEM', fingerprint: 'AB:CD' });
      const [url, options] = WebSocketMock.mock.calls.at(-1)!;
      expect(url).toBe('wss://192.168.1.50:9000/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      expect(options).toMatchObject({ pinned: true });
      expect(options).toHaveProperty('headers', { 'x-clubhouse-client': serializeAnnexClientHeader(localAnnexClientInfo()) });
    });

    it('never dials a pairing from before pinning, and shows it needs pairing again', async () => {
      vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(true);
      await discover();
      expect(WebSocketMock).not.toHaveBeenCalled();
      expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', needsPairing: true, lastError: expect.stringMatching(/older version/) });
    });

    it.each([
      ['needs_pairing', /older version/],
      ['peer_not_paired', /no longer paired/],
    ])('stops for good when the satellite answers 401 %s', async (error, message) => {
      await discover();
      vi.useFakeTimers();
      try {
        refusal(401, { error, message: 'from the satellite' });
        await vi.waitFor(() => expect(annexClient.getSatellite(FP)?.needsPairing).toBe(true));
        expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', lastError: expect.stringMatching(message) });
        vi.advanceTimersByTime(120_000);
        expect(WebSocketMock).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });

    it.each([
      ['ECONNREFUSED', 'refused', "Pinned Mac isn't accepting connections. Check that Clubhouse is open there with Annex turned on."],
      ['EHOSTUNREACH', 'unreachable', "This computer can't reach Pinned Mac at its last address. Check this computer's network connection. Clubhouse tries again when it's back."],
      ['ETIMEDOUT', 'timeout', "Pinned Mac didn't answer in time. Check that it is awake and on the same network or tailnet."],
    ])('says what a socket error %s means and what to do', async (code, problem, text) => {
      await discover();
      vi.useFakeTimers();
      try {
        sockets[0].handlers.error(Object.assign(new Error(`connect ${code} 192.168.1.50:9000`), { code }));
        expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', lastError: text, problem: { code: problem } });
        expect(annexClient.getSatellite(FP)?.needsPairing).toBeUndefined();
      } finally { vi.useRealTimers(); }
    });

    it('clears the problem once a snapshot arrives', async () => {
      await discover();
      sockets[0].handlers.error(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
      expect(annexClient.getSatellite(FP)?.problem).toBeDefined();
      annexClient.retry(FP);
      sockets.at(-1)!.handlers.open();
      annexClient._receiveSatelliteMessageForTesting(FP, { type: 'snapshot', payload: { protocolVersion: 2, lastSeq: 1, projects: [], agents: {}, quickAgents: {} } });
      expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'connected', lastError: null });
      expect(annexClient.getSatellite(FP)?.problem).toBeUndefined();
    });

    it('Retry on a paired satellite not seen since startup starts looking for it, and connects once it is found', async () => {
      expect(annexClient.getSatellite(FP)).toBeNull();
      annexClient.retry(FP);
      expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'discovering', alias: 'Pinned Mac' });
      expect(WebSocketMock).not.toHaveBeenCalled();
      await discover();
      expect(WebSocketMock).toHaveBeenCalledTimes(1);
      expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'connecting', host: '192.168.1.50' });
    });

    it('says what a 403 for the wrong role means, and keeps retrying', async () => {
      await discover();
      vi.useFakeTimers();
      try {
        refusal(403, { error: 'peer_role_not_allowed' });
        await vi.waitFor(() => expect(annexClient.getSatellite(FP)?.problem?.code).toBe('wrong-role'));
        expect(annexClient.getSatellite(FP)?.problem?.action).toBe('Pair again from this computer to control it.');
      } finally { vi.useRealTimers(); }
    });

    it('retries after any other refusal', async () => {
      await discover();
      vi.useFakeTimers();
      try {
        refusal(503, { error: 'busy' });
        await vi.waitFor(() => expect(annexClient.getSatellite(FP)?.problem?.code).toBe('tls-unavailable'));
        expect(annexClient.getSatellite(FP)?.lastError).toMatch(/couldn't start its secure connection\. Turn Annex off and on there/);
        expect(annexClient.getSatellite(FP)?.needsPairing).toBeUndefined();
        vi.advanceTimersByTime(120_000);
        expect(WebSocketMock.mock.calls.length).toBeGreaterThan(1);
      } finally { vi.useRealTimers(); }
    });

    it('stops reconnecting when the satellite closes the socket because the pairing was removed', async () => {
      await discover();
      const socket = sockets[0];
      socket.handlers.open();
      vi.useFakeTimers();
      try {
        socket.handlers.close(4401, Buffer.from('peer_not_paired'));
        expect(annexClient.getSatellite(FP)).toMatchObject({ needsPairing: true, lastError: expect.stringMatching(/no longer paired/) });
        vi.advanceTimersByTime(120_000);
        expect(WebSocketMock).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });

    it('treats an expired satellite certificate as needing pairing again', async () => {
      await discover();
      sockets[0].handlers.error(Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }));
      expect(annexClient.getSatellite(FP)).toMatchObject({ needsPairing: true, lastError: expect.stringMatching(/expired/) });
    });

    it('stops on another certificate at the address, and tries once more only at a newly announced address', async () => {
      await discover('192.168.1.50');
      vi.useFakeTimers();
      try {
        sockets[0].handlers.error(Object.assign(new Error('Peer certificate does not match the pinned certificate'), { code: 'ERR_ANNEX_PIN_MISMATCH' }));
        expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', needsPairing: true, lastError: expect.stringMatching(/different certificate/) });
        vi.advanceTimersByTime(120_000);
        expect(WebSocketMock).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
      await bonjourFindCallback!(makeService({ addresses: ['192.168.1.50'] }));
      expect(WebSocketMock).toHaveBeenCalledTimes(1);
      await bonjourFindCallback!(makeService({ addresses: ['10.9.9.9'] }));
      expect(WebSocketMock).toHaveBeenCalledTimes(2);
      expect(WebSocketMock.mock.calls.at(-1)![0]).toBe('wss://10.9.9.9:9000/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
    });

    it('waits for a retry when the satellite certificate is not valid yet (a clock difference)', async () => {
      await discover();
      vi.useFakeTimers();
      try {
        sockets[0].handlers.error(Object.assign(new Error('certificate is not yet valid'), { code: 'CERT_NOT_YET_VALID' }));
        expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', lastError: expect.stringMatching(/date and time/) });
        expect(annexClient.getSatellite(FP)?.needsPairing).toBeUndefined();
        vi.advanceTimersByTime(120_000);
        expect(WebSocketMock).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
      annexClient.retry(FP);
      expect(WebSocketMock).toHaveBeenCalledTimes(2);
    });

    it('treats a REST 401 needs_pairing or peer_not_paired like the same refusal on the WebSocket', async () => {
      await discover();
      sockets[0].handlers.open();
      vi.mocked(https.request).mockImplementationOnce(((_url: string, _options: unknown, cb: any) => {
        const req = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn(), write: vi.fn(), end: () => {
          const res = Object.assign(new EventEmitter(), { statusCode: 401 });
          cb(res);
          res.emit('data', Buffer.from(JSON.stringify({ error: 'peer_not_paired', message: 'x' })));
          res.emit('end');
        } });
        return req;
      }) as any);
      await expect(annexClient.requestGroupProjectGet(FP, 'gp_1')).rejects.toThrow(/401/);
      expect(annexClient.getSatellite(FP)).toMatchObject({ needsPairing: true, lastError: expect.stringMatching(/no longer paired/) });
    });

    it('notes a 401 refusal on a direct buffer read through the shared request (#4406)', async () => {
      await discover();
      sockets[0].handlers.open();
      vi.mocked(https.request).mockImplementationOnce(((_url: string, _options: unknown, cb: any) => {
        const req = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn(), write: vi.fn(), end: () => {
          const res = Object.assign(new EventEmitter(), { statusCode: 401, headers: {} });
          cb(res);
          res.emit('data', Buffer.from(JSON.stringify({ error: 'needs_pairing', message: 'x' })));
          res.emit('end');
        } });
        return req;
      }) as any);
      await annexClient.requestPtyBufferSnapshot(FP, 'agent-401');
      expect(https.get).not.toHaveBeenCalled();
      expect(annexClient.getSatellite(FP)).toMatchObject({ needsPairing: true });
    });

    it('never moves a connected satellite to an address discovery announces', async () => {
      await discover('192.168.1.50');
      sockets[0].handlers.open();
      expect(annexClient.getSatellite(FP)?.state).toBe('connected');
      await bonjourFindCallback!(makeService({ addresses: ['10.9.9.9'] }));
      expect(annexClient.getSatellite(FP)?.host).toBe('192.168.1.50');
      expect(WebSocketMock).toHaveBeenCalledTimes(1);
    });

    it('tries an announced address while disconnected, through the same pin', async () => {
      await discover('192.168.1.50');
      sockets[0].handlers.error(new Error('ECONNREFUSED'));
      await bonjourFindCallback!(makeService({ addresses: ['10.9.9.9'] }));
      expect(WebSocketMock.mock.calls.at(-1)![0]).toBe('wss://10.9.9.9:9000/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      expect(WebSocketMock.mock.calls.at(-1)![1]).toMatchObject({ pinned: true });
    });

    it('builds every outbound connection from pinned options (source check)', async () => {
      const fs = await import('fs');
      const path = await import('path');
      const source = fs.readFileSync(path.join(__dirname, 'annex-client.ts'), 'utf8');
      // The client's transport (#4406): its direct request spreads the route's options, which the client pins.
      const transport = fs.readFileSync(path.join(__dirname, 'annex-request.ts'), 'utf8');
      const outboundCalls = (text: string) => {
        const isComment = (index: number) => /^\s*(\*|\/\/)/.test(text.slice(text.lastIndexOf('\n', index) + 1, index));
        return [...text.matchAll(/(https\.(get|request)|new WebSocket)\(/g)].filter((m) => !isComment(m.index!));
      };
      for (const text of [source, transport]) {
        expect(text).not.toMatch(/rejectUnauthorized:\s*false/);
        expect(text).not.toMatch(/createTlsClientOptions/);
      }
      // Requests start only in the transport module (#4406; the lint rule bans http(s).get/request here):
      // no file that asks another computer imports http or https except for types, or turns the certificate check off.
      const askers = fs.readdirSync(__dirname).filter((f) => /^annex-(client.*|.+-client|(host|parity)-call)\.ts$/.test(f) && !/\.(test|qa)\.ts$/.test(f));
      expect(askers).toEqual(expect.arrayContaining(['annex-client.ts', 'annex-connections-client.ts', 'annex-host-call.ts', 'annex-parity-call.ts']));
      for (const name of askers) {
        const text = fs.readFileSync(path.join(__dirname, name), 'utf8');
        expect(text, name).not.toMatch(/^import (?!type )[^;]*from ['"](node:)?https?['"]/m);
        expect(text, name).not.toMatch(/rejectUnauthorized:\s*false/);
      }
      const calls = outboundCalls(source);
      // Only the socket is left (#4406): every request is made in annex-request.ts. It is checked below.
      expect(calls.length).toBeGreaterThanOrEqual(1);
      for (const call of calls) {
        expect(source.slice(Math.max(0, call.index! - 700), call.index! + 200)).toContain('...tlsOptions');
      }
      const transportCalls = outboundCalls(transport);
      expect(transportCalls.length).toBeGreaterThanOrEqual(2); // the routed request and the pairing post
      for (const call of transportCalls) {
        expect(transport.slice(call.index!, call.index! + 200)).toMatch(/\.\.\.(route\.)?tlsOptions,/);
      }
      // The pins handed to requestOverRoute and pinnedPost are checked in annex-client.ts only. A new caller elsewhere needs this check extended to its file.
      const callers: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(file);
          else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && /\b(requestOverRoute|pinnedPost)\(/.test(fs.readFileSync(file, 'utf8'))) callers.push(path.relative(__dirname, file));
        }
      };
      walk(path.join(__dirname, '..'));
      expect(callers.sort()).toEqual(['annex-client.ts', 'annex-request.ts']);
      const directRoutes = [...source.matchAll(/via: 'direct', host: [^}]*tlsOptions: ([^,}]+)/g)].map((m) => m[1].trim());
      expect(directRoutes.length).toBeGreaterThan(0);
      for (const value of directRoutes) expect(value).toMatch(/^(tlsOptions|pinnedTlsOptionsFor\()/);
      const assignments = [...source.matchAll(/const tlsOptions = ([^;]+);/g)].map((m) => m[1]);
      expect(assignments.length).toBeGreaterThan(0);
      for (const value of assignments) expect(value).toMatch(/^(pinnedTlsOptionsFor|annexTls\.createPinnedTlsClientOptions)\(/);
      expect(source).toMatch(/function pinnedJsonPost\(host: string, port: number, urlPath: string, tlsOptions: tls\.ConnectionOptions/);
    });
  });

  describe('reachability (#3058)', () => {
    const FP = 'cc:03:cc:03';
    const base = { fingerprint: FP, alias: 'Studio', icon: 'server', color: 'green', publicKey: 'sat-pk', pairedAt: '2026-01-01',
      lastSeen: '2026-01-01', role: 'satellite' as const, tlsCertificateFingerprint: 'AB:CD', tlsCertificatePem: 'SATELLITE-PEM' };
    let sockets: Array<{ url: string; handlers: Record<string, (...args: any[]) => void> }>;
    let peer: Record<string, unknown>;

    beforeEach(() => {
      sockets = [];
      peer = { ...base, knownHosts: ['10.0.0.4', '10.0.0.5'], mainPort: 9443 };
      WebSocketMock.mockImplementation(function (this: any, url: string) {
        const handlers: Record<string, (...args: any[]) => void> = {};
        Object.assign(this, { url, handlers, readyState: WebSocketMock.OPEN, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn(),
          removeListener: vi.fn(), on: vi.fn((event: string, cb: any) => { handlers[event] = cb; return this; }) });
        sockets.push(this);
        return this;
      });
      vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === FP ? { ...peer } : undefined) as any);
      vi.mocked(annexPeers.listPeers).mockImplementation(() => [{ ...peer }] as any);
    });

    const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

    it('probes an introduced desktop over membership only, retries, then connects after confirmation', async () => {
      vi.useFakeTimers();
      const channel = await import('./annex-network-channel');
      peer = { ...peer, role: 'member', networkPending: true };
      annexClient.startClient();
      expect(sockets).toHaveLength(0);
      expect(channel.connectTo).toHaveBeenCalledWith(FP, '10.0.0.4', 9443, expect.objectContaining({ pinned: true }));
      await vi.advanceTimersByTimeAsync(300);
      expect(channel.connectTo).toHaveBeenLastCalledWith(FP, '10.0.0.5', 9443, expect.anything());
      expect(sockets).toHaveLength(0);
      peer = { ...peer, networkPending: undefined };
      annexClient.connect(FP);
      expect(sockets.map((s) => s.url)).toEqual(['wss://10.0.0.5:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1']);
      vi.useRealTimers();
    });

    it.each([['out', 'in'], ['in', 'out']])('keeps pending probes alive when channels close %s then %s', async (first, last) => {
      vi.useFakeTimers();
      const channel = await import('./annex-network-channel');
      const open = new Set(['in', 'out']);
      vi.mocked(channel.hasChannel).mockImplementation(() => open.size > 0);
      peer = { ...peer, role: 'member', networkPending: true };
      annexClient.startClient();
      expect(channel.connectTo).not.toHaveBeenCalled();
      open.delete(first);
      await vi.advanceTimersByTimeAsync(300);
      expect(channel.connectTo).not.toHaveBeenCalled();
      open.delete(last);
      await vi.advanceTimersByTimeAsync(2000);
      expect(channel.connectTo).toHaveBeenCalled();
      expect(sockets).toHaveLength(0);
    });

    it('connects to a paired satellite at its remembered address at startup, without waiting for discovery', () => {
      annexClient.startClient();
      expect(sockets.map((x) => x.url)).toEqual(['wss://10.0.0.4:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1']);
      expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'connecting', host: '10.0.0.4', mainPort: 9443 });
    });

    it('connects to a satellite reachable only by a typed host', () => {
      peer = { ...base, typedHost: 'studio.tail1234.ts.net', mainPort: 9443 };
      annexClient.startClient();
      expect(sockets.map((x) => x.url)).toEqual(['wss://studio.tail1234.ts.net:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1']);
    });

    it('leaves a satellite with no address at all to discovery, and one that needs pairing alone', () => {
      peer = { ...base };
      annexClient.startClient();
      vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(true);
      peer = { ...base, knownHosts: ['10.0.0.4'], mainPort: 9443 };
      annexClient.startClient();
      expect(sockets).toHaveLength(0);
    });

    it('remembers where it was reached', () => {
      annexClient.startClient();
      sockets[0].handlers.open();
      expect(annexPeers.noteReached).toHaveBeenCalledWith(FP, '10.0.0.4', 9443);
    });

    it.each([
      [0, [500, 1000, 2000, 4000, 8000, 15000, 15000]],
      [0.5, [1000, 2000, 4000, 8000, 16000, 30000, 30000]],
      [0.999999, [1500, 3000, 6000, 12000, 24000, 30000, 30000]],
    ] as const)('backs off handshake timeouts with jitter %s and a hard 30s ceiling', async (jitter, delays) => {
      vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(jitter);
      peer = { ...base, knownHosts: ['10.0.0.4'], mainPort: 9443 };
      annexClient.startClient();
      for (const delay of delays) {
        const count = sockets.length;
        sockets.at(-1)!.handlers.error(new Error('Opening handshake has timed out'));
        await vi.advanceTimersByTimeAsync(delay - 1); expect(sockets).toHaveLength(count);
        await vi.advanceTimersByTimeAsync(1); expect(sockets).toHaveLength(count + 1);
      }
    });

    it('keeps pending backoff when discovery repeats the same endpoint', async () => {
      vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0.5);
      peer = { ...base, knownHosts: ['10.0.0.4'], mainPort: 9000 };
      mockHttpGetIdentity({ fingerprint: FP, alias: 'Studio', publicKey: 'sat-pk' });
      annexClient.startClient(); sockets[0].handlers.error(new Error('Opening handshake has timed out'));
      await bonjourFindCallback!(makeService({ addresses: ['10.0.0.4'] }));
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(999); expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1); expect(sockets).toHaveLength(2);
    });

    it.each(['retry', 'wake', 'connect'] as const)('resets backoff and retires the old timer on explicit %s', async action => {
      vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0.5);
      peer = { ...base, knownHosts: ['10.0.0.4'], mainPort: 9443 };
      annexClient.startClient();
      for (const delay of [1000, 2000, 4000]) {
        sockets.at(-1)!.handlers.error(refused()); await vi.advanceTimersByTimeAsync(delay);
      }
      sockets.at(-1)!.handlers.error(refused()); // An 8s timer is pending.
      const count = sockets.length;
      if (action === 'wake') annexClient.resumeAllConnections();
      else if (action === 'retry') annexClient.retry(FP);
      else annexClient.connect(FP);
      expect(sockets).toHaveLength(count + 1);
      sockets.at(-1)!.handlers.error(refused());
      await vi.advanceTimersByTimeAsync(999); expect(sockets).toHaveLength(count + 1);
      await vi.advanceTimersByTimeAsync(1); expect(sockets).toHaveLength(count + 2);
    });

    it('resets backoff on an accepted snapshot, rather than an unfinished open socket', async () => {
      vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0.5);
      peer = { ...base, knownHosts: ['10.0.0.4'], mainPort: 9443 };
      annexClient.startClient();
      for (const delay of [1000, 2000, 4000]) {
        sockets.at(-1)!.handlers.error(refused()); await vi.advanceTimersByTimeAsync(delay);
      }
      sockets.at(-1)!.handlers.open(); sockets.at(-1)!.handlers.error(refused());
      const count = sockets.length;
      await vi.advanceTimersByTimeAsync(7999); expect(sockets).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1); expect(sockets).toHaveLength(count + 1);
      const current = sockets.at(-1)!; current.handlers.open();
      current.handlers.message(JSON.stringify({ type: 'snapshot', payload: {
        protocolVersion: 2, snapshotVersions: { min: 2, max: 2 }, projects: [], lastSeq: 1,
      } }));
      expect(annexClient.getSatellite(FP)?.snapshot?.lastSeq).toBe(1);
      current.handlers.error(refused());
      await vi.advanceTimersByTimeAsync(1000); expect(sockets).toHaveLength(count + 2);
    });

    it('tries each address in turn, then backs off and keeps retrying', async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      annexClient.startClient();
      sockets[0].handlers.error(refused());
      await vi.advanceTimersByTimeAsync(300);
      expect(sockets.map((x) => x.url)).toEqual(['wss://10.0.0.4:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1', 'wss://10.0.0.5:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1']);
      // Both failed: wait for the backoff (1s at attempt one), then start over at the first.
      sockets[1].handlers.error(refused());
      await vi.advanceTimersByTimeAsync(300);
      expect(sockets).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sockets[2].url).toBe('wss://10.0.0.4:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      // And it doesn't stop after one round.
      sockets[2].handlers.error(refused());
      await vi.advanceTimersByTimeAsync(300);
      sockets[3].handlers.error(refused());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sockets.length).toBeGreaterThanOrEqual(5);
    });

    it('reconnects through a saved forward without borrowing its port for direct hosts', async () => {
      vi.useFakeTimers();
      peer = { ...base, knownHosts: ['127.0.0.1', '10.0.0.4'], hostPorts: { '127.0.0.1': 7443, '10.0.0.4': 9443 }, mainPort: 9443 };
      annexClient.startClient();
      expect(sockets[0].url).toBe('wss://127.0.0.1:7443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      sockets[0].handlers.error(refused());
      expect(annexClient.getSatellite(FP)?.lastError).toMatch(/local forward is running/);
      expect(annexClient.getSatellite(FP)?.problem?.action).toMatch(/local forward is running/);
      await vi.advanceTimersByTimeAsync(250);
      expect(sockets[1].url).toBe('wss://10.0.0.4:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
    });

    it('reaches the legacy direct port after an older build leaves a stale per-host port', async () => {
      vi.useFakeTimers();
      peer = {
        ...base, knownHosts: ['10.0.0.4', '127.0.0.1'],
        hostPorts: { '10.0.0.4': 9443, '127.0.0.1': 7443 }, mainPort: 9000,
      };
      annexClient.startClient();
      expect(sockets[0].url).toBe('wss://10.0.0.4:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      sockets[0].handlers.error(refused());
      await vi.advanceTimersByTimeAsync(250);
      expect(sockets[1].url).toBe('wss://10.0.0.4:9000/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      sockets[1].handlers.open();
      expect(annexPeers.noteReached).toHaveBeenLastCalledWith(FP, '10.0.0.4', 9000);
    });

    it('picks a routable address from an announcement, IPv6 when that is all there is, never link-local', async () => {
      peer = { ...base };
      mockHttpGetIdentity({ fingerprint: FP, alias: 'Studio', icon: 'server', color: 'green', publicKey: 'sat-pk' });
      annexClient.startClient();
      await bonjourFindCallback!(makeService({ addresses: ['fe80::1', '2001:db8::5'], referer: { address: 'fe80::1' } }));
      expect(sockets.map((x) => x.url)).toEqual(['wss://[2001:db8::5]:9000/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1']);
    });

    it('remembers an address the device announced as shared, and a known one without saying so (#3608)', async () => {
      peer = { ...base };
      mockHttpGetIdentity({ fingerprint: FP, alias: 'Studio', icon: 'server', color: 'green', publicKey: 'sat-pk' });
      annexClient.startClient();
      await bonjourFindCallback!(makeService({ addresses: ['192.168.1.77'], referer: { address: '192.168.1.77' } }));
      sockets.at(-1)!.handlers.open();
      expect(annexPeers.noteReached).toHaveBeenLastCalledWith(FP, '192.168.1.77', 9000, 'discovered');
    });

    /** Saving a checked route updates the peer the way the real store does. */
    const committing = () => vi.mocked(annexPeers.commitVerifiedRoute).mockImplementation((_fp, _trust, host) => { peer = { ...peer, typedHost: host }; return true; });

    it('takes a typed host, refuses one that is not a host, and tries it at once', async () => {
      peer = { ...base, mainPort: 9443 };
      annexClient.startClient();
      expect(await annexClient.setSatelliteHost(FP, 'https://studio')).toEqual({ ok: false, error: expect.stringMatching(/name or address/) });
      expect(annexPeers.commitVerifiedRoute).not.toHaveBeenCalled();
      committing();
      expect(await annexClient.setSatelliteHost(FP, 'studio.tail1234.ts.net')).toEqual({ ok: true });
      expect(annexTls.verifyPinnedEndpoint).toHaveBeenCalledWith('studio.tail1234.ts.net', 9443, { pinned: true }, annexClient.ROUTE_CHECK_TIMEOUT_MS);
      expect(annexPeers.commitVerifiedRoute).toHaveBeenCalledWith(FP, expect.objectContaining({ fingerprint: FP, tlsCertificateFingerprint: 'AB:CD' }), 'studio.tail1234.ts.net:9443', 'studio.tail1234.ts.net');
      expect(sockets.at(-1)!.url).toBe('wss://studio.tail1234.ts.net:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      expect(annexClient.satelliteAddress(FP)).toBe('studio.tail1234.ts.net:9443');
      expect(await annexClient.setSatelliteHost(FP, '')).toEqual({ ok: true });
      expect(annexPeers.setTypedHost).toHaveBeenLastCalledWith(FP, undefined);
    });

    it('can reuse a remembered address-specific port when no legacy default is stored', async () => {
      peer = { ...base, knownHosts: ['127.0.0.1'], hostPorts: { '127.0.0.1': 7443 } };
      expect(await annexClient.setSatelliteHost(FP, '127.0.0.1')).toEqual({ ok: true });
      expect(annexTls.verifyPinnedEndpoint).toHaveBeenCalledWith('127.0.0.1', 7443, expect.anything(), expect.any(Number));
    });

    describe('saving a route against the real peer store (#3608)', () => {
      const PEER_FNS = ['getPeer', 'listPeers', 'trustOf', 'commitVerifiedRoute', 'peerNeedsPairing', 'addPeer', 'setTypedHost'] as const;
      let real: typeof import('./annex-peers');
      const savedEnv = { ...process.env };

      beforeEach(async () => {
        // The store keeps peers in memory only for an isolated session, so no file is touched.
        Object.assign(process.env, { CLUBHOUSE_ANNEX_EPHEMERAL: '1', CLUBHOUSE_ANNEX_LOOPBACK_ONLY: '1', CLUBHOUSE_USER_DATA: '/tmp/annex-route-cas-test' });
        real = await vi.importActual<typeof import('./annex-peers')>('./annex-peers');
        real.resetForTests();
        for (const fn of PEER_FNS) vi.mocked(annexPeers[fn] as (...a: unknown[]) => unknown).mockImplementation(real[fn] as (...a: unknown[]) => unknown);
        real.addPeer({ ...base, role: 'member', kind: 'desktop', pairingId: 'pairing-1', typedHost: '127.0.0.1:7443', knownHosts: ['10.0.0.4'], mainPort: 9443 } as never);
      });

      afterEach(() => {
        real.resetForTests();
        process.env = { ...savedEnv };
        // Back to the defaults the rest of this file expects.
        for (const fn of PEER_FNS) vi.mocked(annexPeers[fn] as (...a: unknown[]) => unknown).mockReset();
        vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(false);
        vi.mocked(annexPeers.listPeers).mockReturnValue([]);
        vi.mocked(annexPeers.commitVerifiedRoute).mockReturnValue(true);
        vi.mocked(annexPeers.setTypedHost).mockReturnValue(true);
        vi.mocked(annexPeers.trustOf).mockImplementation((p) => ({
          fingerprint: p.fingerprint, publicKey: p.publicKey, pairedAt: p.pairedAt,
          tlsCertificateFingerprint: p.tlsCertificateFingerprint, pairingId: p.pairingId,
        }));
      });

      it.each([
        ['its pinned certificate', { tlsCertificateFingerprint: 'EF:EF', tlsCertificatePem: 'OTHER-PEM' }],
        ['its pairing', { pairingId: 'pairing-2' }],
        ['its join time', { pairedAt: '2026-02-01' }],
      ])('rejects the save when %s changes while the address is checked, keeping the old address', async (_what, change) => {
        vi.mocked(annexTls.verifyPinnedEndpoint).mockImplementationOnce(async () => {
          real.addPeer({ ...real.getPeer(FP)!, ...change });
        });
        const result = await annexClient.setSatelliteHost(FP, '127.0.0.1:7555');
        expect(result).toEqual({ ok: false, error: expect.stringMatching(/changed while its address was checked/) });
        expect(real.getPeer(FP)).toMatchObject({ typedHost: '127.0.0.1:7443', ...change });
        expect(real.getPeer(FP)?.typedHostCert).toBeUndefined();
      });

      it.each(['default', 'per-host'] as const)('saves the exact verified endpoint when the %s port changes during and after its probe', async (source) => {
        if (source === 'per-host') real.addPeer({ ...real.getPeer(FP)!, hostPorts: { 'studio.local': 9443 } });
        vi.mocked(annexTls.verifyPinnedEndpoint).mockImplementationOnce(async () => {
          real.addPeer({ ...real.getPeer(FP)!, mainPort: 9555, hostPorts: { 'studio.local': 9555 } });
        });
        expect(await annexClient.setSatelliteHost(FP, 'studio.local')).toEqual({ ok: true });
        expect(annexTls.verifyPinnedEndpoint).toHaveBeenCalledWith('studio.local', 9443, expect.anything(), expect.any(Number));
        expect(real.getPeer(FP)).toMatchObject({ typedHost: 'studio.local:9443', typedHostCert: 'AB:CD' });
        // No membership or trust change is needed to move a fallback again after the verified save.
        real.addPeer({ ...real.getPeer(FP)!, mainPort: 9666, hostPorts: { 'studio.local': 9666 } });
        const saved = real.getPeer(FP)!;
        const { reachCandidates } = await import('./annex-reach');
        expect(reachCandidates({ typed: saved.typedHost, ports: saved.hostPorts, port: saved.mainPort }))
          .toEqual([{ host: 'studio.local', port: 9443, source: 'typed' }]);
      });

      it('persists an inferred IPv6 port with brackets so the checked endpoint remains unambiguous', async () => {
        expect(await annexClient.setSatelliteHost(FP, '2001:db8::5')).toEqual({ ok: true });
        expect(real.getPeer(FP)?.typedHost).toBe('[2001:db8::5]:9443');
      });

      describe.each([3, 5])('a forward-only mesh of %i computers (#3608)', (machines) => {
        // This machine plus the others; each other computer is a target with its own Annex port.
        const targets = Array.from({ length: machines - 1 }, (_, i) => ({
          fingerprint: Array(16).fill((0x40 + i).toString(16)).join(':'), alias: `Target ${i + 1}`, port: 7501 + i,
        }));
        const addTargets = () => {
          for (const t of targets) {
            real.addPeer({ ...base, fingerprint: t.fingerprint, alias: t.alias, role: 'member', kind: 'desktop', pairingId: `pairing-${t.alias}`, knownHosts: [], mainPort: t.port } as never);
          }
        };

        it('saves one route to each other computer on distinct local ports, none of them its own', async () => {
          addTargets();
          annexClient.setOwnListenerPortsProvider(() => ({ mainPort: 7443, pairingPort: 7444 }));
          for (const t of targets) {
            expect(await annexClient.setSatelliteHost(t.fingerprint, `127.0.0.1:${t.port}`)).toEqual({ ok: true });
          }
          for (const t of targets) {
            expect(real.getPeer(t.fingerprint)).toMatchObject({ typedHost: `127.0.0.1:${t.port}`, privateHosts: expect.arrayContaining(['127.0.0.1']) });
          }
          // N-1 routes from this machine, one per other computer.
          expect(targets.filter((t) => real.getPeer(t.fingerprint)?.typedHost)).toHaveLength(machines - 1);
        });

        it("refuses a second computer on a local port already used, naming the first, and one on this computer's own port", async () => {
          addTargets();
          annexClient.setOwnListenerPortsProvider(() => ({ mainPort: 7443, pairingPort: 7444 }));
          const [first, second] = targets;
          expect((await annexClient.setSatelliteHost(first.fingerprint, `127.0.0.1:${first.port}`)).ok).toBe(true);
          expect(await annexClient.setSatelliteHost(second.fingerprint, `localhost:${first.port}`)).toEqual({
            ok: false, error: expect.stringMatching(new RegExp(`Port ${first.port} on this computer is already saved for ${first.alias}`)),
          });
          expect(await annexClient.setSatelliteHost(second.fingerprint, '127.0.0.1:7443')).toEqual({
            ok: false, error: expect.stringMatching(/Port 7443 is this computer's own Annex port/),
          });
          expect(real.getPeer(second.fingerprint)?.typedHost).toBeUndefined();
        });
      });

      it('saves when nothing changed, recording the certificate it was checked against', async () => {
        expect(await annexClient.setSatelliteHost(FP, '127.0.0.1:7555')).toEqual({ ok: true });
        expect(real.getPeer(FP)).toMatchObject({ typedHost: '127.0.0.1:7555', typedHostCert: 'AB:CD', privateHosts: expect.arrayContaining(['127.0.0.1']), pairingId: 'pairing-1' });
      });
    });

    describe('saved routes (#3608)', () => {
      it('checks the pinned certificate before saving, and keeps the old route when it does not match', async () => {
        peer = { ...base, typedHost: '127.0.0.1:7443', knownHosts: ['10.0.0.4'], mainPort: 9443 };
        vi.mocked(annexTls.verifyPinnedEndpoint).mockRejectedValueOnce(mismatch());
        const result = await annexClient.setSatelliteHost(FP, '127.0.0.1:7555');
        expect(result).toEqual({ ok: false, error: expect.stringMatching(/showed a different certificate\. Nothing was changed/) });
        expect(annexPeers.commitVerifiedRoute).not.toHaveBeenCalled();
        expect(annexPeers.setTypedHost).not.toHaveBeenCalled();
        expect(peer.typedHost).toBe('127.0.0.1:7443');
      });

      it('keeps the old route when the new address cannot be reached in time', async () => {
        peer = { ...base, typedHost: '127.0.0.1:7443', mainPort: 9443 };
        vi.mocked(annexTls.verifyPinnedEndpoint).mockRejectedValueOnce(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' }));
        const result = await annexClient.setSatelliteHost(FP, '127.0.0.1:7555');
        expect(result.ok).toBe(false);
        expect(annexPeers.commitVerifiedRoute).not.toHaveBeenCalled();
      });

      it('saves nothing when the pairing changed while the address was checked', async () => {
        peer = { ...base, mainPort: 9443 };
        vi.mocked(annexPeers.commitVerifiedRoute).mockReturnValueOnce(false);
        const result = await annexClient.setSatelliteHost(FP, '127.0.0.1:7555');
        expect(result).toEqual({ ok: false, error: expect.stringMatching(/changed while its address was checked/) });
        expect(sockets).toHaveLength(0);
      });

      it('adds a route for an existing member with no pairing and no membership change', async () => {
        peer = { ...base, role: 'member', kind: 'desktop', pairingId: 'pairing-1', mainPort: 9443 };
        committing();
        expect(await annexClient.setSatelliteHost(FP, '127.0.0.1:7555')).toEqual({ ok: true });
        expect(annexTls.probePeerCertificate).not.toHaveBeenCalled();
        expect(annexPeers.addPeer).not.toHaveBeenCalled();
        const membershipMod = await import('./annex-network-membership');
        expect(membershipMod.noteLocalJoin).not.toHaveBeenCalled();
        expect(peer.pairingId).toBe('pairing-1');
      });

      it("refuses this computer's own Annex port without touching any listener", async () => {
        peer = { ...base, mainPort: 9443 };
        annexClient.setOwnListenerPortsProvider(() => ({ mainPort: 7443, pairingPort: 7444 }));
        const own = await annexClient.setSatelliteHost(FP, '127.0.0.1:7443');
        expect(own).toEqual({ ok: false, error: expect.stringMatching(/Port 7443 is this computer's own Annex port/) });
        expect(await annexClient.setSatelliteHost(FP, 'localhost:7444')).toMatchObject({ ok: false });
        expect(annexTls.verifyPinnedEndpoint).not.toHaveBeenCalled();
        // With Annex not listening, nothing of its own is on that port, so only the check decides.
        annexClient.setOwnListenerPortsProvider(() => ({}));
        expect((await annexClient.setSatelliteHost(FP, '127.0.0.1:7443')).ok).toBe(true);
        expect(annexTls.verifyPinnedEndpoint).toHaveBeenCalledWith('127.0.0.1', 7443, expect.anything(), expect.any(Number));
      });

      it('refuses a local port already saved for another computer, naming it', async () => {
        peer = { ...base, mainPort: 9443 };
        vi.mocked(annexPeers.listPeers).mockReturnValue([
          { ...base, fingerprint: 'other', alias: 'Laptop', typedHost: '127.0.0.1:7555' } as any,
        ]);
        const result = await annexClient.setSatelliteHost(FP, '[::1]:7555');
        expect(result).toEqual({ ok: false, error: expect.stringMatching(/Port 7555 on this computer is already saved for Laptop/) });
        expect(annexTls.verifyPinnedEndpoint).not.toHaveBeenCalled();
        // A direct address on that port is a different machine's port: no collision.
        expect((await annexClient.setSatelliteHost(FP, '10.0.0.9:7555')).ok).toBe(true);
      });

      it('refuses while the device needs pairing again', async () => {
        peer = { ...base, mainPort: 9443 };
        vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(true);
        expect(await annexClient.setSatelliteHost(FP, '127.0.0.1:7555')).toEqual({ ok: false, error: expect.stringMatching(/Pair with Studio again first/) });
        expect(annexTls.verifyPinnedEndpoint).not.toHaveBeenCalled();
      });

      it('keeps "showed a different certificate" when the pairing changed during the check, even though the address passed', async () => {
        peer = { ...base, knownHosts: ['10.0.0.4'], mainPort: 9443 };
        annexClient.startClient();
        sockets[0].handlers.error(mismatch());
        expect(annexClient.getSatellite(FP)?.needsPairing).toBe(true);
        vi.mocked(annexPeers.commitVerifiedRoute).mockReturnValueOnce(false);
        expect((await annexClient.setSatelliteHost(FP, 'studio.tail1234.ts.net')).ok).toBe(false);
        expect(annexClient.getSatellite(FP)).toMatchObject({ needsPairing: true, problem: { code: 'cert-mismatch' } });
        expect(sockets).toHaveLength(1);
      });

      it('keeps "showed a different certificate" when the new address fails its check', async () => {
        peer = { ...base, knownHosts: ['10.0.0.4'], mainPort: 9443 };
        annexClient.startClient();
        sockets[0].handlers.error(mismatch());
        expect(annexClient.getSatellite(FP)?.needsPairing).toBe(true);
        vi.mocked(annexTls.verifyPinnedEndpoint).mockRejectedValueOnce(mismatch());
        expect((await annexClient.setSatelliteHost(FP, 'studio.tail1234.ts.net')).ok).toBe(false);
        expect(annexClient.getSatellite(FP)).toMatchObject({ needsPairing: true, problem: { code: 'cert-mismatch' } });
        expect(sockets).toHaveLength(1);
      });

      it('after a restart with no discovery, reconnects through the saved forward, and again after it drops and returns', async () => {
        vi.useFakeTimers();
        peer = { ...base, role: 'member', kind: 'desktop', typedHost: '127.0.0.1:7555', mainPort: 9443 };
        annexClient.startClient();
        expect(sockets[0].url).toBe('wss://127.0.0.1:7555/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
        sockets[0].handlers.open();
        expect(annexClient.getSatellite(FP)?.state).toBe('connected');
        // The forward drops: refused, and the advice names the local forward.
        sockets[0].handlers.close(1006, Buffer.from(''));
        await vi.advanceTimersByTimeAsync(5_000);
        sockets.at(-1)!.handlers.error(refused());
        expect(annexClient.getSatellite(FP)?.problem?.action).toMatch(/local forward is running/);
        expect(annexClient.getSatellite(FP)?.needsPairing).toBeFalsy();
        // It comes back: the same saved address is tried again and connects.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(sockets.at(-1)!.url).toBe('wss://127.0.0.1:7555/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
        sockets.at(-1)!.handlers.open();
        expect(annexClient.getSatellite(FP)?.state).toBe('connected');
      });

      it("says a loopback address on this computer's own port reaches this computer, not that it was reset", async () => {
        vi.useFakeTimers();
        annexClient.setOwnListenerPortsProvider(() => ({ mainPort: 7443, pairingPort: 7444 }));
        peer = { ...base, knownHosts: ['127.0.0.1', '10.0.0.4'], hostPorts: { '127.0.0.1': 7443, '10.0.0.4': 9443 }, mainPort: 9443 };
        annexClient.startClient();
        expect(sockets[0].url).toBe('wss://127.0.0.1:7443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
        sockets[0].handlers.error(mismatch());
        expect(annexClient.getSatellite(FP)).toMatchObject({ state: 'disconnected', problem: { code: 'own-listener', message: expect.stringMatching(/port 7443.*own Annex port/) } });
        expect(annexClient.getSatellite(FP)?.needsPairing).toBeFalsy();
        await vi.advanceTimersByTimeAsync(300);
        // The other address is still tried; a mismatch there alone does not stop reconnecting.
        expect(sockets[1].url).toBe('wss://10.0.0.4:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
        sockets[1].handlers.error(mismatch());
        expect(annexClient.getSatellite(FP)).toMatchObject({ needsPairing: true, problem: { code: 'cert-mismatch' } });
      });
    });

    const mismatch = () => Object.assign(new Error('pin'), { code: 'ERR_ANNEX_PIN_MISMATCH' });

    it('goes to an address announced during an attempt next, at once, instead of the stale one again', async () => {
      vi.useFakeTimers();
      mockHttpGetIdentity({ fingerprint: FP, alias: 'Studio', icon: 'server', color: 'green', publicKey: 'sat-pk' });
      annexClient.startClient();
      expect(sockets[0].url).toBe('wss://10.0.0.4:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      await bonjourFindCallback!(makeService({ addresses: ['192.168.1.77'], port: 9443 }));
      sockets[0].handlers.error(refused());
      await vi.advanceTimersByTimeAsync(300);
      expect(sockets.map((x) => x.url)).toEqual(['wss://10.0.0.4:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1', 'wss://192.168.1.77:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1']);
    });

    it('moves on when one of several addresses shows another certificate, and stops only when all do', async () => {
      vi.useFakeTimers();
      annexClient.startClient();
      sockets[0].handlers.error(mismatch());
      expect(annexClient.getSatellite(FP)?.needsPairing).toBeUndefined();
      await vi.advanceTimersByTimeAsync(300);
      expect(sockets[1].url).toBe('wss://10.0.0.5:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      sockets[1].handlers.error(mismatch());
      expect(annexClient.getSatellite(FP)).toMatchObject({ needsPairing: true, problem: { code: 'cert-mismatch' } });
    });

    it('a new address that shows the pinned certificate clears "showed a different certificate" and tries again', async () => {
      peer = { ...base, knownHosts: ['10.0.0.4'], mainPort: 9443 };
      annexClient.startClient();
      sockets[0].handlers.error(mismatch());
      expect(annexClient.getSatellite(FP)?.needsPairing).toBe(true);
      committing();
      expect((await annexClient.setSatelliteHost(FP, 'studio.tail1234.ts.net')).ok).toBe(true);
      expect(sockets.at(-1)!.url).toBe('wss://studio.tail1234.ts.net:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
    });

    it('asks for a port when it has never reached the satellite', async () => {
      peer = { ...base };
      expect(await annexClient.setSatelliteHost(FP, 'studio.local')).toEqual({ ok: false, error: expect.stringMatching(/add its port/) });
      expect(await annexClient.setSatelliteHost(FP, 'studio.local:9443')).toEqual({ ok: true });
    });

    it('saves a checked typed host without connecting while Connect to satellites is off', async () => {
      vi.mocked(annexSettings.getSettings).mockReturnValue({ enableServer: true, enableClient: false } as any);
      expect(await annexClient.setSatelliteHost(FP, 'studio.local')).toEqual({ ok: true });
      expect(annexPeers.commitVerifiedRoute).toHaveBeenCalledWith(FP, expect.anything(), 'studio.local:9443', 'studio.local');
      expect(sockets).toHaveLength(0);
    });

    it('keeps a typed address as typed: connecting through it is not remembered as a found address', () => {
      peer = { ...base, typedHost: 'studio:7000', mainPort: 9443 };
      annexClient.startClient();
      expect(sockets[0].url).toBe('wss://studio:7000/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1');
      sockets[0].handlers.open();
      expect(annexPeers.noteReached).not.toHaveBeenCalled();
      expect(annexPeers.updateLastSeen).toHaveBeenCalledWith(FP);
    });

    it('starts nothing more for a refusal that arrives after the client stopped', async () => {
      vi.useFakeTimers();
      annexClient.startClient();
      const res = Object.assign(new EventEmitter(), { statusCode: 503 });
      sockets[0].handlers['unexpected-response']({ destroy: vi.fn() }, res);
      annexClient.stopClient();
      res.emit('data', Buffer.from('{"error":"tls_unavailable"}'));
      res.emit('end');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sockets).toHaveLength(1);
    });

    it('opens the membership channel with the main connection, and closes it when that drops (#3060)', async () => {
      const channelMod = await import('./annex-network-channel');
      annexClient.startClient();
      sockets[0].handlers.open();
      expect(channelMod.connectTo).toHaveBeenCalledWith(FP, '10.0.0.4', 9443, expect.objectContaining({ pinned: true }), { keep: true });
      annexClient.disconnect(FP);
      expect(channelMod.closeFor).toHaveBeenCalledWith(FP, 'out');
      annexClient.stopClient();
      expect(channelMod.closeAll).toHaveBeenCalledWith('out');
    });

    it('connects a member waiting to be found as soon as it has an address (#3061)', () => {
      peer = { ...base, role: 'member' };
      annexClient.connect(FP);
      expect(annexClient.getSatellite(FP)?.state).toBe('discovering');
      expect(sockets).toHaveLength(0);
      peer = { ...base, role: 'member', knownHosts: ['10.0.0.8'], mainPort: 9443 };
      annexClient.connect(FP);
      expect(sockets.map((x) => x.url)).toEqual(['wss://10.0.0.8:9443/ws?client=desktop&streamScope=1&snapshotMin=2&snapshotMax=2&approvalFeatures=delete-review-mode,grant-change-review&iconRefs=1']);
    });

    it('forgetting a network member removes it everywhere first (#3061)', async () => {
      const membershipMod = await import('./annex-network-membership');
      annexClient.forgetSatellite(FP);
      expect(membershipMod.noteLocalRemoval).toHaveBeenCalledWith(FP);
    });

    it('never sets a typed host on a device that controls this machine', async () => {
      peer = { ...base, role: 'controller' };
      expect((await annexClient.setSatelliteHost(FP, 'studio')).ok).toBe(false);
    });

    it('does nothing on wake while Connect to satellites is off', () => {
      vi.mocked(annexSettings.getSettings).mockReturnValue({ enableServer: true, enableClient: false } as any);
      annexClient.resumeAllConnections();
      expect(sockets).toHaveLength(0);
      expect(mockBonjourInstance.find).not.toHaveBeenCalled();
    });
  });

  it.each([0, 1])('accepts exactly 16 KiB and rejects a response %i byte(s) beyond the cap', async (extra) => {
    const fingerprint = Array(16).fill('db').join(':');
    annexClient._addConnectedSatelliteForTesting(fingerprint);
    const limit = 16 * 1024;
    const value = 'é'.repeat((limit - 2) / 2);
    const bytes = Buffer.from(JSON.stringify(value) + ' '.repeat(extra));
    expect(bytes.byteLength).toBe(limit + extra);
    const response = Object.assign(new EventEmitter(), { statusCode: 200 });
    const request = Object.assign(new EventEmitter(), {
      write: vi.fn(), destroy: vi.fn((error: Error) => { request.emit('error', error); }), end: () => {},
    });
    vi.mocked(https.request).mockImplementation(((_url: string, _options: https.RequestOptions, callback: (res: unknown) => void) => {
      request.end = () => {
        callback(response);
        response.emit('data', bytes.subarray(0, limit - 1));
        response.emit('data', bytes.subarray(limit - 1));
        response.emit('end');
      };
      return request;
    }) as never);
    const result = annexClient.postToMachine(fingerprint, '/api/v1/network/handoff-capacity', {}, { maxResponseBytes: limit });
    if (extra) {
      await expect(result).rejects.toThrow('byte limit');
      expect(request.destroy).toHaveBeenCalledTimes(1);
    } else {
      expect(await result).toEqual({ status: 200, body: value });
      expect(request.destroy).not.toHaveBeenCalled();
    }
  });

  it('aborts a trickling capacity request at its total deadline even while response data keeps arriving', async () => {
    vi.useFakeTimers();
    const fingerprint = Array(16).fill('dc').join(':');
    annexClient._addConnectedSatelliteForTesting(fingerprint);
    let signal: AbortSignal | undefined;
    let chunks = 0;
    let interval: ReturnType<typeof setInterval>;
    const response = Object.assign(new EventEmitter(), { statusCode: 200 });
    const request = Object.assign(new EventEmitter(), {
      write: vi.fn(),
      destroy: vi.fn((error: Error) => { clearInterval(interval); request.emit('error', error); response.emit('error', error); }),
      end: () => {},
    });
    vi.mocked(https.request).mockImplementation(((_url: string, options: https.RequestOptions, callback: (res: unknown) => void) => {
      signal = options.signal;
      // Simulate Node's request AbortSignal behavior at the transport boundary.
      signal?.addEventListener('abort', () => request.destroy(new Error('request aborted')), { once: true });
      request.end = () => {
        callback(response);
        interval = setInterval(() => { chunks++; response.emit('data', Buffer.from(' ')); }, 100);
      };
      return request;
    }) as never);
    const pending = withCapacityDeadline((abortSignal) => annexClient.postToMachine(fingerprint,
      '/api/v1/network/handoff-capacity', {}, { signal: abortSignal }));
    const rejected = expect(pending).rejects.toThrow(/deadline|aborted/);
    await vi.advanceTimersByTimeAsync(CAPACITY_SAMPLE_TIMEOUT_MS - 1);
    expect(chunks).toBeGreaterThan(10);
    expect(request.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(signal?.aborted).toBe(true);
    expect(request.destroy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('chat across desktops (#2390)', () => {
    const FP = 'dd:04:dd:04';
    let requests: Array<{ url: string; method: string; body?: any }>;
    let answers: Array<{ status: number; body: object; headers?: Record<string, string>; hold?: (finish: () => void) => void }>;

    beforeEach(() => {
      requests = [];
      answers = [];
      vi.mocked(https.request).mockImplementation(((url: string, options: any, cb: any) => {
        let body: any;
        const req = Object.assign(new EventEmitter(), {
          setTimeout: vi.fn(), destroy: vi.fn(),
          write: (chunk: string) => { body = JSON.parse(chunk); },
          end: () => {
            requests.push({ url, method: options.method, body });
            const answer = answers.shift() ?? { status: 200, body: {} };
            const res = Object.assign(new EventEmitter(), { statusCode: answer.status, headers: answer.headers });
            const finish = () => {
              cb(res);
              res.emit('data', Buffer.from(JSON.stringify(answer.body)));
              res.emit('end');
            };
            if (answer.hold) answer.hold(finish); else finish();
          },
        });
        return req;
      }) as any);
      annexClient._addConnectedSatelliteForTesting(FP);
    });

    describe('DESK16 selected remote session transport', () => {
      const resumed = (agentId = 'session-agent', sessionId: string | null = 'selected-native') => ({ version: 1, agentId, sessionId, resumed: true, started: true });
      beforeEach(() => {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificatePem: 'HOST-CERT', tlsCertificateFingerprint: 'HOST-PIN' } as never);
      });

      it('posts once to the selected pinned session with encoded identity and preserves its task', async () => {
        const result = resumed('agent?/id', 'native?/#');
        answers.push({ status: 200, body: result });
        await expect(annexClient.requestSessionResume(FP, 'agent?/id', 'native?/#', 'Continue this task')).resolves.toEqual(result);
        expect(requests).toEqual([{ method: 'POST', url: expect.stringMatching(/\/api\/v1\/agents\/agent%3F%2Fid\/sessions\/native%3F%2F%23\/resume$/), body: { message: 'Continue this task' } }]);
        expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'HOST-CERT', fingerprint: 'HOST-PIN' });
      });

      it('preserves a host-confirmed start that explicitly did not resume a native session', async () => {
        const result = { ...resumed(), sessionId: null, resumed: false };
        answers.push({ status: 200, body: result });
        await expect(annexClient.requestSessionResume(FP, 'session-agent', 'selected-native')).resolves.toEqual(result);
        expect(requests[0].body).toEqual({});
      });

      it('shows the host refusal and never falls back to another start', async () => {
        answers.push({ status: 409, body: { error: { code: 'stale_session', message: 'The selected session is no longer available.' } } });
        await expect(annexClient.requestSessionResume(FP, 'session-agent', 'selected-native')).rejects.toThrow('The selected session is no longer available.');
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('POST');
      });

      it.each([
        [404, {}], [200, {}],
        [200, resumed('another-agent')],
        [200, resumed('session-agent', 'another-native')],
        [200, { ...resumed(), version: 2 }],
        [200, { ...resumed(), started: false }],
        [200, { ...resumed(), resumed: 'yes' }],
        [200, { ...resumed(), sessionId: null }],
      ] satisfies Array<[number, object]>)('rejects unavailable, malformed or mismatched selected-session confirmations (%s)', async (status, body) => {
        answers.push({ status, body });
        await expect(annexClient.requestSessionResume(FP, 'session-agent', 'selected-native')).rejects.toThrow('did not confirm the selected session');
        expect(requests).toHaveLength(1);
      });

      it('refuses an offline host before sending any resume request', async () => {
        annexClient._receiveSatelliteDisconnectForTesting(FP);
        await expect(annexClient.requestSessionResume(FP, 'session-agent', 'selected-native')).rejects.toThrow('offline');
        expect(requests).toHaveLength(0);
      });

      it('reports a transport failure without retrying or starting a local session', async () => {
        const send = vi.mocked(https.request).mockImplementationOnce(() => { throw new Error('Host connection reset'); });
        const before = send.mock.calls.length;
        await expect(annexClient.requestSessionResume(FP, 'session-agent', 'selected-native')).rejects.toThrow('Host connection reset');
        expect(send.mock.calls.length - before).toBe(1);
      });

      it.each(['disconnect', 'replacement', 'pin-change'] as const)('does not confirm resume after %s while the POST is pending', async change => {
        let finish: (() => void) | undefined;
        answers.push({ status: 200, body: resumed(), hold: done => { finish = done; } });
        const pending = annexClient.requestSessionResume(FP, 'session-agent', 'selected-native');
        const failure = expect(pending).rejects.toThrow(/changed|aborted|revoked/);
        await vi.waitFor(() => expect(finish).toBeDefined());
        if (change === 'pin-change') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'REPLACEMENT-PIN' } as never);
        else {
          annexClient._receiveSatelliteDisconnectForTesting(FP);
          if (change === 'replacement') annexClient._addConnectedSatelliteForTesting(FP);
        }
        finish!(); await failure;
        expect(requests).toHaveLength(1);
      });

      it('reads only the selected host agent session list and accepts its array response', async () => {
        const rows = [{ sessionId: 'host-native', title: 'Host conversation' }];
        answers.push({ status: 200, body: rows });
        await expect(annexClient.requestSessionList(FP, 'agent?/#', 'project?/#', 'codex-cli')).resolves.toEqual(rows);
        expect(requests).toEqual([{ method: 'GET', url: expect.stringMatching(/\/api\/v1\/agents\/agent%3F%2F%23\/sessions\?projectId=project%3F%2F%23&orchestrator=codex-cli$/), body: undefined }]);
      });

      it.each([[403, []], [404, []], [500, []], [200, { sessions: [] }]] satisfies Array<[number, object]>)('rejects refused or malformed session lists without presenting an empty success (%s)', async (status, body) => {
        answers.push({ status, body });
        await expect(annexClient.requestSessionList(FP, 'session-agent', 'project')).rejects.toThrow('could not list');
        expect(requests).toHaveLength(1);
      });

      it('refuses an offline session list without a request', async () => {
        annexClient._receiveSatelliteDisconnectForTesting(FP);
        await expect(annexClient.requestSessionList(FP, 'session-agent', 'project')).rejects.toThrow('offline');
        expect(requests).toHaveLength(0);
      });

      it.each(['disconnect', 'replacement', 'pin-change'] as const)('discards a late session list after %s', async change => {
        let finish: (() => void) | undefined;
        answers.push({ status: 200, body: [{ sessionId: 'old-native' }], hold: done => { finish = done; } });
        const pending = annexClient.requestSessionList(FP, 'session-agent', 'project');
        const failure = expect(pending).rejects.toThrow(/changed|aborted|revoked/);
        await vi.waitFor(() => expect(finish).toBeDefined());
        if (change === 'pin-change') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'REPLACEMENT-PIN' } as never);
        else {
          annexClient._receiveSatelliteDisconnectForTesting(FP);
          if (change === 'replacement') annexClient._addConnectedSatelliteForTesting(FP);
        }
        finish!(); await failure;
        expect(requests).toHaveLength(1);
      });
    });

    describe('remote runtime capability and switch transport (#2397)', () => {
      const runtimeInfo = (agentId = 'runtime-agent') => ({ version: 1, agentId, running: true, chat: false, chatAvailable: true, switchAvailable: true, runtime: 'terminal', nextRuntime: 'terminal', sessionId: 'host-session' });
      const switched = (agentId = 'runtime-agent', runtime = 'chat') => ({ version: 1, agentId, runtime, sessionId: 'host-session', resumed: true });
      beforeEach(() => {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificatePem: 'HOST-CERT', tlsCertificateFingerprint: 'HOST-PIN' } as never);
      });

      it('reads host capability from only the selected pinned agent route with encoded identity', async () => {
        answers.push({ status: 200, body: runtimeInfo('runtime?/agent') });
        await expect(annexClient.requestRuntimeInfo(FP, 'runtime?/agent')).resolves.toEqual(runtimeInfo('runtime?/agent'));
        expect(requests).toEqual([{ url: expect.stringMatching(/\/api\/v1\/agents\/runtime%3F%2Fagent\/runtime$/), method: 'GET', body: undefined }]);
        expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'HOST-CERT', fingerprint: 'HOST-PIN' });
      });

      it.each([
        [404, { error: 'not_found' }],
        [403, { error: 'forbidden' }],
        [200, {}],
        [200, runtimeInfo('other-agent')],
        [200, { ...runtimeInfo(), version: 2 }],
        [200, { ...runtimeInfo(), switchAvailable: 'yes' }],
      ] satisfies Array<[number, object]>)('does not replace unavailable or incompatible host capability with local defaults (%s)', async (status, body) => {
        answers.push({ status, body });
        await expect(annexClient.requestRuntimeInfo(FP, 'runtime-agent')).rejects.toThrow('does not provide runtime controls');
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('GET');
      });

      it('returns only a confirmed selected-runtime receipt and sends the expected current runtime', async () => {
        answers.push({ status: 200, body: switched('runtime?/agent') });
        await expect(annexClient.requestRuntimeSwitch(FP, 'runtime?/agent', 'chat', 'terminal')).resolves.toEqual(switched('runtime?/agent'));
        expect(requests).toEqual([{ url: expect.stringMatching(/\/api\/v1\/agents\/runtime%3F%2Fagent\/runtime$/), method: 'POST', body: { mode: 'chat', expectedRuntime: 'terminal' } }]);
        expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'HOST-CERT', fingerprint: 'HOST-PIN' });
      });

      it('preserves the host refusal message and makes no fallback or second write', async () => {
        answers.push({ status: 409, body: { error: { code: 'runtime_changed', message: 'The host runtime changed before switching.' } } });
        await expect(annexClient.requestRuntimeSwitch(FP, 'runtime-agent', 'chat', 'terminal')).rejects.toThrow('The host runtime changed before switching.');
        expect(requests).toHaveLength(1);
      });

      it.each([
        [404, {}],
        [200, {}],
        [200, switched('other-agent')],
        [200, switched('runtime-agent', 'terminal')],
        [200, { ...switched(), version: 2 }],
        [200, { ...switched(), resumed: 'maybe' }],
      ] satisfies Array<[number, object]>)('rejects an older, malformed or mismatched switch result (%s)', async (status, body) => {
        answers.push({ status, body });
        await expect(annexClient.requestRuntimeSwitch(FP, 'runtime-agent', 'chat')).rejects.toThrow('did not confirm the runtime switch');
        expect(requests).toHaveLength(1);
        expect(requests[0].body).toEqual({ mode: 'chat' });
      });

      it.each(['read', 'switch'] as const)('discards a %s result after the connection is replaced', async (operation) => {
        let finish: (() => void) | undefined;
        answers.push({ status: 200, body: operation === 'read' ? runtimeInfo() : switched(), hold: (done) => { finish = done; } });
        const pending = operation === 'read' ? annexClient.requestRuntimeInfo(FP, 'runtime-agent') : annexClient.requestRuntimeSwitch(FP, 'runtime-agent', 'chat', 'terminal');
        const rejection = expect(pending).rejects.toThrow(/changed|aborted|revoked/);
        await vi.waitFor(() => expect(finish).toBeDefined());
        annexClient._receiveSatelliteDisconnectForTesting(FP);
        annexClient._addConnectedSatelliteForTesting(FP);
        finish!();
        await rejection;
        expect(requests).toHaveLength(1);
      });
    });

    describe('per-agent helper template option1 H transport', () => {
      const target = { projectId: 'project', agentId: 'agent' };
      const view = { version: 1, target, revision: 'a'.repeat(64), value: null, primaryValue: null, appDefault: { id: 'default', name: 'Default' }, templates: [{ id: 'default', name: 'Default' }, { id: 'chosen', name: 'Chosen' }] };
      const change = { target, revision: view.revision, expected: null, value: 'chosen' };
      const admission = () => ({ operation: crypto.randomUUID(), admission: 'a'.repeat(64) });
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as never); });
      it('uses pinned dedicated routes and retains cache-applied/persistence-unknown across GET-only recovery', async () => {
        const ticket = admission(), outcome = { ...ticket, target, state: 'settled', applied: true, persistence: 'unknown' };
        answers.push({ status: 200, body: view }, { status: 200, body: ticket }, { status: 202, body: outcome }, { status: 200, body: outcome });
        expect(await annexClient.requestAgentHelperTemplate(FP, target)).toEqual(view);
        await annexClient.admitAgentHelperTemplate(FP, change);
        expect(await annexClient.submitAgentHelperTemplate(FP, target, ticket)).toMatchObject({ applied: true, persistence: 'unknown' });
        await expect(annexClient.submitAgentHelperTemplate(FP, target, ticket)).rejects.toThrow('agent_helper_template_transport_retired');
        expect(await annexClient.requestAgentHelperTemplateOutcome(FP, target, ticket.operation)).toMatchObject({ applied: true, persistence: 'unknown' });
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/helper-template'], ['POST', '/api/v1/projects/project/agents/agent/helper-template/reviews'],
          ['POST', '/api/v1/agent-helper-template/operations'], ['GET', `/api/v1/agent-helper-template/operations/${ticket.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: view.revision, expected: null, value: 'chosen' });
      });
      it('retains original transport generation even without a renderer refresh before submit', async () => {
        const ticket = admission(); answers.push({ status: 200, body: ticket }); await annexClient.admitAgentHelperTemplate(FP, change);
        annexClient._addConnectedSatelliteForTesting(FP);
        await expect(annexClient.submitAgentHelperTemplate(FP, target, ticket)).rejects.toThrow('agent_helper_template_transport_retired'); expect(requests).toHaveLength(1);
      });
      it('rejects cross-target submit and malformed/mismatched readback without another POST', async () => {
        const ticket = admission(); answers.push({ status: 200, body: ticket }, { status: 200, body: { ...view, target: { ...target, agentId: 'other' } } });
        await annexClient.admitAgentHelperTemplate(FP, change);
        await expect(annexClient.submitAgentHelperTemplate(FP, { ...target, agentId: 'other' }, ticket)).rejects.toThrow('agent_helper_template_transport_retired');
        await expect(annexClient.requestAgentHelperTemplate(FP, target)).rejects.toThrow('agent_helper_template_invalid_response'); expect(requests).toHaveLength(2);
      });
      it('reports older-host refusal without private host error text or a local fallback', async () => {
        answers.push({ status: 404, body: { error: '/private/native/path' } });
        await expect(annexClient.requestAgentHelperTemplate(FP, target)).rejects.toThrow('agent_helper_template_not_supported_or_outcome_unknown'); expect(requests).toHaveLength(1);
      });
    });

    describe('guarded human group roles transport (#3999b)', () => {
      const view = { version: 1, capability: 'human-group-roles-v1', groupProjectId: 'gp', revision: 'a'.repeat(64), own: { deliver: 'off', wake: 'off', actions: 'off' }, holders: [{ agentId: 'agent', lead: 'off', admin: 'off' }] };
      const document = (nonce = crypto.randomUUID()) => {
        const controller = new AbortController();
        return { scope: { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('group_roles_authorization_revoked'); } }, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.GroupBoardWindowScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestGroupProjectRoles(FP, 'gp', scope);
      };
      it('submits once and reads the exact outcome and fresh roles only by GET, even after a lost submit reply', async () => {
        const doc = document(); await read(doc.scope);
        // Build the GET response from the exact operation actually sent in the single POST.
        answers.push({ status: 503, body: {}, hold: done => {
          const change = requests.at(-1)!.body;
          answers.push({ status: 200, body: { version: 1, operation: change.operation, change, state: 'settled', applied: true, observed: { lead: 'ask', admin: 'off', revision: 'native' } } }, { status: 200, body: { ...view, revision: 'b'.repeat(64), holders: [{ agentId: 'agent', lead: 'ask', admin: 'off' }] } });
          done();
        } });
        expect(await annexClient.requestGroupProjectSetRole(FP, 'gp', 'agent', 'lead', 'ask', view.revision, doc.scope)).toMatchObject({ revision: 'b'.repeat(64), holders: [{ lead: 'ask' }] });
        const change = requests[1].body;
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([
          ['GET', '/api/v1/group-projects/gp/roles'], ['POST', '/api/v1/group-projects/gp/roles'],
          ['GET', `/api/v1/group-projects/gp/roles/operations/${change.operation}`], ['GET', '/api/v1/group-projects/gp/roles'],
        ]);
        expect(change).toEqual({ version: 1, operation: expect.any(String), groupProjectId: 'gp', agentId: 'agent', role: 'lead', mode: 'ask', revision: view.revision });
        expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
      });
      it.each(['other-window', 'navigation', 'transport', 'pairing', 'group', 'revision', 'host'] as const)('refuses copied or retired %s views before any POST', async kind => {
        const doc = document(); await read(doc.scope);
        let scope = doc.scope, group = 'gp', revision = view.revision, host = FP;
        if (kind === 'other-window') scope = document().scope;
        if (kind === 'navigation') doc.retire();
        if (kind === 'transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'pairing') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'group') group = 'other';
        if (kind === 'revision') revision = 'b'.repeat(64);
        if (kind === 'host') host = 'other';
        await expect(annexClient.requestGroupProjectSetRole(host, group, 'agent', 'lead', 'allow', revision, scope)).rejects.toThrow(/group_roles_/);
        expect(requests).toHaveLength(1);
      });
      it('refuses an older host view before any role mutation', async () => {
        const doc = document(); answers.push({ status: 200, body: { ...view, capability: undefined, version: undefined } });
        await expect(annexClient.requestGroupProjectRoles(FP, 'gp', doc.scope)).rejects.toThrow('group_roles_host_unsupported');
        await expect(annexClient.requestGroupProjectSetRole(FP, 'gp', 'agent', 'admin', 'allow', view.revision, doc.scope)).rejects.toThrow('group_roles_stale');
        expect(requests).toHaveLength(1);
      });
      it('withholds a late view after the original window retires', async () => {
        const doc = document(); let release!: () => void;
        answers.push({ status: 200, body: view, hold: done => { release = done; } });
        const pending = annexClient.requestGroupProjectRoles(FP, 'gp', doc.scope), rejected = expect(pending).rejects.toThrow(/revoked|aborted/);
        await vi.waitFor(() => expect(release).toBeDefined()); doc.retire(); release(); await rejected;
        expect(requests).toHaveLength(1);
      });
    });

    describe('P human pairing recovery transport', () => {
      const host = Array(16).fill('ab').join(':'), pin = 'a'.repeat(64);
      const code = () => ({ version: 1, pairingUrl: `clubhousego://pair?v=1&host=fixture.invalid&port=7443&id=${encodeURIComponent(host)}&cert=${pin}&pin=000000&name=Fixture`,
        pairingHosts: ['fixture.invalid'], port: 7443, expiresAt: Date.now() + 100_000 });
      beforeEach(() => {
        annexClient._addConnectedSatelliteForTesting(host);
        vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: host, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: pin } as never);
      });
      it('uses one pinned POST and returns only a matching bounded code', async () => {
        answers.push({ status: 200, body: { outcome: 'ready', code: code() } });
        expect((await annexClient.requestPairingRecovery(host, { version: 1, action: 'show-code' })).outcome).toBe('ready');
        expect(requests).toHaveLength(1); expect(requests[0].method).toBe('POST');
        expect(new URL(requests[0].url).pathname).toBe('/api/v1/annex/pairing/recovery');
      });
      it('does not disclose a wrong certificate link or retry an unsupported host', async () => {
        answers.push({ status: 200, body: { outcome: 'ready', code: { ...code(), pairingUrl: code().pairingUrl.replace(pin, 'b'.repeat(64)) } } }, { status: 404, body: {} });
        await expect(annexClient.requestPairingRecovery(host, { version: 1, action: 'show-code' })).rejects.toThrow('pairing_recovery_unconfirmed');
        await expect(annexClient.requestPairingRecovery(host, { version: 1, action: 'show-code' })).rejects.toThrow('pairing_recovery_unconfirmed');
        expect(requests).toHaveLength(2);
      });
      it('retires a deferred original-pairing response without submitting again', async () => {
        let release!: () => void;
        answers.push({ status: 200, body: { outcome: 'ready', code: code() }, hold: done => { release = done; } });
        const pending = annexClient.requestPairingRecovery(host, { version: 1, action: 'show-code' });
        const rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: host, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: pin, pairingId: 'replacement' } as never);
        release(); await rejected; expect(requests).toHaveLength(1);
      });
    });

    describe('private notification settings read', () => {
      const document = () => { const controller = new AbortController(); return { controller, scope: { nonce: '1'.repeat(32), signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('retired_window'); } } }; };
      it('uses GET only and validates a bounded unavailable reply without substituting defaults', async () => {
        const body = { version: 1, state: 'unavailable', reason: 'invalid' };
        answers.push({ status: 200, body });
        expect(await annexClient.requestNotificationSettings(FP, document().scope)).toEqual(body);
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([['GET', '/api/v1/app/notification-settings']]);
      });
      it.each([{ status: 404, body: {} }, { status: 200, body: { enabled: false, private: 'PRIVATE' } }])('refuses an older or malformed host without leaking response text', async answer => {
        answers.push(answer);
        const failure = await annexClient.requestNotificationSettings(FP, document().scope).catch(e => e);
        expect(failure).toBeInstanceOf(Error); expect(String(failure)).not.toContain('PRIVATE');
      });
      it('rejects a late reply after the original host transport disconnects', async () => {
        let finish!: () => void;
        answers.push({ status: 200, body: { version: 1, state: 'unavailable', reason: 'invalid' }, hold: callback => { finish = callback; } });
        const pending = annexClient.requestNotificationSettings(FP, document().scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeTypeOf('function')); annexClient.disconnect(FP); finish(); await rejected;
      });
      it('rejects a late reply to the original window', async () => {
        const doc = document(); let finish!: () => void;
        answers.push({ status: 200, body: { version: 1, state: 'unavailable', reason: 'invalid' }, hold: callback => { finish = callback; } });
        const pending = annexClient.requestNotificationSettings(FP, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeTypeOf('function')); doc.controller.abort(); finish(); await rejected;
      });
    });

    describe('private managed library read', () => {
      const document = () => { const controller = new AbortController(); return { controller, scope: { nonce: '1'.repeat(32), signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('retired_window'); } } }; };
      it('sends only a bounded metadata GET query, retaining explicit missing state', async () => {
        const body = { version: 1, state: 'unavailable', reason: 'missing' };
        answers.push({ status: 200, body });
        expect(await annexClient.requestManagedLibrary(FP, { kind: 'template', offset: 25, selection: 'a'.repeat(64) }, document().scope)).toEqual(body);
        expect(requests).toHaveLength(1); expect(requests[0].method).toBe('GET');
        expect(new URL(requests[0].url).searchParams.get('selection')).toBe('a'.repeat(64));
      });
      it.each([{ status: 404, body: {} }, { status: 200, body: { rows: [], private: 'PRIVATE' } }])('refuses older and malformed hosts without echoing raw text', async answer => {
        answers.push(answer); const error = await annexClient.requestManagedLibrary(FP, { kind: 'skill' }, document().scope).catch(e => e);
        expect(error).toBeInstanceOf(Error); expect(String(error)).not.toContain('PRIVATE');
      });
      it.each(['category', 'selection'])('rejects a valid page copied from another %s', async kind => {
        answers.push({ status: 200, body: { version: 1, state: 'recorded', kind: kind === 'category' ? 'skill' : 'block', offset: 0, selection: 'b'.repeat(64), total: 0, next: null, rows: [], payloadsVerified: false } });
        await expect(annexClient.requestManagedLibrary(FP, { kind: 'block', selection: 'a'.repeat(64) }, document().scope)).rejects.toThrow('managed_library_invalid_response');
      });
      it('rejects payload/path queries before transport', async () => {
        await expect(annexClient.requestManagedLibrary(FP, { kind: 'block', path: '/PRIVATE' } as never, document().scope)).rejects.toThrow('managed_library_invalid'); expect(requests).toHaveLength(0);
      });
      it.each(['window', 'disconnect'])('rejects a late answer after original %s retirement', async kind => {
        const doc = document(); let finish!: () => void;
        answers.push({ status: 200, body: { version: 1, state: 'unavailable', reason: 'changed' }, hold: callback => { finish = callback; } });
        const pending = annexClient.requestManagedLibrary(FP, { kind: 'block' }, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeTypeOf('function')); if (kind === 'window') doc.controller.abort(); else annexClient.disconnect(FP); finish(); await rejected;
      });
    });

    describe('remote Goobers parity client (#4685)', () => {
      const validState = {
        configured: true,
        instanceRoot: '[redacted-path]',
        rootIdentity: 'inst-1',
        daemon: { state: 'running', draining: false },
        connection: 'connected',
        stream: 'live',
        apiCompatible: true,
        lastUpdatedAt: '2026-12-06T00:00:00.000Z',
      };

      it('round-trips all 7 Goobers parity endpoints over pinned HTTPS', async () => {
        answers.push(
          { status: 200, body: validState },
          { status: 200, body: { ok: true, instanceId: 'inst-1' } },
          { status: 200, body: { runs: [], nextCursor: 'c2' } },
          { status: 200, body: validState },
          { status: 200, body: { ok: true } },
          { status: 200, body: { ok: true } },
          { status: 200, body: { ok: true, alreadyStopped: true } },
        );

        expect(await annexClient.requestGoobersState(FP)).toEqual(validState);
        expect(await annexClient.requestGoobersValidateRoot(FP, '/srv/goobers')).toEqual({ ok: true, instanceId: 'inst-1' });
        expect(await annexClient.requestGoobersListRuns(FP, { limit: 25, phase: 'running', showNoWork: false })).toEqual({ runs: [], nextCursor: 'c2' });
        expect(await annexClient.requestGoobersConnect(FP)).toEqual(validState);
        expect(await annexClient.requestGoobersDisconnect(FP)).toEqual({ ok: true });
        expect(await annexClient.requestGoobersDaemonStart(FP)).toEqual({ ok: true });
        expect(await annexClient.requestGoobersDaemonStop(FP)).toEqual({ ok: true, alreadyStopped: true });

        expect(requests.map((r) => [r.method, `${new URL(r.url).pathname}${new URL(r.url).search}`])).toEqual([
          ['GET', '/api/v1/goobers/state'],
          ['POST', '/api/v1/goobers/validate-root'],
          ['GET', '/api/v1/goobers/runs?limit=25&phase=running&showNoWork=false'],
          ['POST', '/api/v1/goobers/connect'],
          ['POST', '/api/v1/goobers/disconnect'],
          ['POST', '/api/v1/goobers/daemon/start'],
          ['POST', '/api/v1/goobers/daemon/stop'],
        ]);
        expect(requests[1].body).toEqual({ path: '/srv/goobers' });
      });

      it('rejects invalid client inputs before sending any network request', async () => {
        await expect(annexClient.requestGoobersValidateRoot(FP, 'relative/path')).rejects.toThrow('Invalid Goobers root path');
        await expect(annexClient.requestGoobersListRuns(FP, { limit: 0 })).rejects.toThrow('Invalid Goobers run list query');
        await expect(annexClient.requestGoobersListRuns(FP, { extra: 'x' } as never)).rejects.toThrow('Invalid Goobers run list query');
        expect(requests).toHaveLength(0);
      });

      it('rejects malformed server response shapes on all 7 Goobers endpoints', async () => {
        answers.push(
          { status: 200, body: { bogus: true } },
          { status: 200, body: { ok: 'yes' } },
          { status: 200, body: { runs: 'not-array' } },
          { status: 200, body: { configured: 'yes' } },
          { status: 200, body: { ok: false } },
          { status: 200, body: { ok: true, holderKind: 'bogus' } },
          { status: 200, body: { ok: true, alreadyStopped: 'nope' } },
        );

        await expect(annexClient.requestGoobersState(FP)).rejects.toThrow('Invalid Goobers state response');
        await expect(annexClient.requestGoobersValidateRoot(FP, '/srv/goobers')).rejects.toThrow('Invalid Goobers root validation response');
        await expect(annexClient.requestGoobersListRuns(FP)).rejects.toThrow('Invalid Goobers run list response');
        await expect(annexClient.requestGoobersConnect(FP)).rejects.toThrow('Invalid Goobers connect response');
        await expect(annexClient.requestGoobersDisconnect(FP)).rejects.toThrow('Invalid Goobers disconnect response');
        await expect(annexClient.requestGoobersDaemonStart(FP)).rejects.toThrow('Invalid Goobers daemon start response');
        await expect(annexClient.requestGoobersDaemonStop(FP)).rejects.toThrow('Invalid Goobers daemon stop response');
      });
    });

    describe('group-project membership writes and create-on-host parity (#4677)', () => {
      const REMOTE_FP = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
      const validMembership = {
        membership: {
          groupProjectId: 'gp_1',
          managed: true,
          autoJoin: false,
          includeLinkedComputers: false,
          members: [{ agentId: 'a1', name: 'Lead', kind: 'durable', via: 'explicit' }],
          excluded: [],
        },
      };
      const validHosts = {
        hosts: [
          { machine: null, name: 'This computer', state: 'online' },
          { machine: REMOTE_FP, name: 'Studio', state: 'online' },
        ],
      };
      const validOutcome = {
        outcome: {
          requestId: 'rc_1',
          host: REMOTE_FP,
          hostName: 'Studio',
          status: 'created',
          groupProjectId: 'gp_remote',
          project: null,
        },
      };

      it('routes all 6 group-project parity endpoints with pre-dial validation and omits undefined fields', async () => {
        answers.push(
          { status: 200, body: validMembership },
          { status: 200, body: validMembership },
          { status: 200, body: validMembership },
          { status: 200, body: validMembership },
          { status: 200, body: validHosts },
          { status: 200, body: validOutcome },
          { status: 200, body: validOutcome },
        );

        expect(await annexClient.requestGroupParityAddMember(FP, 'gp_1', `a1@${REMOTE_FP}`)).toEqual(validMembership);
        expect(await annexClient.requestGroupParityExcludeMember(FP, 'gp_1', 'a1')).toEqual(validMembership);
        expect(await annexClient.requestGroupParityConfirmUnlinkedMembers(FP, 'gp_1', [`a1@${REMOTE_FP}`])).toEqual(validMembership);
        expect(await annexClient.requestGroupParitySetAutomaticMembership(FP, 'gp_1', { autoJoin: false, includeLinkedComputers: true })).toEqual(validMembership);
        expect(await annexClient.requestGroupParityCreateHosts(FP)).toEqual(validHosts);
        expect(await annexClient.requestGroupParityCreateOnHost(FP, REMOTE_FP, 'Squad', { scope: { level: 'app', reach: 'network' } })).toEqual(validOutcome);
        expect(await annexClient.requestGroupParityCreateOnHost(FP, REMOTE_FP, 'Squad', undefined, 'rc_1')).toEqual(validOutcome);

        expect(requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
          ['POST', '/api/v1/group-projects/gp_1/members/add'],
          ['POST', '/api/v1/group-projects/gp_1/members/exclude'],
          ['POST', '/api/v1/group-projects/gp_1/members/confirm-unlinked'],
          ['POST', '/api/v1/group-projects/gp_1/automatic-membership'],
          ['GET', '/api/v1/group-projects/create-hosts'],
          ['POST', '/api/v1/group-projects/create-on-host'],
          ['POST', '/api/v1/group-projects/create-on-host'],
        ]);
        expect(requests[5].body).toEqual({ host: REMOTE_FP, name: 'Squad', options: { scope: { level: 'app', reach: 'network' } } });
        expect(requests[6].body).toEqual({ host: REMOTE_FP, name: 'Squad', retryOf: 'rc_1' });

        // Pre-dial rejections do not send any HTTP request.
        await expect(annexClient.requestGroupParityAddMember(FP, '../bad', 'a1')).rejects.toThrow('Invalid groupProjectId');
        await expect(annexClient.requestGroupParityAddMember(FP, 'gp_1', '../escape')).rejects.toThrow('Invalid agentId');
        await expect(annexClient.requestGroupParityExcludeMember(FP, 'gp_1', 'a1@not-a-fp')).rejects.toThrow('Invalid agentId');
        await expect(annexClient.requestGroupParityConfirmUnlinkedMembers(FP, 'gp_1', ['../bad'])).rejects.toThrow('Invalid confirmLeaving');
        await expect(annexClient.requestGroupParitySetAutomaticMembership(FP, 'gp_1', { autoJoin: true, includeLinkedComputers: false, extra: 1 } as never)).rejects.toThrow('Invalid automatic membership options');
        await expect(annexClient.requestGroupParityCreateOnHost(FP, 'bad-host', 'Squad', { scope: { level: 'app', reach: 'network' } })).rejects.toThrow('Invalid host');
        await expect(annexClient.requestGroupParityCreateOnHost(FP, REMOTE_FP, 'Bad\u202EName', { scope: { level: 'app', reach: 'network' } })).rejects.toThrow('Invalid group project name');
        await expect(annexClient.requestGroupParityCreateOnHost(FP, REMOTE_FP, 'Squad', { scope: { level: 'app', reach: 'local' } })).rejects.toThrow('Invalid network scope');
        expect(requests).toHaveLength(7);
      });

      it('rejects malformed server reply shapes on all 6 group-project parity endpoints', async () => {
        answers.push(
          { status: 200, body: { membership: { groupProjectId: 'gp_1', managed: 'yes' } } },
          { status: 200, body: { membership: null } },
          { status: 200, body: { bogus: true } },
          { status: 200, body: { membership: { groupProjectId: 'gp_1', managed: true, autoJoin: true, members: 'bad', excluded: [] } } },
          { status: 200, body: { hosts: [{ machine: null, name: 'This computer', state: 'bogus' }] } },
          { status: 200, body: { outcome: { requestId: 'rc_1', host: REMOTE_FP, hostName: 'Studio', status: 'created', groupProjectId: 123, project: null } } },
        );

        await expect(annexClient.requestGroupParityAddMember(FP, 'gp_1', 'a1')).rejects.toThrow('Invalid group-project add-member response');
        await expect(annexClient.requestGroupParityExcludeMember(FP, 'gp_1', 'a1')).rejects.toThrow('Invalid group-project exclude-member response');
        await expect(annexClient.requestGroupParityConfirmUnlinkedMembers(FP, 'gp_1', ['a1'])).rejects.toThrow('Invalid group-project confirm-unlinked-members response');
        await expect(annexClient.requestGroupParitySetAutomaticMembership(FP, 'gp_1', { autoJoin: false, includeLinkedComputers: false })).rejects.toThrow('Invalid group-project automatic-membership response');
        await expect(annexClient.requestGroupParityCreateHosts(FP)).rejects.toThrow('Invalid group-project create-hosts response');
        await expect(annexClient.requestGroupParityCreateOnHost(FP, REMOTE_FP, 'Squad', { scope: { level: 'app', reach: 'network' } })).rejects.toThrow('Invalid group-project create-on-host response');
      });
    });

    describe('private agent app defaults read', () => {
      const document = () => { const controller = new AbortController(); return { controller, scope: { nonce: '1'.repeat(32), signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('retired_window'); } } }; };
      it('uses GET only and validates a bounded unavailable reply without substituting defaults', async () => {
        const body = { version: 1, state: 'unavailable', reason: 'invalid' };
        answers.push({ status: 200, body });
        expect(await annexClient.requestAgentAppDefaults(FP, document().scope)).toEqual(body);
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([['GET', '/api/v1/app/agent-defaults']]);
      });
      it.each([{ status: 404, body: {} }, { status: 200, body: { enabled: false, private: 'PRIVATE' } }])('refuses an older or malformed host without leaking response text', async answer => {
        answers.push(answer);
        const failure = await annexClient.requestAgentAppDefaults(FP, document().scope).catch(e => e);
        expect(failure).toBeInstanceOf(Error); expect(String(failure)).not.toContain('PRIVATE');
      });
      it('rejects a late reply after the original host transport disconnects', async () => {
        let finish!: () => void;
        answers.push({ status: 200, body: { version: 1, state: 'unavailable', reason: 'invalid' }, hold: callback => { finish = callback; } });
        const pending = annexClient.requestAgentAppDefaults(FP, document().scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeTypeOf('function')); annexClient.disconnect(FP); finish(); await rejected;
      });
      it('rejects a late reply to the original window', async () => {
        const doc = document(); let finish!: () => void;
        answers.push({ status: 200, body: { version: 1, state: 'unavailable', reason: 'invalid' }, hold: callback => { finish = callback; } });
        const pending = annexClient.requestAgentAppDefaults(FP, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeTypeOf('function')); doc.controller.abort(); finish(); await rejected;
      });
    });

    describe('private other app preferences read', () => {
      const document = () => { const controller = new AbortController(); return { controller, scope: { nonce: '1'.repeat(32), signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('retired_window'); } } }; };
      it('uses GET only and validates a bounded unavailable reply without substituting defaults', async () => {
        const body = { version: 1, update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } };
        answers.push({ status: 200, body });
        expect(await annexClient.requestOtherAppPreferences(FP, document().scope)).toEqual(body);
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([['GET', '/api/v1/app/other-preferences']]);
      });
      it.each([{ status: 404, body: {} }, { status: 200, body: { enabled: false, private: 'PRIVATE' } }])('refuses an older or malformed host without leaking response text', async answer => {
        answers.push(answer);
        const failure = await annexClient.requestOtherAppPreferences(FP, document().scope).catch(e => e);
        expect(failure).toBeInstanceOf(Error); expect(String(failure)).not.toContain('PRIVATE');
      });
      it('rejects a late reply after the original host transport disconnects', async () => {
        let finish!: () => void;
        answers.push({ status: 200, body: { version: 1, state: 'unavailable', reason: 'invalid' }, hold: callback => { finish = callback; } });
        const pending = annexClient.requestOtherAppPreferences(FP, document().scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeTypeOf('function')); annexClient.disconnect(FP); finish(); await rejected;
      });
      it('rejects a late reply to the original window', async () => {
        const doc = document(); let finish!: () => void;
        answers.push({ status: 200, body: { version: 1, state: 'unavailable', reason: 'invalid' }, hold: callback => { finish = callback; } });
        const pending = annexClient.requestOtherAppPreferences(FP, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeTypeOf('function')); doc.controller.abort(); finish(); await rejected;
      });
    });

    describe('document-bound instruction transport', () => {
      const target = { projectId: 'project', agentId: 'agent' };
      const view = { version: 1, target, revision: 'a'.repeat(64), content: 'Full existing host instructions', provider: 'codex-cli', relative: 'AGENTS.md', scope: 'agent-worktree', editable: true };
      const content = '\uFEFFComplete human proposal🙂';
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { provider: view.provider, relative: view.relative, scope: view.scope, content } });
      const receipt = (operation: string) => ({ operation, subject: target, state: 'settled', applied: true, result: { saved: true } });
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const scope: annexClient.InstructionDocumentScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('agent_instructions_human_window_required'); } };
        return { scope, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestAgentInstructions(FP, target, scope);
      };
      it('uses the same document for read/review/one submit/status and strips all local proof material from the wire', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = receipt(admission.operation);
        expect(source.readProof).toMatch(/^[a-f0-9]{64}$/); expect(source.readProof).not.toBe(source.revision);
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        const change = { target, revision: source.revision, readProof: source.readProof, content };
        expect(await annexClient.reviewAgentInstructions(FP, change, doc.scope)).toEqual(admission);
        expect(await annexClient.submitAgentInstructions(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitAgentInstructions(FP, target, admission, doc.scope)).rejects.toThrow('agent_instructions_transport_retired');
        expect(await annexClient.requestAgentInstructionsOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/instructions'], ['POST', '/api/v1/projects/project/agents/agent/instructions/reviews'],
          ['POST', '/api/v1/agent-instructions/operations'], ['GET', `/api/v1/agent-instructions/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision, content });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
        const { appLog } = await import('./log-service');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(source.readProof);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(doc.scope.nonce);
      });
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-host'] as const)('refuses a copied or retired %s view before any review POST', async kind => {
        const doc = document(), source = await read(doc.scope);
        let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-target') selection = { ...target, agentId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewAgentInstructions(host, { target: selection, revision: source.revision, readProof: source.readProof, content }, scope)).rejects.toThrow();
        expect(requests).toHaveLength(1); expect(requests.filter(request => request.method === 'POST')).toHaveLength(0);
      });
      it.each(['document', 'transport'] as const)('withholds a deferred private read after original %s retirement', async kind => {
        const doc = document(); let release!: () => void;
        answers.push({ status: 200, body: view, hold: done => { release = done; } });
        const pending = annexClient.requestAgentInstructions(FP, target, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (kind === 'document') doc.retire(); else annexClient._addConnectedSatelliteForTesting(FP);
        release(); await rejected; expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('binds the admission and status to the original document and sends no second POST after uncertainty', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), foreign = document('2'.repeat(32));
        answers.push({ status: 200, body: admission });
        await annexClient.reviewAgentInstructions(FP, { target, revision: source.revision, readProof: source.readProof, content }, doc.scope);
        await expect(annexClient.submitAgentInstructions(FP, target, admission, foreign.scope)).rejects.toThrow('agent_instructions_transport_retired');
        expect(requests).toHaveLength(2);
        answers.push({ status: 202, body: { invalid: 'uncertain original reply' } });
        await expect(annexClient.submitAgentInstructions(FP, target, admission, doc.scope)).rejects.toThrow('agent_instructions_invalid_response');
        await expect(annexClient.submitAgentInstructions(FP, target, admission, doc.scope)).rejects.toThrow('agent_instructions_transport_retired');
        await expect(annexClient.requestAgentInstructionsOutcome(FP, target, admission.operation, foreign.scope)).rejects.toThrow('agent_instructions_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation) });
        expect(await annexClient.requestAgentInstructionsOutcome(FP, target, admission.operation, doc.scope)).toMatchObject({ applied: true });
        doc.retire(); await expect(annexClient.requestAgentInstructionsOutcome(FP, target, admission.operation, doc.scope)).rejects.toThrow();
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
      });
      it('does not accept a malformed host view or leak arbitrary host error text', async () => {
        const doc = document(); answers.push({ status: 200, body: { ...view, readProof: 'host supplied proof' } }, { status: 404, body: { error: 'PRIVATE_HOST_INSTRUCTION_ERROR' } });
        await expect(annexClient.requestAgentInstructions(FP, target, doc.scope)).rejects.toThrow('agent_instructions_invalid_response');
        await expect(annexClient.requestAgentInstructions(FP, target, doc.scope)).rejects.toThrow('agent_instructions_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(2);
      });
      it('lets an unused admission and the status of a used one expire separately, without another request', async () => {
        const { HOST_OPERATION_LIMITS } = await import('../../shared/remote-host-operation');
        let now = 1_000_000; const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
          const doc = document(), source = await read(doc.scope), late = ticket(), used = ticket();
          const change = { target, revision: source.revision, readProof: source.readProof, content };
          answers.push({ status: 200, body: late }, { status: 200, body: used }, { status: 202, body: receipt(used.operation) }, { status: 200, body: receipt(used.operation) });
          await annexClient.reviewAgentInstructions(FP, change, doc.scope); await annexClient.reviewAgentInstructions(FP, change, doc.scope);
          now += HOST_OPERATION_LIMITS.admissionMs - 1;
          await annexClient.submitAgentInstructions(FP, target, used, doc.scope);
          now += 1;
          await expect(annexClient.submitAgentInstructions(FP, target, late, doc.scope)).rejects.toThrow('agent_instructions_transport_retired');
          now += HOST_OPERATION_LIMITS.receiptMs - 2;
          expect(await annexClient.requestAgentInstructionsOutcome(FP, target, used.operation, doc.scope)).toMatchObject({ applied: true });
          now += 1; const before = requests.length;
          await expect(annexClient.requestAgentInstructionsOutcome(FP, target, used.operation, doc.scope)).rejects.toThrow('agent_instructions_transport_retired');
          expect(requests).toHaveLength(before);
        } finally { clock.mockRestore(); }
      });
      it('charges instruction annotations to the existing shared admission cap before any further POST', async () => {
        const { HOST_OPERATION_LIMITS } = await import('../../shared/remote-host-operation');
        const doc = document(), source = await read(doc.scope), change = { target, revision: source.revision, readProof: source.readProof, content };
        let accepted = 0, rejected = false;
        for (let index = 0; index <= HOST_OPERATION_LIMITS.records; index++) {
          answers.push({ status: 200, body: ticket() });
          const before = requests.length;
          try { await annexClient.reviewAgentInstructions(FP, change, doc.scope); accepted++; }
          catch (error) { expect(error).toMatchObject({ message: 'agent_instructions_busy' }); expect(requests).toHaveLength(before); rejected = true; break; }
        }
        expect(rejected).toBe(true); expect(accepted).toBeGreaterThan(0); expect(accepted).toBeLessThanOrEqual(HOST_OPERATION_LIMITS.records);
        const before = requests.length;
        await expect(annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'remove' })).rejects.toThrow('agent_icon_busy');
        expect(requests).toHaveLength(before);
      });
    });
    describe('document-bound provider skill transport', () => {
      const target = { projectId: 'project', agentId: 'agent', name: 'review' };
      const view = { version: 1, target, revision: 'a'.repeat(64), content: 'Full existing host provider skills', provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'agent-worktree', editable: true };
      const content = '\uFEFFComplete human proposal🙂';
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { provider: view.provider, relative: view.relative, scope: view.scope, content } });
      const receipt = (operation: string) => ({ operation, subject: target, state: 'settled', applied: true, result: { saved: true } });
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const scope: annexClient.InstructionDocumentScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('agent_provider_skills_human_window_required'); } };
        return { scope, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestAgentProviderSkills(FP, target, scope);
      };
      it('uses the same document for read/review/one submit/status and strips all local proof material from the wire', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = receipt(admission.operation);
        expect(source.readProof).toMatch(/^[a-f0-9]{64}$/); expect(source.readProof).not.toBe(source.revision);
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        const change = { target, revision: source.revision, readProof: source.readProof, content };
        expect(await annexClient.reviewAgentProviderSkills(FP, change, doc.scope)).toEqual(admission);
        expect(await annexClient.submitAgentProviderSkills(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitAgentProviderSkills(FP, target, admission, doc.scope)).rejects.toThrow('agent_provider_skills_transport_retired');
        expect(await annexClient.requestAgentProviderSkillsOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/skills/review'], ['POST', '/api/v1/projects/project/agents/agent/skills/review/reviews'],
          ['POST', '/api/v1/agent-provider-skills/operations'], ['GET', `/api/v1/agent-provider-skills/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision, content });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
        const { appLog } = await import('./log-service');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(source.readProof);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(doc.scope.nonce);
      });
      it('uses the skills-specific retired-read code before any copied-window review POST', async () => {
        const doc = document(), source = await read(doc.scope), other = document('2'.repeat(32));
        await expect(annexClient.reviewAgentProviderSkills(FP, { target, revision: source.revision, readProof: source.readProof, content }, other.scope))
          .rejects.toThrow('agent_provider_skills_read_retired');
        expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-file', 'other-host'] as const)('refuses a copied or retired %s view before any review POST', async kind => {
        const doc = document(), source = await read(doc.scope);
        let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-file') selection = { ...target, name: 'another' };
        if (kind === 'other-target') selection = { ...target, agentId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewAgentProviderSkills(host, { target: selection, revision: source.revision, readProof: source.readProof, content }, scope)).rejects.toThrow();
        expect(requests).toHaveLength(1); expect(requests.filter(request => request.method === 'POST')).toHaveLength(0);
      });
      it.each(['document', 'transport'] as const)('withholds a deferred private read after original %s retirement', async kind => {
        const doc = document(); let release!: () => void;
        answers.push({ status: 200, body: view, hold: done => { release = done; } });
        const pending = annexClient.requestAgentProviderSkills(FP, target, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (kind === 'document') doc.retire(); else annexClient._addConnectedSatelliteForTesting(FP);
        release(); await rejected; expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('binds the admission and status to the original document and sends no second POST after uncertainty', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), foreign = document('2'.repeat(32));
        answers.push({ status: 200, body: admission });
        await annexClient.reviewAgentProviderSkills(FP, { target, revision: source.revision, readProof: source.readProof, content }, doc.scope);
        await expect(annexClient.submitAgentProviderSkills(FP, target, admission, foreign.scope)).rejects.toThrow('agent_provider_skills_transport_retired');
        expect(requests).toHaveLength(2);
        answers.push({ status: 202, body: { invalid: 'uncertain original reply' } });
        await expect(annexClient.submitAgentProviderSkills(FP, target, admission, doc.scope)).rejects.toThrow('agent_provider_skills_invalid_response');
        await expect(annexClient.submitAgentProviderSkills(FP, target, admission, doc.scope)).rejects.toThrow('agent_provider_skills_transport_retired');
        await expect(annexClient.requestAgentProviderSkillsOutcome(FP, target, admission.operation, foreign.scope)).rejects.toThrow('agent_provider_skills_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation) });
        expect(await annexClient.requestAgentProviderSkillsOutcome(FP, target, admission.operation, doc.scope)).toMatchObject({ applied: true });
        doc.retire(); await expect(annexClient.requestAgentProviderSkillsOutcome(FP, target, admission.operation, doc.scope)).rejects.toThrow();
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
      });
      it('does not accept a malformed host view or leak arbitrary host error text', async () => {
        const doc = document(); answers.push({ status: 200, body: { ...view, readProof: 'host supplied proof' } }, { status: 404, body: { error: 'PRIVATE_HOST_INSTRUCTION_ERROR' } });
        await expect(annexClient.requestAgentProviderSkills(FP, target, doc.scope)).rejects.toThrow('agent_provider_skills_invalid_response');
        await expect(annexClient.requestAgentProviderSkills(FP, target, doc.scope)).rejects.toThrow('agent_provider_skills_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(2);
      });
      it('charges provider skill annotations to the existing shared admission cap before any further POST', async () => {
        const { HOST_OPERATION_LIMITS } = await import('../../shared/remote-host-operation');
        const doc = document(), source = await read(doc.scope), change = { target, revision: source.revision, readProof: source.readProof, content };
        let accepted = 0, rejected = false;
        for (let index = 0; index <= HOST_OPERATION_LIMITS.records; index++) {
          answers.push({ status: 200, body: ticket() });
          const before = requests.length;
          try { await annexClient.reviewAgentProviderSkills(FP, change, doc.scope); accepted++; }
          catch (error) { expect(error).toMatchObject({ message: 'agent_provider_skills_busy' }); expect(requests).toHaveLength(before); rejected = true; break; }
        }
        expect(rejected).toBe(true); expect(accepted).toBeGreaterThan(0); expect(accepted).toBeLessThanOrEqual(HOST_OPERATION_LIMITS.records);
        const before = requests.length;
        await expect(annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'remove' })).rejects.toThrow('agent_icon_busy');
        expect(requests).toHaveLength(before);
      });
    });

    describe('document-bound managed setup transport', () => {
      const target = { projectId: 'project', agentId: 'agent' };
      const setup = { blocks: ['original-block'], skills: [], mcps: ['builtin-mcp-clubhouse'] };
      const parts = [{ id: 'original-block', name: 'Host block', kind: 'block', builtin: false, revision: 1 }];
      const view = { version: 1, target, revision: 'a'.repeat(64), setup, parts };
      const proposal = { ...setup, blocks: [] };
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { setup: proposal, parts: [] } });
      const receipt = (operation: string) => ({ operation, subject: target, state: 'settled', applied: true, result: { saved: true, persistence: 'observed' } });
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const scope: annexClient.InstructionDocumentScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('managed_setup_human_window_required'); } };
        return { scope, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestManagedSetup(FP, target, scope);
      };
      it('uses the same document for read/review/one submit/status and strips all local proof material from the wire', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = receipt(admission.operation);
        expect(source.readProof).toMatch(/^[a-f0-9]{64}$/); expect(source.readProof).not.toBe(source.revision);
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        const change = { target, revision: source.revision, readProof: source.readProof, setup: proposal };
        expect(await annexClient.reviewManagedSetup(FP, change, doc.scope)).toEqual(admission);
        expect(await annexClient.submitManagedSetup(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitManagedSetup(FP, target, admission, doc.scope)).rejects.toThrow('managed_setup_transport_retired');
        expect(await annexClient.requestManagedSetupOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/managed-setup'], ['POST', '/api/v1/projects/project/agents/agent/managed-setup/reviews'],
          ['POST', '/api/v1/managed-setup/operations'], ['GET', `/api/v1/managed-setup/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision, setup: proposal });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
        const { appLog } = await import('./log-service');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(source.readProof);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(doc.scope.nonce);
      });
      it('uses the setup-specific retired-read code before any copied-window review POST', async () => {
        const doc = document(), source = await read(doc.scope), other = document('2'.repeat(32));
        await expect(annexClient.reviewManagedSetup(FP, { target, revision: source.revision, readProof: source.readProof, setup: proposal }, other.scope))
          .rejects.toThrow('managed_setup_read_retired');
        expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-host'] as const)('refuses a copied or retired %s view before any review POST', async kind => {
        const doc = document(), source = await read(doc.scope);
        let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-target') selection = { ...target, agentId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewManagedSetup(host, { target: selection, revision: source.revision, readProof: source.readProof, setup: proposal }, scope)).rejects.toThrow();
        expect(requests).toHaveLength(1); expect(requests.filter(request => request.method === 'POST')).toHaveLength(0);
      });
      it.each(['document', 'transport'] as const)('withholds a deferred private read after original %s retirement', async kind => {
        const doc = document(); let release!: () => void;
        answers.push({ status: 200, body: view, hold: done => { release = done; } });
        const pending = annexClient.requestManagedSetup(FP, target, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (kind === 'document') doc.retire(); else annexClient._addConnectedSatelliteForTesting(FP);
        release(); await rejected; expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('binds the admission and status to the original document and sends no second POST after uncertainty', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), foreign = document('2'.repeat(32));
        answers.push({ status: 200, body: admission });
        await annexClient.reviewManagedSetup(FP, { target, revision: source.revision, readProof: source.readProof, setup: proposal }, doc.scope);
        await expect(annexClient.submitManagedSetup(FP, target, admission, foreign.scope)).rejects.toThrow('managed_setup_transport_retired');
        expect(requests).toHaveLength(2);
        answers.push({ status: 202, body: { invalid: 'uncertain original reply' } });
        await expect(annexClient.submitManagedSetup(FP, target, admission, doc.scope)).rejects.toThrow('managed_setup_invalid_response');
        await expect(annexClient.submitManagedSetup(FP, target, admission, doc.scope)).rejects.toThrow('managed_setup_transport_retired');
        await expect(annexClient.requestManagedSetupOutcome(FP, target, admission.operation, foreign.scope)).rejects.toThrow('managed_setup_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation) });
        expect(await annexClient.requestManagedSetupOutcome(FP, target, admission.operation, doc.scope)).toMatchObject({ applied: true });
        doc.retire(); await expect(annexClient.requestManagedSetupOutcome(FP, target, admission.operation, doc.scope)).rejects.toThrow();
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
      });
      it('does not accept a malformed host view or leak arbitrary host error text', async () => {
        const doc = document(); answers.push({ status: 200, body: { ...view, readProof: 'host supplied proof' } }, { status: 404, body: { error: 'PRIVATE_HOST_INSTRUCTION_ERROR' } });
        await expect(annexClient.requestManagedSetup(FP, target, doc.scope)).rejects.toThrow('managed_setup_invalid_response');
        await expect(annexClient.requestManagedSetup(FP, target, doc.scope)).rejects.toThrow('managed_setup_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(2);
      });
      it('charges managed setup annotations to the existing shared admission cap before any further POST', async () => {
        const { HOST_OPERATION_LIMITS } = await import('../../shared/remote-host-operation');
        const doc = document(), source = await read(doc.scope), change = { target, revision: source.revision, readProof: source.readProof, setup: proposal };
        let accepted = 0, rejected = false;
        for (let index = 0; index <= HOST_OPERATION_LIMITS.records; index++) {
          answers.push({ status: 200, body: ticket() });
          const before = requests.length;
          try { await annexClient.reviewManagedSetup(FP, change, doc.scope); accepted++; }
          catch (error) { expect(error).toMatchObject({ message: 'managed_setup_busy' }); expect(requests).toHaveLength(before); rejected = true; break; }
        }
        expect(rejected).toBe(true); expect(accepted).toBeGreaterThan(0); expect(accepted).toBeLessThanOrEqual(HOST_OPERATION_LIMITS.records);
        const before = requests.length;
        await expect(annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'remove' })).rejects.toThrow('agent_icon_busy');
        expect(requests).toHaveLength(before);
      });
    });

    describe('document-bound managed template transport', () => {
      const target = { templateId: 'template' };
      const draft = { name: 'Host template', description: 'Description', setup: { blocks: [], skills: [], mcps: ['builtin-mcp-clubhouse'] }, settings: { access: 'ask' as const } };
      const view = { version: 1, target, revision: 'a'.repeat(64), template: { ...draft, id: 'template', builtin: false }, templateRevision: 'c'.repeat(64), templates: [], parts: [], consumers: [] };
      const proposal = { ...draft, name: 'Human template' };
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { action: 'save', draft: proposal, consumers: [], changes: [], requiredAccess: [] } });
      const receipt = (operation: string) => ({ operation, subject: target, state: 'settled', applied: true, result: { templateId: 'template', templateRevision: 'c'.repeat(64), template: 'saved', complete: true, consumers: [] } });
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const scope: annexClient.InstructionDocumentScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('managed_templates_human_window_required'); } };
        return { scope, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestManagedTemplates(FP, target, scope);
      };
      it('uses the same document for read/review/one submit/status and strips all local proof material from the wire', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = receipt(admission.operation);
        expect(source.readProof).toMatch(/^[a-f0-9]{64}$/); expect(source.readProof).not.toBe(source.revision);
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        const change = { target, revision: source.revision, readProof: source.readProof, action: 'save' as const, draft: proposal };
        expect(await annexClient.reviewManagedTemplates(FP, change, doc.scope)).toEqual(admission);
        expect(await annexClient.submitManagedTemplates(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitManagedTemplates(FP, target, admission, doc.scope)).rejects.toThrow('managed_templates_transport_retired');
        expect(await annexClient.requestManagedTemplatesOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
          ['GET', '/api/v1/app/managed-templates/templates/template'], ['POST', '/api/v1/app/managed-templates/templates/template/reviews'],
          ['POST', '/api/v1/managed-templates/operations'], ['GET', `/api/v1/managed-templates/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision, action: 'save' as const, draft: proposal });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
        const { appLog } = await import('./log-service');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(source.readProof);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(doc.scope.nonce);
      });
      it('keeps a qualified-consumer receipt larger than the generic 64 KiB bound within the template transport budget', async () => {
        const doc = document(), source = await read(doc.scope), choices = Array.from({ length: 800 }, (_, i) => ({ projectId: 'project', agentId: 'agent-' + i }));
        const admission = { ...ticket(), summary: { ...ticket().summary, action: 'push', consumers: choices.map(c => ({ ...c, name: c.agentId, project: 'Project' })) } };
        answers.push({ status: 200, body: admission });
        await annexClient.reviewManagedTemplates(FP, { target, revision: source.revision, readProof: source.readProof, action: 'push', draft: proposal, consumers: choices }, doc.scope);
        const outcome = { ...receipt(admission.operation), result: { ...receipt(admission.operation).result, consumers: choices.map(c => ({ ...c, setup: 'saved', settings: 'saved', persistence: 'observed' })) } };
        expect(JSON.stringify(outcome).length).toBeGreaterThan(64 * 1024);
        answers.push({ status: 202, body: outcome }, { status: 200, body: outcome });
        expect(await annexClient.submitManagedTemplates(FP, target, admission, doc.scope)).toEqual(outcome);
        expect(await annexClient.requestManagedTemplatesOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
      });
      it('uses the template-specific retired-read code before any copied-window review POST', async () => {
        const doc = document(), source = await read(doc.scope), other = document('2'.repeat(32));
        await expect(annexClient.reviewManagedTemplates(FP, { target, revision: source.revision, readProof: source.readProof, action: 'save' as const, draft: proposal }, other.scope))
          .rejects.toThrow('managed_templates_read_retired');
        expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-host'] as const)('refuses a copied or retired %s view before any review POST', async kind => {
        const doc = document(), source = await read(doc.scope);
        let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-target') selection = { ...target, templateId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewManagedTemplates(host, { target: selection, revision: source.revision, readProof: source.readProof, action: 'save' as const, draft: proposal }, scope)).rejects.toThrow();
        expect(requests).toHaveLength(1); expect(requests.filter(request => request.method === 'POST')).toHaveLength(0);
      });
      it.each(['document', 'transport'] as const)('withholds a deferred private read after original %s retirement', async kind => {
        const doc = document(); let release!: () => void;
        answers.push({ status: 200, body: view, hold: done => { release = done; } });
        const pending = annexClient.requestManagedTemplates(FP, target, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (kind === 'document') doc.retire(); else annexClient._addConnectedSatelliteForTesting(FP);
        release(); await rejected; expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('binds the admission and status to the original document and sends no second POST after uncertainty', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), foreign = document('2'.repeat(32));
        answers.push({ status: 200, body: admission });
        await annexClient.reviewManagedTemplates(FP, { target, revision: source.revision, readProof: source.readProof, action: 'save' as const, draft: proposal }, doc.scope);
        await expect(annexClient.submitManagedTemplates(FP, target, admission, foreign.scope)).rejects.toThrow('managed_templates_transport_retired');
        expect(requests).toHaveLength(2);
        answers.push({ status: 202, body: { invalid: 'uncertain original reply' } });
        await expect(annexClient.submitManagedTemplates(FP, target, admission, doc.scope)).rejects.toThrow('managed_templates_invalid_response');
        await expect(annexClient.submitManagedTemplates(FP, target, admission, doc.scope)).rejects.toThrow('managed_templates_transport_retired');
        await expect(annexClient.requestManagedTemplatesOutcome(FP, target, admission.operation, foreign.scope)).rejects.toThrow('managed_templates_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation) });
        expect(await annexClient.requestManagedTemplatesOutcome(FP, target, admission.operation, doc.scope)).toMatchObject({ applied: true });
        doc.retire(); await expect(annexClient.requestManagedTemplatesOutcome(FP, target, admission.operation, doc.scope)).rejects.toThrow();
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
      });
      it('does not accept a malformed host view or leak arbitrary host error text', async () => {
        const doc = document(); answers.push({ status: 200, body: { ...view, readProof: 'host supplied proof' } }, { status: 404, body: { error: 'PRIVATE_HOST_INSTRUCTION_ERROR' } });
        await expect(annexClient.requestManagedTemplates(FP, target, doc.scope)).rejects.toThrow('managed_templates_invalid_response');
        await expect(annexClient.requestManagedTemplates(FP, target, doc.scope)).rejects.toThrow('managed_templates_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(2);
      });
      it('charges managed template annotations to the existing shared admission cap before any further POST', async () => {
        const { HOST_OPERATION_LIMITS } = await import('../../shared/remote-host-operation');
        const doc = document(), source = await read(doc.scope), change = { target, revision: source.revision, readProof: source.readProof, action: 'save' as const, draft: proposal };
        let accepted = 0, rejected = false;
        for (let index = 0; index <= HOST_OPERATION_LIMITS.records; index++) {
          answers.push({ status: 200, body: ticket() });
          const before = requests.length;
          try { await annexClient.reviewManagedTemplates(FP, change, doc.scope); accepted++; }
          catch (error) { expect(error).toMatchObject({ message: 'managed_templates_busy' }); expect(requests).toHaveLength(before); rejected = true; break; }
        }
        expect(rejected).toBe(true); expect(accepted).toBeGreaterThan(0); expect(accepted).toBeLessThanOrEqual(HOST_OPERATION_LIMITS.records);
        const before = requests.length;
        await expect(annexClient.reviewAgentIcon(FP, { target: { projectId: 'p', agentId: 'a' }, revision: view.revision, action: 'remove' })).rejects.toThrow('agent_icon_busy');
        expect(requests).toHaveLength(before);
      });
      it('separates template proof subjects from agent subjects and from the new-template target', async () => {
        const doc = document(), source = await read(doc.scope);
        await expect(annexClient.reviewManagedTemplates(FP, { target: {}, revision: source.revision, readProof: source.readProof, action: 'create', draft: proposal }, doc.scope)).rejects.toThrow('managed_templates_read_retired');
        const agent = { projectId: 'project', agentId: 'agent' };
        answers.push({ status: 200, body: { version: 1, target: agent, revision: view.revision, setup: { blocks: [], skills: [], mcps: [] }, parts: [] } });
        const foreign = await annexClient.requestManagedSetup(FP, agent, doc.scope);
        await expect(annexClient.reviewManagedTemplates(FP, { target, revision: view.revision, readProof: foreign.readProof, action: 'save', draft: proposal }, doc.scope)).rejects.toThrow('managed_templates_read_retired');
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(0);
      });
    });

    describe('document-bound staged managed skill transport', () => {
      const target = { projectId: 'project', agentId: 'agent', partId: 'skill' };
      const draft = { name: 'Skill', description: 'Description', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Host literal\r\n🙂' }] } };
      const bytes = Buffer.from(JSON.stringify(draft)), digest = createHash('sha256').update(bytes).digest('hex'), session = '12345678-1234-4000-8000-123456789abc';
      const stage = { session, mode: 'read', state: 'sealed', bytes: bytes.length, offset: bytes.length, digest, expiresInMs: 30_000 };
      const header = { version: 1, target, revision: 'a'.repeat(64), part: { id: 'skill', name: draft.name, description: draft.description, revision: 1, builtin: false }, selected: true, consumers: [], templates: [], payload: stage };
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController(); return { scope: { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('managed_skills_human_window_required'); } }, retire: () => controller.abort() };
      };
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: header }, { status: 200, body: { offset: 0, next: bytes.length, total: bytes.length, data: bytes.toString('base64'), digest } });
        return annexClient.requestManagedSkills(FP, target, scope);
      };
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { action: 'update', name: draft.name, description: draft.description, skillName: 'skill', files: 1, bytes: Buffer.byteLength(draft.content.files[0].content), payloadHash: canonicalHash(draft.content), shared: true, stageDigest: digest } });
      const uploadAnswers = () => answers.push({ status: 200, body: { ...stage, mode: 'write', state: 'receiving', offset: 0 } }, { status: 200, body: { ...stage, mode: 'write', state: 'receiving' } }, { status: 200, body: { ...stage, mode: 'write' } });
      it('verifies private chunks, uploads once, reviews the exact sealed digest and permits only original GET recovery after submit', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = { operation: admission.operation, subject: target, state: 'settled', applied: true, result: { partId: 'skill', complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested' } };
        expect(source.part?.content).toEqual(draft.content); uploadAnswers();
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        expect(await annexClient.reviewManagedSkills(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update', draft }, doc.scope)).toEqual(admission);
        expect(await annexClient.submitManagedSkills(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitManagedSkills(FP, target, admission, doc.scope)).rejects.toThrow('managed_skills_transport_retired');
        expect(await annexClient.requestManagedSkillsOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(r => r.method)).toEqual(['GET', 'GET', 'POST', 'POST', 'POST', 'POST', 'POST', 'GET']);
        expect(requests[5].body).toEqual({ revision: source.revision, action: 'update', stage: { session, digest } });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
      });
      it('uploads a native multi-file bundle larger than one control frame using bounded chunks without shortening it', async () => {
        const doc = document(), source = await read(doc.scope), text = 'x'.repeat(4 * 1024 * 1024), binary = Buffer.alloc(5 * 1024 * 1024).toString('base64');
        const value = { ...draft, content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: text }, { path: 'assets/data.bin', content: binary, encoding: 'base64' as const }] } };
        const body = Buffer.from(JSON.stringify(value)), sha = createHash('sha256').update(body).digest('hex'), receiving = { ...stage, mode: 'write', state: 'receiving', bytes: body.length, offset: 0, digest: sha };
        answers.push({ status: 200, body: receiving });
        for (let offset = 0; offset < body.length; offset += 256 * 1024) answers.push({ status: 200, body: { ...receiving, offset: Math.min(body.length, offset + 256 * 1024) } });
        answers.push({ status: 200, body: { ...receiving, state: 'sealed', offset: body.length } });
        const admission = ticket(); admission.summary = { ...admission.summary, files: 2, bytes: 9 * 1024 * 1024, stageDigest: sha, payloadHash: canonicalHash(value.content) };
        answers.push({ status: 200, body: admission });
        expect(await annexClient.reviewManagedSkills(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update', draft: value }, doc.scope)).toEqual(admission);
        const chunks = requests.filter(r => r.method === 'POST' && new URL(r.url).pathname.endsWith('/chunks'));
        expect(chunks.length).toBeGreaterThan(32); expect(chunks.every(r => Buffer.byteLength(JSON.stringify(r.body)) < 512 * 1024)).toBe(true);
        expect(Buffer.concat(chunks.map(r => Buffer.from(r.body.data, 'base64')))).toEqual(body);
      }, 30_000);
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-part', 'other-host'] as const)('refuses a copied or retired %s proof before the first upload POST', async kind => {
        const doc = document(), source = await read(doc.scope); let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-target') selection = { ...target, agentId: 'replacement' };
        if (kind === 'other-part') selection = { ...target, partId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewManagedSkills(host, { target: selection, revision: source.revision, readProof: source.readProof, action: 'update', draft }, scope)).rejects.toThrow();
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(0);
      });
      it('withholds a corrupted chunk and never provides a usable read proof', async () => {
        answers.push({ status: 200, body: header }, { status: 200, body: { offset: 0, next: bytes.length, total: bytes.length, data: Buffer.alloc(bytes.length).toString('base64'), digest } });
        await expect(annexClient.requestManagedSkills(FP, target, document().scope)).rejects.toThrow('managed_skills_invalid_response'); expect(requests).toHaveLength(2);
      });
      it('refuses a block-domain proof for the identical target and revision before any stage POST', async () => {
        const doc = document(); answers.push({ status: 200, body: { version: 1, target, revision: header.revision, part: { ...header.part, content: 'Block text' }, selected: true, consumers: [], templates: [] } });
        const block = await annexClient.requestManagedParts(FP, target, doc.scope);
        await expect(annexClient.reviewManagedSkills(FP, { target, revision: block.revision, readProof: block.readProof, action: 'update', draft }, doc.scope)).rejects.toThrow('managed_skills_read_retired');
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(0);
      });
      it('stops a retired document after a delayed begin response without sending a chunk, review or native submit', async () => {
        const doc = document(), source = await read(doc.scope); let finish!: () => void;
        answers.push({ status: 200, body: { ...stage, mode: 'write', state: 'receiving', offset: 0 }, hold: done => { finish = done; } });
        const pending = annexClient.reviewManagedSkills(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update', draft }, doc.scope), rejection = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeDefined()); doc.retire(); finish(); await rejection;
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(1);
      });
      it('does not retry an uncertain chunk POST and never reaches native admission', async () => {
        const doc = document(), source = await read(doc.scope);
        answers.push({ status: 200, body: { ...stage, mode: 'write', state: 'receiving', offset: 0 } }, { status: 503, body: { error: 'managed_skills_unavailable' } });
        await expect(annexClient.reviewManagedSkills(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update', draft }, doc.scope)).rejects.toThrow('managed_skills_unavailable');
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(2); expect(requests.some(r => r.url.endsWith('/reviews') || r.url.endsWith('/operations'))).toBe(false);
      });
    });

    describe('document-bound staged managed MCP transport', () => {
      const target = { projectId: 'project', agentId: 'agent', partId: 'mcp' };
      const draft = { name: 'MCP', description: 'Description', content: { serverKey: 'human-mcp', transport: 'stdio' as const, command: 'node', args: ['Host literal\r\n🙂'] } };
      const bytes = Buffer.from(JSON.stringify(draft)), digest = createHash('sha256').update(bytes).digest('hex'), session = '12345678-1234-4000-8000-123456789abc';
      const stage = { session, mode: 'read', state: 'sealed', bytes: bytes.length, offset: bytes.length, digest, expiresInMs: 30_000 };
      const header = { version: 1, target, revision: 'a'.repeat(64), part: { id: 'mcp', name: draft.name, description: draft.description, revision: 1, builtin: false }, selected: true, consumers: [], templates: [], payload: stage };
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController(); return { scope: { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('managed_mcps_human_window_required'); } }, retire: () => controller.abort() };
      };
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: header }, { status: 200, body: { offset: 0, next: bytes.length, total: bytes.length, data: bytes.toString('base64'), digest } });
        return annexClient.requestManagedMcps(FP, target, scope);
      };
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { action: 'update', name: draft.name, description: draft.description, serverKey: draft.content.serverKey, transport: draft.content.transport, payloadHash: canonicalHash(draft.content), shared: true, stageDigest: digest } });
      const uploadAnswers = () => answers.push({ status: 200, body: { ...stage, mode: 'write', state: 'receiving', offset: 0 } }, { status: 200, body: { ...stage, mode: 'write', state: 'receiving' } }, { status: 200, body: { ...stage, mode: 'write' } });
      it('verifies private chunks, uploads once, reviews the exact sealed digest and permits only original GET recovery after submit', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = { operation: admission.operation, subject: target, state: 'settled', applied: true, result: { partId: 'mcp', complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested' } };
        expect(source.part?.content).toEqual(draft.content); uploadAnswers();
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        expect(await annexClient.reviewManagedMcps(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update', draft }, doc.scope)).toEqual(admission);
        expect(await annexClient.submitManagedMcps(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitManagedMcps(FP, target, admission, doc.scope)).rejects.toThrow('managed_mcps_transport_retired');
        expect(await annexClient.requestManagedMcpsOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(r => r.method)).toEqual(['GET', 'GET', 'POST', 'POST', 'POST', 'POST', 'POST', 'GET']);
        expect(requests[5].body).toEqual({ revision: source.revision, action: 'update', stage: { session, digest } });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
      });
      it('uploads a native MCP arguments larger than one control frame using bounded chunks without shortening it', async () => {
        const doc = document(), source = await read(doc.scope);
        const value = { ...draft, content: { ...draft.content, args: ['x'.repeat(9 * 1024 * 1024)] } };
        const body = Buffer.from(JSON.stringify(value)), sha = createHash('sha256').update(body).digest('hex'), receiving = { ...stage, mode: 'write', state: 'receiving', bytes: body.length, offset: 0, digest: sha };
        answers.push({ status: 200, body: receiving });
        for (let offset = 0; offset < body.length; offset += 256 * 1024) answers.push({ status: 200, body: { ...receiving, offset: Math.min(body.length, offset + 256 * 1024) } });
        answers.push({ status: 200, body: { ...receiving, state: 'sealed', offset: body.length } });
        const admission = ticket(); admission.summary = { ...admission.summary, stageDigest: sha, payloadHash: canonicalHash(value.content) };
        answers.push({ status: 200, body: admission });
        expect(await annexClient.reviewManagedMcps(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update', draft: value }, doc.scope)).toEqual(admission);
        const chunks = requests.filter(r => r.method === 'POST' && new URL(r.url).pathname.endsWith('/chunks'));
        expect(chunks.length).toBeGreaterThan(32); expect(chunks.every(r => Buffer.byteLength(JSON.stringify(r.body)) < 512 * 1024)).toBe(true);
        expect(Buffer.concat(chunks.map(r => Buffer.from(r.body.data, 'base64')))).toEqual(body);
      }, 30_000);
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-part', 'other-host'] as const)('refuses a copied or retired %s proof before the first upload POST', async kind => {
        const doc = document(), source = await read(doc.scope); let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-target') selection = { ...target, agentId: 'replacement' };
        if (kind === 'other-part') selection = { ...target, partId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewManagedMcps(host, { target: selection, revision: source.revision, readProof: source.readProof, action: 'update', draft }, scope)).rejects.toThrow();
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(0);
      });
      it('withholds a corrupted chunk and never provides a usable read proof', async () => {
        answers.push({ status: 200, body: header }, { status: 200, body: { offset: 0, next: bytes.length, total: bytes.length, data: Buffer.alloc(bytes.length).toString('base64'), digest } });
        await expect(annexClient.requestManagedMcps(FP, target, document().scope)).rejects.toThrow('managed_mcps_invalid_response'); expect(requests).toHaveLength(2);
      });
      it('refuses a block-domain proof for the identical target and revision before any stage POST', async () => {
        const doc = document(); answers.push({ status: 200, body: { version: 1, target, revision: header.revision, part: { ...header.part, content: 'Block text' }, selected: true, consumers: [], templates: [] } });
        const block = await annexClient.requestManagedParts(FP, target, doc.scope);
        await expect(annexClient.reviewManagedMcps(FP, { target, revision: block.revision, readProof: block.readProof, action: 'update', draft }, doc.scope)).rejects.toThrow('managed_mcps_read_retired');
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(0);
      });
      it('stops a retired document after a delayed begin response without sending a chunk, review or native submit', async () => {
        const doc = document(), source = await read(doc.scope); let finish!: () => void;
        answers.push({ status: 200, body: { ...stage, mode: 'write', state: 'receiving', offset: 0 }, hold: done => { finish = done; } });
        const pending = annexClient.reviewManagedMcps(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update', draft }, doc.scope), rejection = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(finish).toBeDefined()); doc.retire(); finish(); await rejection;
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(1);
      });
      it('does not retry an uncertain chunk POST and never reaches native admission', async () => {
        const doc = document(), source = await read(doc.scope);
        answers.push({ status: 200, body: { ...stage, mode: 'write', state: 'receiving', offset: 0 } }, { status: 503, body: { error: 'managed_mcps_unavailable' } });
        await expect(annexClient.reviewManagedMcps(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update', draft }, doc.scope)).rejects.toThrow('managed_mcps_unavailable');
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(2); expect(requests.some(r => r.url.endsWith('/reviews') || r.url.endsWith('/operations'))).toBe(false);
      });
    });

    describe('document-bound managed block transport', () => {
      const target = { projectId: 'project', agentId: 'agent', partId: 'block' };
      const draft = { name: 'Block', description: 'Description', content: 'Host full literal block' };
      const view = { version: 1, target, revision: 'a'.repeat(64), part: { ...draft, id: 'block', revision: 1, builtin: false }, selected: true, consumers: [], templates: [] };
      const proposal = { ...draft, content: '\uFEFFHuman proposal🙂' };
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { action: 'update', draft: proposal, shared: true } });
      const receipt = (operation: string) => ({ operation, subject: target, state: 'settled', applied: true, result: { partId: 'block', complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested' } });
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const scope: annexClient.InstructionDocumentScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('managed_parts_human_window_required'); } };
        return { scope, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestManagedParts(FP, target, scope);
      };
      it('uses the same document for read/review/one submit/status and strips all local proof material from the wire', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = receipt(admission.operation);
        expect(source.readProof).toMatch(/^[a-f0-9]{64}$/); expect(source.readProof).not.toBe(source.revision);
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        const change = { target, revision: source.revision, readProof: source.readProof, action: 'update' as const, draft: proposal };
        expect(await annexClient.reviewManagedParts(FP, change, doc.scope)).toEqual(admission);
        expect(await annexClient.submitManagedParts(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitManagedParts(FP, target, admission, doc.scope)).rejects.toThrow('managed_parts_transport_retired');
        expect(await annexClient.requestManagedPartsOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/managed-blocks/parts/block'], ['POST', '/api/v1/projects/project/agents/agent/managed-blocks/parts/block/reviews'],
          ['POST', '/api/v1/managed-parts/operations'], ['GET', `/api/v1/managed-parts/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision, action: 'update' as const, draft: proposal });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
        const { appLog } = await import('./log-service');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(source.readProof);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(doc.scope.nonce);
      });
      it('uses the setup-specific retired-read code before any copied-window review POST', async () => {
        const doc = document(), source = await read(doc.scope), other = document('2'.repeat(32));
        await expect(annexClient.reviewManagedParts(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update' as const, draft: proposal }, other.scope))
          .rejects.toThrow('managed_parts_read_retired');
        expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-part', 'other-host'] as const)('refuses a copied or retired %s view before any review POST', async kind => {
        const doc = document(), source = await read(doc.scope);
        let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-part') selection = { ...target, partId: 'other' };
        if (kind === 'other-target') selection = { ...target, agentId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewManagedParts(host, { target: selection, revision: source.revision, readProof: source.readProof, action: 'update' as const, draft: proposal }, scope)).rejects.toThrow();
        expect(requests).toHaveLength(1); expect(requests.filter(request => request.method === 'POST')).toHaveLength(0);
      });
      it.each(['document', 'transport'] as const)('withholds a deferred private read after original %s retirement', async kind => {
        const doc = document(); let release!: () => void;
        answers.push({ status: 200, body: view, hold: done => { release = done; } });
        const pending = annexClient.requestManagedParts(FP, target, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (kind === 'document') doc.retire(); else annexClient._addConnectedSatelliteForTesting(FP);
        release(); await rejected; expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('binds the admission and status to the original document and sends no second POST after uncertainty', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), foreign = document('2'.repeat(32));
        answers.push({ status: 200, body: admission });
        await annexClient.reviewManagedParts(FP, { target, revision: source.revision, readProof: source.readProof, action: 'update' as const, draft: proposal }, doc.scope);
        await expect(annexClient.submitManagedParts(FP, target, admission, foreign.scope)).rejects.toThrow('managed_parts_transport_retired');
        expect(requests).toHaveLength(2);
        answers.push({ status: 202, body: { invalid: 'uncertain original reply' } });
        await expect(annexClient.submitManagedParts(FP, target, admission, doc.scope)).rejects.toThrow('managed_parts_invalid_response');
        await expect(annexClient.submitManagedParts(FP, target, admission, doc.scope)).rejects.toThrow('managed_parts_transport_retired');
        await expect(annexClient.requestManagedPartsOutcome(FP, target, admission.operation, foreign.scope)).rejects.toThrow('managed_parts_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation) });
        expect(await annexClient.requestManagedPartsOutcome(FP, target, admission.operation, doc.scope)).toMatchObject({ applied: true });
        doc.retire(); await expect(annexClient.requestManagedPartsOutcome(FP, target, admission.operation, doc.scope)).rejects.toThrow();
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
      });
      it('does not accept a malformed host view or leak arbitrary host error text', async () => {
        const doc = document(); answers.push({ status: 200, body: { ...view, readProof: 'host supplied proof' } }, { status: 404, body: { error: 'PRIVATE_HOST_INSTRUCTION_ERROR' } });
        await expect(annexClient.requestManagedParts(FP, target, doc.scope)).rejects.toThrow('managed_parts_invalid_response');
        await expect(annexClient.requestManagedParts(FP, target, doc.scope)).rejects.toThrow('managed_parts_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(2);
      });
      it('charges managed setup annotations to the existing shared admission cap before any further POST', async () => {
        const { HOST_OPERATION_LIMITS } = await import('../../shared/remote-host-operation');
        const doc = document(), source = await read(doc.scope), change = { target, revision: source.revision, readProof: source.readProof, action: 'update' as const, draft: proposal };
        let accepted = 0, rejected = false;
        for (let index = 0; index <= HOST_OPERATION_LIMITS.records; index++) {
          answers.push({ status: 200, body: ticket() });
          const before = requests.length;
          try { await annexClient.reviewManagedParts(FP, change, doc.scope); accepted++; }
          catch (error) { expect(error).toMatchObject({ message: 'managed_parts_busy' }); expect(requests).toHaveLength(before); rejected = true; break; }
        }
        expect(rejected).toBe(true); expect(accepted).toBeGreaterThan(0); expect(accepted).toBeLessThanOrEqual(HOST_OPERATION_LIMITS.records);
        const before = requests.length;
        await expect(annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'remove' })).rejects.toThrow('agent_icon_busy');
        expect(requests).toHaveLength(before);
      });
    });

    describe('document-bound provider MCP transport', () => {
      const target = { projectId: 'project', agentId: 'agent' };
      const view = { version: 1, target, revision: 'a'.repeat(64), content: 'Full existing host provider MCPs', provider: 'copilot-cli', relative: '.github/mcp.json', scope: 'agent-worktree', missing: false, editable: true };
      const content = JSON.stringify({ mcpServers: { proposed: { command: 'inert', args: ['🙂'] } } });
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { provider: view.provider, relative: view.relative, scope: view.scope, missing: false, content } });
      const receipt = (operation: string) => ({ operation, subject: target, state: 'settled', applied: true, result: { saved: true, created: false, cleanupFailed: false } });
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const scope: annexClient.InstructionDocumentScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('agent_provider_mcp_human_window_required'); } };
        return { scope, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestAgentProviderMcp(FP, target, scope);
      };
      const maximumBody = () => {
        const base = JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_MCP_PROPOSAL' } } });
        const free = 256 * 1024 - Buffer.byteLength(JSON.stringify({ revision: view.revision, content: base }));
        return JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_MCP_PROPOSAL' + 'x'.repeat(free) } } });
      };
      it('reads only the selected launch catalog through the pinned document transport', async () => {
        const doc = document();
        const metadata = { version: 1, target, editable: false, wrapperConfigured: true, catalog: [], defaultMcpIds: [], agentMcpIds: null, nextStartMcpIds: [] };
        answers.push({ status: 200, body: metadata });
        expect(await annexClient.requestAgentLaunchCatalog(FP, target, doc.scope)).toEqual(metadata);
        expect(requests).toHaveLength(1); expect(requests[0]).toMatchObject({ method: 'GET', url: expect.stringContaining('/api/v1/projects/project/agents/agent/launch-catalog') });
        answers.push({ status: 200, body: { ...metadata, target: { ...target, agentId: 'other' } } });
        await expect(annexClient.requestAgentLaunchCatalog(FP, target, doc.scope)).rejects.toThrow('agent_launch_catalog_invalid_response');
        doc.retire(); await expect(annexClient.requestAgentLaunchCatalog(FP, target, doc.scope)).rejects.toThrow();
        expect(requests).toHaveLength(2);
      });
      it.each(['raw', 'escaped', 'metadata'] as const)('classifies %s encoded oversize before any private review POST and emits only its bounded code', async kind => {
        const doc = document(), source = await read(doc.scope);
        const text = kind === 'metadata' ? maximumBody() + ' ' : JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_MCP_PROPOSAL' + (kind === 'raw' ? 'x'.repeat(256 * 1024) : '"'.repeat(90 * 1024)) } } });
        if (kind !== 'raw') expect(Buffer.byteLength(text)).toBeLessThan(256 * 1024);
        expect(Buffer.byteLength(JSON.stringify({ revision: source.revision, content: text }))).toBeGreaterThan(256 * 1024);
        const error = await annexClient.reviewAgentProviderMcp(FP, { target, revision: source.revision, readProof: source.readProof, content: text }, doc.scope).catch(value => value);
        expect(error).toMatchObject({ message: 'agent_provider_mcp_too_large' }); expect(String(error)).not.toContain('PRIVATE_MCP_PROPOSAL');
        expect(requests.map(request => request.method)).toEqual(['GET']);
        const { appLog } = await import('./log-service'); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_MCP_PROPOSAL');
      });
      it('keeps exact-size review dispatch and smaller valid changes distinct from local oversize refusal', async () => {
        const doc = document(), source = await read(doc.scope), text = maximumBody();
        expect(Buffer.byteLength(JSON.stringify({ revision: source.revision, content: text }))).toBe(256 * 1024);
        answers.push({ status: 413, body: { error: 'agent_provider_mcp_too_large' } }); // The host also bounds its larger review-response envelope.
        await expect(annexClient.reviewAgentProviderMcp(FP, { target, revision: source.revision, readProof: source.readProof, content: text }, doc.scope)).rejects.toThrow('agent_provider_mcp_too_large');
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST']); expect(requests[1].body).toEqual({ revision: source.revision, content: text });
        const small = ticket(); answers.push({ status: 200, body: small });
        expect(await annexClient.reviewAgentProviderMcp(FP, { target, revision: source.revision, readProof: source.readProof, content }, doc.scope)).toEqual(small);
      });
      it('keeps invalid shapes invalid even alongside oversized text and never echoes private values or sends a POST', async () => {
        const doc = document(), source = await read(doc.scope), base = { target, revision: source.revision, readProof: source.readProof, content: 'PRIVATE_MCP_PROPOSAL' + 'x'.repeat(256 * 1024) };
        for (const change of [null, [], { ...base, target: { ...target, agentId: '../PRIVATE_TARGET' } }, { ...base, revision: 'PRIVATE_INVALID_REVISION' }, { ...base, content: 1 }, { ...base, content: '\ud800' }, { ...base, path: '/PRIVATE_CONFIG' }]) {
          const error = await annexClient.reviewAgentProviderMcp(FP, change as never, doc.scope).catch(value => value);
          expect(error).toMatchObject({ message: 'agent_provider_mcp_invalid' }); expect(String(error)).not.toContain('PRIVATE_');
        }
        expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('uses the same document for read/review/one submit/status and strips all local proof material from the wire', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = receipt(admission.operation);
        expect(source.readProof).toMatch(/^[a-f0-9]{64}$/); expect(source.readProof).not.toBe(source.revision);
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        const change = { target, revision: source.revision, readProof: source.readProof, content };
        expect(await annexClient.reviewAgentProviderMcp(FP, change, doc.scope)).toEqual(admission);
        expect(await annexClient.submitAgentProviderMcp(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitAgentProviderMcp(FP, target, admission, doc.scope)).rejects.toThrow('agent_provider_mcp_transport_retired');
        expect(await annexClient.requestAgentProviderMcpOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/mcp-config'], ['POST', '/api/v1/projects/project/agents/agent/mcp-config/reviews'],
          ['POST', '/api/v1/agent-provider-mcp/operations'], ['GET', `/api/v1/agent-provider-mcp/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision, content });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
        const { appLog } = await import('./log-service');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(source.readProof);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(doc.scope.nonce);
      });
      it('uses the MCP-specific retired-read code before any copied-window review POST', async () => {
        const doc = document(), source = await read(doc.scope), other = document('2'.repeat(32));
        await expect(annexClient.reviewAgentProviderMcp(FP, { target, revision: source.revision, readProof: source.readProof, content }, other.scope))
          .rejects.toThrow('agent_provider_mcp_read_retired');
        expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-host'] as const)('refuses a copied or retired %s view before any review POST', async kind => {
        const doc = document(), source = await read(doc.scope);
        let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-target') selection = { ...target, agentId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewAgentProviderMcp(host, { target: selection, revision: source.revision, readProof: source.readProof, content }, scope)).rejects.toThrow();
        expect(requests).toHaveLength(1); expect(requests.filter(request => request.method === 'POST')).toHaveLength(0);
      });
      it.each(['document', 'transport'] as const)('withholds a deferred private read after original %s retirement', async kind => {
        const doc = document(); let release!: () => void;
        answers.push({ status: 200, body: view, hold: done => { release = done; } });
        const pending = annexClient.requestAgentProviderMcp(FP, target, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (kind === 'document') doc.retire(); else annexClient._addConnectedSatelliteForTesting(FP);
        release(); await rejected; expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('binds the admission and status to the original document and sends no second POST after uncertainty', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), foreign = document('2'.repeat(32));
        answers.push({ status: 200, body: admission });
        await annexClient.reviewAgentProviderMcp(FP, { target, revision: source.revision, readProof: source.readProof, content }, doc.scope);
        await expect(annexClient.submitAgentProviderMcp(FP, target, admission, foreign.scope)).rejects.toThrow('agent_provider_mcp_transport_retired');
        expect(requests).toHaveLength(2);
        answers.push({ status: 202, body: { invalid: 'uncertain original reply' } });
        await expect(annexClient.submitAgentProviderMcp(FP, target, admission, doc.scope)).rejects.toThrow('agent_provider_mcp_invalid_response');
        await expect(annexClient.submitAgentProviderMcp(FP, target, admission, doc.scope)).rejects.toThrow('agent_provider_mcp_transport_retired');
        await expect(annexClient.requestAgentProviderMcpOutcome(FP, target, admission.operation, foreign.scope)).rejects.toThrow('agent_provider_mcp_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation) });
        expect(await annexClient.requestAgentProviderMcpOutcome(FP, target, admission.operation, doc.scope)).toMatchObject({ applied: true });
        doc.retire(); await expect(annexClient.requestAgentProviderMcpOutcome(FP, target, admission.operation, doc.scope)).rejects.toThrow();
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
      });
      it('does not accept a malformed host view or leak arbitrary host error text', async () => {
        const doc = document(); answers.push({ status: 200, body: { ...view, readProof: 'host supplied proof' } }, { status: 404, body: { error: 'PRIVATE_HOST_INSTRUCTION_ERROR' } });
        await expect(annexClient.requestAgentProviderMcp(FP, target, doc.scope)).rejects.toThrow('agent_provider_mcp_invalid_response');
        await expect(annexClient.requestAgentProviderMcp(FP, target, doc.scope)).rejects.toThrow('agent_provider_mcp_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(2);
      });
      it('charges provider MCP annotations to the existing shared admission cap before any further POST', async () => {
        const { HOST_OPERATION_LIMITS } = await import('../../shared/remote-host-operation');
        const doc = document(), source = await read(doc.scope), change = { target, revision: source.revision, readProof: source.readProof, content };
        let accepted = 0, rejected = false;
        for (let index = 0; index <= HOST_OPERATION_LIMITS.records; index++) {
          answers.push({ status: 200, body: ticket() });
          const before = requests.length;
          try { await annexClient.reviewAgentProviderMcp(FP, change, doc.scope); accepted++; }
          catch (error) { expect(error).toMatchObject({ message: 'agent_provider_mcp_busy' }); expect(requests).toHaveLength(before); rejected = true; break; }
        }
        expect(rejected).toBe(true); expect(accepted).toBeGreaterThan(0); expect(accepted).toBeLessThanOrEqual(HOST_OPERATION_LIMITS.records);
        const before = requests.length;
        await expect(annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'remove' })).rejects.toThrow('agent_icon_busy');
        expect(requests).toHaveLength(before);
      });
    });

    describe('document-bound permission rules transport', () => {
      const target = { projectId: 'project', agentId: 'agent' };
      const view = { version: 1, target, revision: 'a'.repeat(64), content: '{"allow":["Read"]}', provider: 'claude-code', relative: '.claude/settings.local.json', scope: 'agent-worktree', missing: false, editable: true };
      const content = JSON.stringify({ allow: ['Read(🙂)'] });
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary: { provider: view.provider, relative: view.relative, scope: view.scope, missing: false, content } });
      const receipt = (operation: string) => ({ operation, subject: target, state: 'settled', applied: true, result: { saved: true } });
      const document = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const scope: annexClient.InstructionDocumentScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('agent_permissions_human_window_required'); } };
        return { scope, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.InstructionDocumentScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestAgentPermissions(FP, target, scope);
      };
      const maximumBody = () => {
        const base = JSON.stringify({ allow: ['PRIVATE_PERMISSIONS_PROPOSAL'] });
        const free = 256 * 1024 - Buffer.byteLength(JSON.stringify({ revision: view.revision, content: base }));
        return JSON.stringify({ allow: ['PRIVATE_PERMISSIONS_PROPOSAL' + 'x'.repeat(free)] });
      };
      it.each(['raw', 'escaped', 'metadata'] as const)('classifies %s encoded oversize before any private review POST and emits only its bounded code', async kind => {
        const doc = document(), source = await read(doc.scope);
        const text = kind === 'metadata' ? maximumBody() + ' ' : JSON.stringify({ allow: ['PRIVATE_PERMISSIONS_PROPOSAL' + (kind === 'raw' ? 'x'.repeat(256 * 1024) : '"'.repeat(90 * 1024))] });
        if (kind !== 'raw') expect(Buffer.byteLength(text)).toBeLessThan(256 * 1024);
        expect(Buffer.byteLength(JSON.stringify({ revision: source.revision, content: text }))).toBeGreaterThan(256 * 1024);
        const error = await annexClient.reviewAgentPermissions(FP, { target, revision: source.revision, readProof: source.readProof, content: text }, doc.scope).catch(value => value);
        expect(error).toMatchObject({ message: 'agent_permissions_too_large' }); expect(String(error)).not.toContain('PRIVATE_PERMISSIONS_PROPOSAL');
        expect(requests.map(request => request.method)).toEqual(['GET']);
        const { appLog } = await import('./log-service'); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_PERMISSIONS_PROPOSAL');
      });
      it('keeps exact-size review dispatch and smaller valid changes distinct from local oversize refusal', async () => {
        const doc = document(), source = await read(doc.scope), text = maximumBody();
        expect(Buffer.byteLength(JSON.stringify({ revision: source.revision, content: text }))).toBe(256 * 1024);
        answers.push({ status: 413, body: { error: 'agent_permissions_too_large' } }); // The host also bounds its larger review-response envelope.
        await expect(annexClient.reviewAgentPermissions(FP, { target, revision: source.revision, readProof: source.readProof, content: text }, doc.scope)).rejects.toThrow('agent_permissions_too_large');
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST']); expect(requests[1].body).toEqual({ revision: source.revision, content: text });
        const small = ticket(); answers.push({ status: 200, body: small });
        expect(await annexClient.reviewAgentPermissions(FP, { target, revision: source.revision, readProof: source.readProof, content }, doc.scope)).toEqual(small);
      });
      it('keeps invalid shapes invalid even alongside oversized text and never echoes private values or sends a POST', async () => {
        const doc = document(), source = await read(doc.scope), base = { target, revision: source.revision, readProof: source.readProof, content: 'PRIVATE_PERMISSIONS_PROPOSAL' + 'x'.repeat(256 * 1024) };
        for (const change of [null, [], { ...base, target: { ...target, agentId: '../PRIVATE_TARGET' } }, { ...base, revision: 'PRIVATE_INVALID_REVISION' }, { ...base, content: 1 }, { ...base, content: '\ud800' }, { ...base, path: '/PRIVATE_CONFIG' }]) {
          const error = await annexClient.reviewAgentPermissions(FP, change as never, doc.scope).catch(value => value);
          expect(error).toMatchObject({ message: 'agent_permissions_invalid' }); expect(String(error)).not.toContain('PRIVATE_');
        }
        expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('uses the same document for read/review/one submit/status and strips all local proof material from the wire', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), outcome = receipt(admission.operation);
        expect(source.readProof).toMatch(/^[a-f0-9]{64}$/); expect(source.readProof).not.toBe(source.revision);
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        const change = { target, revision: source.revision, readProof: source.readProof, content };
        expect(await annexClient.reviewAgentPermissions(FP, change, doc.scope)).toEqual(admission);
        expect(await annexClient.submitAgentPermissions(FP, target, admission, doc.scope)).toEqual(outcome);
        await expect(annexClient.submitAgentPermissions(FP, target, admission, doc.scope)).rejects.toThrow('agent_permissions_transport_retired');
        expect(await annexClient.requestAgentPermissionsOutcome(FP, target, admission.operation, doc.scope)).toEqual(outcome);
        expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/permission-rules'], ['POST', '/api/v1/projects/project/agents/agent/permission-rules/reviews'],
          ['POST', '/api/v1/agent-permissions/operations'], ['GET', `/api/v1/agent-permissions/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision, content });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(doc.scope.nonce);
        const { appLog } = await import('./log-service');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(source.readProof);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(doc.scope.nonce);
      });
      it('uses the permissions-specific retired-read code before any copied-window review POST', async () => {
        const doc = document(), source = await read(doc.scope), other = document('2'.repeat(32));
        await expect(annexClient.reviewAgentPermissions(FP, { target, revision: source.revision, readProof: source.readProof, content }, other.scope))
          .rejects.toThrow('agent_permissions_read_retired');
        expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it.each(['other-window', 'navigation', 'reconnect', 'same-id-transport', 'same-pin-renewal', 'other-target', 'other-host'] as const)('refuses a copied or retired %s view before any review POST', async kind => {
        const doc = document(), source = await read(doc.scope);
        let scope = doc.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = document('2'.repeat(32)).scope;
        if (kind === 'navigation') { doc.retire(); scope = document('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-id-transport') annexClient._addConnectedSatelliteForTesting(FP);
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-target') selection = { ...target, agentId: 'replacement' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewAgentPermissions(host, { target: selection, revision: source.revision, readProof: source.readProof, content }, scope)).rejects.toThrow();
        expect(requests).toHaveLength(1); expect(requests.filter(request => request.method === 'POST')).toHaveLength(0);
      });
      it.each(['document', 'transport'] as const)('withholds a deferred private read after original %s retirement', async kind => {
        const doc = document(); let release!: () => void;
        answers.push({ status: 200, body: view, hold: done => { release = done; } });
        const pending = annexClient.requestAgentPermissions(FP, target, doc.scope), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (kind === 'document') doc.retire(); else annexClient._addConnectedSatelliteForTesting(FP);
        release(); await rejected; expect(requests.map(request => request.method)).toEqual(['GET']);
      });
      it('binds the admission and status to the original document and sends no second POST after uncertainty', async () => {
        const doc = document(), source = await read(doc.scope), admission = ticket(), foreign = document('2'.repeat(32));
        answers.push({ status: 200, body: admission });
        await annexClient.reviewAgentPermissions(FP, { target, revision: source.revision, readProof: source.readProof, content }, doc.scope);
        await expect(annexClient.submitAgentPermissions(FP, target, admission, foreign.scope)).rejects.toThrow('agent_permissions_transport_retired');
        expect(requests).toHaveLength(2);
        answers.push({ status: 202, body: { invalid: 'uncertain original reply' } });
        await expect(annexClient.submitAgentPermissions(FP, target, admission, doc.scope)).rejects.toThrow('agent_permissions_invalid_response');
        await expect(annexClient.submitAgentPermissions(FP, target, admission, doc.scope)).rejects.toThrow('agent_permissions_transport_retired');
        await expect(annexClient.requestAgentPermissionsOutcome(FP, target, admission.operation, foreign.scope)).rejects.toThrow('agent_permissions_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation) });
        expect(await annexClient.requestAgentPermissionsOutcome(FP, target, admission.operation, doc.scope)).toMatchObject({ applied: true });
        doc.retire(); await expect(annexClient.requestAgentPermissionsOutcome(FP, target, admission.operation, doc.scope)).rejects.toThrow();
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
      });
      it('does not accept a malformed host view or leak arbitrary host error text', async () => {
        const doc = document(); answers.push({ status: 200, body: { ...view, readProof: 'host supplied proof' } }, { status: 404, body: { error: 'PRIVATE_HOST_INSTRUCTION_ERROR' } });
        await expect(annexClient.requestAgentPermissions(FP, target, doc.scope)).rejects.toThrow('agent_permissions_invalid_response');
        await expect(annexClient.requestAgentPermissions(FP, target, doc.scope)).rejects.toThrow('agent_permissions_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(2);
      });
      it('charges permission rules annotations to the existing shared admission cap before any further POST', async () => {
        const { HOST_OPERATION_LIMITS } = await import('../../shared/remote-host-operation');
        const doc = document(), source = await read(doc.scope), change = { target, revision: source.revision, readProof: source.readProof, content };
        let accepted = 0, rejected = false;
        for (let index = 0; index <= HOST_OPERATION_LIMITS.records; index++) {
          answers.push({ status: 200, body: ticket() });
          const before = requests.length;
          try { await annexClient.reviewAgentPermissions(FP, change, doc.scope); accepted++; }
          catch (error) { expect(error).toMatchObject({ message: 'agent_permissions_busy' }); expect(requests).toHaveLength(before); rejected = true; break; }
        }
        expect(rejected).toBe(true); expect(accepted).toBeGreaterThan(0); expect(accepted).toBeLessThanOrEqual(HOST_OPERATION_LIMITS.records);
        const before = requests.length;
        await expect(annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'remove' })).rejects.toThrow('agent_icon_busy');
        expect(requests).toHaveLength(before);
      });
    });

    describe('window-bound group board transport (#3999)', () => {
      const target = { groupProjectId: 'gp_board' };
      const view = { version: 1, target, revision: 'a'.repeat(64), maxPerTopic: 500, maxTotal: 2500, messageCount: 12, topicCount: 4 };
      const ticket = (summary: Record<string, unknown> = { action: 'clear', remove: 3, topics: [{ topic: 'ops', remove: 3, remain: 0 }] }) => ({ operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary });
      const receipt = (operation: string, extra: Record<string, unknown> = { applied: true, result: { removed: 3 } }) => ({ operation, subject: target, state: 'settled', ...extra });
      const board = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const scope: annexClient.GroupBoardWindowScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('group_board_human_window_required'); } };
        return { scope, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (scope: annexClient.GroupBoardWindowScope) => {
        answers.push({ status: 200, body: view }); return annexClient.requestGroupBoard(FP, target, scope);
      };
      it('reads, reviews the exact preview, submits once and recovers by GET only, with no local proof on the wire', async () => {
        const win = board(), source = await read(win.scope), admission = ticket(), outcome = receipt(admission.operation);
        expect(source.readProof).toMatch(/^[a-f0-9]{64}$/);
        answers.push({ status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        expect(await annexClient.reviewGroupBoard(FP, { target, revision: source.revision, readProof: source.readProof, action: 'clear' }, win.scope)).toEqual(admission);
        expect(await annexClient.submitGroupBoard(FP, target, admission, win.scope)).toEqual(outcome);
        await expect(annexClient.submitGroupBoard(FP, target, admission, win.scope)).rejects.toThrow('group_board_transport_retired');
        expect(await annexClient.requestGroupBoardOutcome(FP, target, admission.operation, win.scope)).toEqual(outcome);
        expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
          ['GET', '/api/v1/group-projects/gp_board/board-retention'], ['POST', '/api/v1/group-projects/gp_board/board-retention/reviews'],
          ['POST', '/api/v1/group-board/operations'], ['GET', `/api/v1/group-board/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision, action: 'clear' });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(win.scope.nonce);
      });
      it('refuses an admission whose preview is not the change asked for', async () => {
        const win = board(), source = await read(win.scope);
        answers.push({ status: 200, body: ticket({ action: 'retention', maxPerTopic: 1, maxTotal: 1, remove: 0, topics: [] }) });
        await expect(annexClient.reviewGroupBoard(FP, { target, revision: source.revision, readProof: source.readProof, action: 'retention', maxPerTopic: 2, maxTotal: 2 }, win.scope)).rejects.toThrow('group_board_invalid_response');
      });
      it.each(['other-window', 'navigation', 'reconnect', 'same-pin-renewal', 'other-target', 'other-host'] as const)('refuses a copied or retired %s view before any review POST', async kind => {
        const win = board(), source = await read(win.scope);
        let scope = win.scope, selection = target, host = FP;
        if (kind === 'other-window') scope = board('2'.repeat(32)).scope;
        if (kind === 'navigation') { win.retire(); scope = board('3'.repeat(32)).scope; }
        if (kind === 'reconnect') { annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient._addConnectedSatelliteForTesting(FP); }
        if (kind === 'same-pin-renewal') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        if (kind === 'other-target') selection = { groupProjectId: 'gp_other' };
        if (kind === 'other-host') { host = 'dd:05:dd:05'; annexClient._addConnectedSatelliteForTesting(host); }
        await expect(annexClient.reviewGroupBoard(host, { target: selection, revision: source.revision, readProof: source.readProof, action: 'clear' }, scope)).rejects.toThrow();
        expect(requests.filter(request => request.method === 'POST')).toHaveLength(0);
      });
      it('a lost submit reply permits only a GET from the original window, never a second POST', async () => {
        const win = board(), source = await read(win.scope), admission = ticket(), foreign = board('2'.repeat(32));
        answers.push({ status: 200, body: admission });
        await annexClient.reviewGroupBoard(FP, { target, revision: source.revision, readProof: source.readProof, action: 'clear' }, win.scope);
        await expect(annexClient.submitGroupBoard(FP, target, admission, foreign.scope)).rejects.toThrow('group_board_transport_retired');
        answers.push({ status: 202, body: { invalid: 'lost' } });
        await expect(annexClient.submitGroupBoard(FP, target, admission, win.scope)).rejects.toThrow('group_board_invalid_response');
        await expect(annexClient.submitGroupBoard(FP, target, admission, win.scope)).rejects.toThrow('group_board_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation, { applied: null, error: 'group_board_outcome_unknown' }) });
        expect(await annexClient.requestGroupBoardOutcome(FP, target, admission.operation, win.scope)).toMatchObject({ applied: null, error: 'group_board_outcome_unknown' });
        expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
      });
      it('an older host that lacks the route gets a typed refusal, without host error text', async () => {
        const win = board();
        answers.push({ status: 404, body: { error: 'not_found' } });
        await expect(annexClient.requestGroupBoard(FP, target, win.scope)).rejects.toThrow('group_board_host_unsupported');
        const source = await read(win.scope);
        answers.push({ status: 404, body: { error: '/private/native/path' } });
        await expect(annexClient.reviewGroupBoard(FP, { target, revision: source.revision, readProof: source.readProof, action: 'clear' }, win.scope)).rejects.toThrow('group_board_host_unsupported');
        answers.push({ status: 404, body: { error: 'group_board_target_unavailable' } });
        await expect(annexClient.requestGroupBoard(FP, target, win.scope)).rejects.toThrow('group_board_target_unavailable');
      });
    });

    describe('window-bound scope APPLY transport (#3999)', () => {
      const target = { groupProjectId: 'gp_scope_apply' }, scope = { level: 'app' as const, reach: 'local' as const };
      const summary = { version: 1, target, scope, leaving: [{ address: 'leaver', name: 'Host supplied name' }], returning: [] };
      const view = { ...summary, revision: 'a'.repeat(64), saved: { level: 'app', reach: 'network' }, projects: [{ id: 'host-project', name: 'Host project' }], options: { network: { available: true } } };
      const win = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        return { controller, scope: { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('window_retired'); } } };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (window: annexClient.GroupBoardWindowScope) => { answers.push({ status: 200, body: view }); return annexClient.requestGroupScopeApply(FP, target, scope, window); };
      it('consumes once before an uncertain POST and keeps only original-owner GET recovery after a reach change', async () => {
        const window = win(), source = await read(window.scope), admission = { operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary };
        answers.push({ status: 200, body: admission });
        await annexClient.reviewGroupScopeApply(FP, { target, scope, revision: source.revision, readProof: source.readProof }, window.scope);
        answers.push({ status: 202, body: { uncertain: true } });
        await expect(annexClient.submitGroupScopeApply(FP, target, admission, window.scope)).rejects.toThrow('invalid_response');
        await expect(annexClient.submitGroupScopeApply(FP, target, admission, window.scope)).rejects.toThrow('transport_retired');
        // Scope availability is not a condition of the owner's retained status.
        const result = { operation: admission.operation, subject: target, state: 'settled', applied: null, error: 'group_scope_apply_outcome_unknown', result: { members: [{ address: 'leaver', kind: 'leaving', membership: 'saved', binding: 'unresolved' }] } };
        answers.push({ status: 200, body: result });
        expect(await annexClient.requestGroupScopeApplyOutcome(FP, target, admission.operation, window.scope)).toEqual(result);
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([
          ['GET', '/api/v1/group-projects/gp_scope_apply/scope-change'], ['POST', '/api/v1/group-projects/gp_scope_apply/scope-change/reviews'],
          ['POST', '/api/v1/group-scope/operations'], ['GET', `/api/v1/group-scope/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ scope, revision: source.revision });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(window.scope.nonce);
      });
      it.each(['window', 'navigation', 'target', 'pair'] as const)('a changed %s invalidates the original read before review POST', async kind => {
        const window = win(), source = await read(window.scope);
        if (kind === 'navigation') window.controller.abort();
        if (kind === 'pair') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        await expect(annexClient.reviewGroupScopeApply(FP, { target: kind === 'target' ? { groupProjectId: 'gp_other' } : target, scope, revision: source.revision, readProof: source.readProof }, kind === 'window' ? win('2'.repeat(32)).scope : window.scope)).rejects.toThrow();
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(0);
      });
    });

    describe('window-bound group DELETE transport (#3999)', () => {
      const target = { groupProjectId: 'gp_delete' };
      const summary = { version: 1, target, members: [{ address: 'leaver', name: 'Host supplied name' }], impact: { members: ['Host supplied name (leaver)'], exclusions: [], canvases: [], actions: [], grants: [], messages: 1, topics: 1, machines: [], incompleteWindows: false } };
      const view = { ...summary, revision: 'a'.repeat(64) };
      const win = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        return { controller, scope: { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('window_retired'); } } };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      const read = async (window: annexClient.GroupBoardWindowScope) => { answers.push({ status: 200, body: view }); return annexClient.requestGroupDelete(FP, target, window); };
      it('consumes once before an uncertain POST and keeps only original-owner GET recovery after a reach change', async () => {
        const window = win(), source = await read(window.scope), admission = { operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary };
        answers.push({ status: 200, body: admission });
        await annexClient.reviewGroupDelete(FP, { target, revision: source.revision, readProof: source.readProof }, window.scope);
        answers.push({ status: 202, body: { uncertain: true } });
        await expect(annexClient.submitGroupDelete(FP, target, admission, window.scope)).rejects.toThrow('invalid_response');
        await expect(annexClient.submitGroupDelete(FP, target, admission, window.scope)).rejects.toThrow('transport_retired');
        // Scope availability is not a condition of the owner's retained status.
        const result = { operation: admission.operation, subject: target, state: 'settled', applied: null, error: 'group_delete_outcome_unknown', result: { stages: ['tombstone', 'canvases', 'guidance', 'roles', 'bindings', 'actions', 'stores'].map(stage => ({ stage, state: 'unresolved' })), members: [{ address: 'leaver', binding: 'unresolved' }] } };
        answers.push({ status: 200, body: result });
        expect(await annexClient.requestGroupDeleteOutcome(FP, target, admission.operation, window.scope)).toEqual(result);
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([
          ['GET', '/api/v1/group-projects/gp_delete/delete-impact'], ['POST', '/api/v1/group-projects/gp_delete/delete-impact/reviews'],
          ['POST', '/api/v1/group-delete/operations'], ['GET', `/api/v1/group-delete/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: source.revision });
        expect(JSON.stringify(requests)).not.toContain(source.readProof); expect(JSON.stringify(requests)).not.toContain(window.scope.nonce);
      });
      it.each(['window', 'navigation', 'target', 'pair'] as const)('a changed %s invalidates the original read before review POST', async kind => {
        const window = win(), source = await read(window.scope);
        if (kind === 'navigation') window.controller.abort();
        if (kind === 'pair') vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'renewed' } as never);
        await expect(annexClient.reviewGroupDelete(FP, { target: kind === 'target' ? { groupProjectId: 'gp_other' } : target, revision: source.revision, readProof: source.readProof }, kind === 'window' ? win('2'.repeat(32)).scope : window.scope)).rejects.toThrow();
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(0);
      });
    });

    describe('what a group change was reviewed for (#3999)', () => {
      const target = { groupProjectId: 'gp_kept' }, scope = { level: 'app' as const, reach: 'local' as const }, revision = 'a'.repeat(64);
      const window = () => { const controller = new AbortController(); return { nonce: '1'.repeat(32), signal: controller.signal, current() { /* open */ } }; };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      it('refuses a scope result about a member the person was not shown', async () => {
        const open = window(), summary = { version: 1, target, scope, leaving: [{ address: 'leaver', name: 'Leaver' }], returning: [] };
        answers.push({ status: 200, body: { ...summary, revision, saved: { level: 'app', reach: 'network' }, projects: [], options: { network: { available: true } } } });
        const view = await annexClient.requestGroupScopeApply(FP, target, scope, open), admission = { operation: crypto.randomUUID(), admission: 'b'.repeat(64), summary };
        answers.push({ status: 200, body: admission }); await annexClient.reviewGroupScopeApply(FP, { target, scope, revision, readProof: view.readProof }, open);
        const receipt = (address: string) => ({ operation: admission.operation, subject: target, state: 'settled', applied: null, error: 'group_scope_apply_outcome_unknown', result: { members: [{ address, kind: 'leaving', membership: 'saved', binding: 'unresolved' }] } });
        answers.push({ status: 200, body: receipt('stranger') }, { status: 200, body: receipt('stranger') }, { status: 200, body: receipt('leaver') });
        await expect(annexClient.submitGroupScopeApply(FP, target, admission, open)).rejects.toThrow('group_scope_apply_invalid_response');
        await expect(annexClient.requestGroupScopeApplyOutcome(FP, target, admission.operation, open)).rejects.toThrow('group_scope_apply_invalid_response');
        expect(await annexClient.requestGroupScopeApplyOutcome(FP, target, admission.operation, open)).toEqual(receipt('leaver'));
      });
      it('says an older host needs an update when the read is missing there, but not after a review was sent', async () => {
        const open = window(), summary = { version: 1, target, members: [], impact: { members: [], exclusions: [], canvases: [], actions: [], grants: [], messages: 0, topics: 0, machines: [], incompleteWindows: false } };
        answers.push({ status: 404, body: {} }, { status: 404, body: {} });
        await expect(annexClient.requestGroupScopeApply(FP, target, scope, open)).rejects.toThrow('group_scope_apply_host_unsupported');
        await expect(annexClient.requestGroupDelete(FP, target, open)).rejects.toThrow('group_delete_host_unsupported');
        answers.push({ status: 200, body: { ...summary, revision } }, { status: 404, body: {} });
        const view = await annexClient.requestGroupDelete(FP, target, open);
        await expect(annexClient.reviewGroupDelete(FP, { target, revision, readProof: view.readProof }, open)).rejects.toThrow('group_delete_not_supported_or_outcome_unknown');
      });
    });
    describe('read-only group scope preview transport (#3999)', () => {
      const target = { groupProjectId: 'gp_scope' };
      const scope = { level: 'project' as const, projectId: 'host-proj', reach: 'network' as const };
      const preview = { version: 1, target, scope, leaving: [{ address: 'a@host', name: 'Ada', projectId: 'host-proj' }], returning: [] };
      const win = (nonce = '1'.repeat(32)) => {
        const controller = new AbortController();
        const value: annexClient.GroupBoardWindowScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('group_board_human_window_required'); } };
        return { scope: value, retire: () => controller.abort() };
      };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin', pairingId: 'original' } as never); });
      it('sends one GET with the scope in a strict query and no body, nonce or proof', async () => {
        const w = win();
        answers.push({ status: 200, body: preview });
        expect(await annexClient.requestGroupScopePreview(FP, target, scope, w.scope)).toEqual(preview);
        expect(requests).toHaveLength(1);
        const url = new URL(requests[0].url);
        expect([requests[0].method, url.pathname, url.search]).toEqual(['GET', '/api/v1/group-projects/gp_scope/scope-preview', '?level=project&reach=network&projectId=host-proj']);
        expect(requests[0].body).toBeUndefined(); expect(JSON.stringify(requests)).not.toContain(w.scope.nonce);
      });
      it('an older host that lacks the route is group_scope_host_unsupported, with one GET and nothing else', async () => {
        answers.push({ status: 404, body: { error: 'not_found' } });
        await expect(annexClient.requestGroupScopePreview(FP, target, scope, win().scope)).rejects.toThrow('group_scope_host_unsupported');
        expect(requests.map(request => request.method)).toEqual(['GET']);
        answers.push({ status: 404, body: { error: 'group_scope_target_unavailable' } });
        await expect(annexClient.requestGroupScopePreview(FP, target, scope, win().scope)).rejects.toThrow('group_scope_target_unavailable');
      });
      it('refuses an answer for another scope or target, and a retired window before any request', async () => {
        answers.push({ status: 200, body: { ...preview, scope: { level: 'app', reach: 'network' } } });
        await expect(annexClient.requestGroupScopePreview(FP, target, scope, win().scope)).rejects.toThrow('group_scope_invalid_response');
        answers.push({ status: 200, body: { ...preview, target: { groupProjectId: 'gp_other' } } });
        await expect(annexClient.requestGroupScopePreview(FP, target, scope, win().scope)).rejects.toThrow('group_scope_invalid_response');
        const before = requests.length, w = win(); w.retire();
        await expect(annexClient.requestGroupScopePreview(FP, target, scope, w.scope)).rejects.toThrow();
        await expect(annexClient.requestGroupScopePreview(FP, target, { level: 'app', reach: 'local', projectId: 'x' } as never, win().scope)).rejects.toThrow('group_scope_invalid');
        // 400 multi-byte characters pass the field check but encode past the host's 512-character query cap.
        await expect(annexClient.requestGroupScopePreview(FP, target, { level: 'project', reach: 'local', projectId: 'é'.repeat(400) }, win().scope)).rejects.toThrow('group_scope_invalid');
        expect(requests).toHaveLength(before);
      });
    });

    describe('reviewed checkpoint transport (#4094)', () => {
      const target = { projectId: 'project', agentId: 'agent' };
      const view = { version: 1, target, revision: 'a'.repeat(64), turn: { sessionId: 'session', turnId: 'turn', shared: false, undoable: true }, canRevert: true, canUndo: true };
      const change = { target, revision: view.revision, action: 'revert' as const };
      const ticket = () => ({ operation: crypto.randomUUID(), admission: 'a'.repeat(64), summary: { action: 'revert', turnId: 'turn', force: false, shared: false, files: 1 } });
      const receipt = (operation: string) => ({ operation, subject: target, state: 'settled', applied: true, result: { reverted: ['src/file.ts'], conflicts: [], skipped: [], undoable: true } });
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as never); });

      it('reads, reviews, submits once and recovers the selected result through GET only', async () => {
        const admission = ticket(), outcome = receipt(admission.operation);
        answers.push({ status: 200, body: view }, { status: 200, body: admission }, { status: 202, body: outcome }, { status: 200, body: outcome });
        expect(await annexClient.requestCheckpoint(FP, target)).toEqual(view);
        expect(await annexClient.reviewCheckpoint(FP, change)).toEqual(admission);
        expect(await annexClient.submitCheckpoint(FP, target, admission)).toEqual(outcome);
        await expect(annexClient.submitCheckpoint(FP, target, admission)).rejects.toThrow('checkpoint_transport_retired');
        expect(await annexClient.requestCheckpointOutcome(FP, target, admission.operation)).toEqual(outcome);
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/checkpoints'], ['POST', '/api/v1/projects/project/agents/agent/checkpoints/reviews'],
          ['POST', '/api/v1/checkpoint/operations'], ['GET', `/api/v1/checkpoint/operations/${admission.operation}`],
        ]);
        expect(requests[1].body).toEqual({ revision: view.revision, action: 'revert' });
        expect(requests[2].body).toEqual({ operation: admission.operation, admission: admission.admission });
        expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalled();
      });

      it('rejects mismatched targets, operation identities and malformed host responses', async () => {
        const admission = ticket();
        answers.push({ status: 200, body: { ...view, target: { ...target, agentId: 'other' } } },
          { status: 200, body: { ...admission, summary: { ...admission.summary, action: 'undo' } } },
          { status: 200, body: admission });
        await expect(annexClient.requestCheckpoint(FP, target)).rejects.toThrow('checkpoint_invalid_response');
        await expect(annexClient.reviewCheckpoint(FP, change)).rejects.toThrow('checkpoint_invalid_response');
        await annexClient.reviewCheckpoint(FP, change);
        await expect(annexClient.submitCheckpoint(FP, { ...target, agentId: 'other' }, admission)).rejects.toThrow('checkpoint_transport_retired');
        for (const body of [{ ...receipt(admission.operation), operation: crypto.randomUUID() }, { ...receipt(admission.operation), subject: { ...target, agentId: 'other' } }, { ...receipt(admission.operation), result: undefined }]) {
          answers.push({ status: 200, body });
          await expect(annexClient.requestCheckpointOutcome(FP, target, admission.operation)).rejects.toThrow('checkpoint_invalid_response');
        }
        expect(requests.filter(r => r.method === 'POST')).toHaveLength(2);
      });

      it('reports coded refusal and does not expose arbitrary host text or fall back locally', async () => {
        answers.push({ status: 409, body: { error: 'checkpoint_stale' } }, { status: 404, body: { error: '/private/host/path' } });
        await expect(annexClient.reviewCheckpoint(FP, change)).rejects.toThrow('checkpoint_stale');
        await expect(annexClient.requestCheckpoint(FP, target)).rejects.toThrow('checkpoint_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(2);
      });

      it('retires a disconnected review and never posts its admission', async () => {
        const admission = ticket(); let release!: () => void;
        answers.push({ status: 200, body: admission, hold: done => { release = done; } });
        const pending = annexClient.reviewCheckpoint(FP, change), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        annexClient._receiveSatelliteDisconnectForTesting(FP); release(); await rejected;
        await expect(annexClient.submitCheckpoint(FP, target, admission)).rejects.toThrow('checkpoint_transport_retired');
        expect(requests).toHaveLength(1);
      });

      it('recovers a lost submit reply without a second POST', async () => {
        const admission = ticket(); answers.push({ status: 200, body: admission });
        await annexClient.reviewCheckpoint(FP, change);
        let release!: () => void;
        answers.push({ status: 202, body: receipt(admission.operation), hold: done => { release = done; } });
        const pending = annexClient.submitCheckpoint(FP, target, admission), rejected = expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        annexClient._receiveSatelliteDisconnectForTesting(FP); release(); await rejected;
        annexClient._addConnectedSatelliteForTesting(FP);
        await expect(annexClient.submitCheckpoint(FP, target, admission)).rejects.toThrow('checkpoint_transport_retired');
        answers.push({ status: 200, body: receipt(admission.operation) });
        expect(await annexClient.requestCheckpointOutcome(FP, target, admission.operation)).toMatchObject({ applied: true });
        expect(requests.map(r => r.method)).toEqual(['POST', 'POST', 'GET']);
      });
    });

    describe('HOST-15 reviewed icon and folder transport', () => {
      const target = { projectId: 'project', agentId: 'agent' };
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
      const image = `data:image/png;base64,${png.toString('base64')}`;
      const digest = createHash('sha256').update(png).digest('hex');
      const view = { version: 1, target, revision: 'a'.repeat(64), hasImage: false, emoji: null, editable: true };
      const ticket = (summary: unknown) => ({ operation: crypto.randomUUID(), admission: 'a'.repeat(64), summary });
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as never); });
      it('sends only the cropped image to dedicated routes and recovers by GET only', async () => {
        const admission = ticket({ action: 'set', bytes: png.length, digest }), receipt = { operation: admission.operation, subject: target, state: 'settled', applied: true };
        answers.push({ status: 200, body: view }, { status: 200, body: admission }, { status: 202, body: receipt }, { status: 200, body: receipt });
        expect(await annexClient.requestAgentIcon(FP, target)).toEqual(view);
        await annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'set', image });
        expect(await annexClient.submitAgentIcon(FP, target, admission)).toMatchObject({ applied: true });
        await expect(annexClient.submitAgentIcon(FP, target, admission)).rejects.toThrow('agent_icon_transport_retired');
        expect(await annexClient.requestAgentIconOutcome(FP, target, admission.operation)).toMatchObject({ state: 'settled' });
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([
          ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/projects/project/agents/agent/icon/reviews'],
          ['POST', '/api/v1/agent-icon/operations'], ['GET', `/api/v1/agent-icon/operations/${admission.operation}`]]);
        expect(requests[1].body).toEqual({ revision: view.revision, action: 'set', image });
      });
      it('discards a review that describes different bytes, and cross-target submits', async () => {
        const wrong = ticket({ action: 'set', bytes: png.length, digest: 'f'.repeat(64) });
        answers.push({ status: 200, body: wrong });
        await expect(annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'set', image })).rejects.toThrow('agent_icon_invalid_response');
        await expect(annexClient.submitAgentIcon(FP, target, wrong)).rejects.toThrow('agent_icon_transport_retired');
        const good = ticket({ action: 'remove', bytes: 0, digest: null }); answers.push({ status: 200, body: good });
        await annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'remove' });
        await expect(annexClient.submitAgentIcon(FP, { ...target, agentId: 'other' }, good)).rejects.toThrow('agent_icon_transport_retired');
        expect(requests).toHaveLength(2);
      });
      it('shows only coded refusals and never host text or paths', async () => {
        answers.push({ status: 409, body: { error: 'agent_icon_stale' } }, { status: 404, body: { error: '/private/native/path' } }, { status: 500, body: { error: 'folder_setting_path_invalid' } });
        await expect(annexClient.reviewAgentIcon(FP, { target, revision: view.revision, action: 'remove' })).rejects.toThrow('agent_icon_stale');
        await expect(annexClient.requestAgentIcon(FP, target)).rejects.toThrow('agent_icon_not_supported_or_outcome_unknown');
        await expect(annexClient.requestAgentIcon(FP, target)).rejects.toThrow('agent_icon_request_refused');
      });
      it('reads folder settings and reviews a typed host path through the same lease rules', async () => {
        const row = { target: { kind: 'goobers.instanceRoot' }, label: 'Goobers instance root', scope: 'App', value: '', revision: 'b'.repeat(64) };
        const change = { target: row.target, revision: row.revision, expected: '', value: '/host/path' } as const;
        const admission = ticket({ value: '/host/path' }), receipt = { operation: admission.operation, subject: row.target, state: 'settled', applied: true };
        answers.push({ status: 200, body: { version: 1, settings: [row], truncated: false } }, { status: 200, body: admission }, { status: 202, body: receipt });
        expect((await annexClient.requestFolderSettings(FP)).settings).toHaveLength(1);
        await annexClient.reviewFolderSetting(FP, change);
        expect(await annexClient.submitFolderSetting(FP, row.target as never, admission)).toMatchObject({ applied: true });
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([['GET', '/api/v1/folder-settings'], ['POST', '/api/v1/folder-settings/reviews'], ['POST', '/api/v1/folder-settings/operations']]);
        expect(requests[1].body).toEqual(change);
      });
      it('refuses a review whose path turned into a clear or the reverse', async () => {
        const target2 = { kind: 'goobers.instanceRoot' } as const;
        answers.push({ status: 200, body: ticket({ value: '' }) });
        await expect(annexClient.reviewFolderSetting(FP, { target: target2, revision: 'b'.repeat(64), expected: '', value: '/x' })).rejects.toThrow('folder_setting_invalid_response');
      });
    });

    describe('selected-host Actions transport (#4000)', () => {
      const value = { actions: [], usage: [], context: { agents: [], projects: [], devices: [], groupProjects: [], orchestrators: [] } };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as never); });
      it('uses dedicated pinned catalog/history/intent/status routes without mobile-command or local fallbacks', async () => {
        answers.push({ status: 200, body: value }, { status: 200, body: { operation: 'fixture', admission: 'inert-host-admission' } }, { status: 200, body: [] }, { status: 200, body: { operation: 'fixture', state: 'completed', runId: 'mock-run' } }, { status: 200, body: { operation: 'fixture', state: 'completed' } });
        expect(await annexClient.requestActionsCatalog(FP)).toEqual(value);
        expect(await annexClient.requestActionsAdmission(FP)).toEqual({ operation: 'fixture', admission: 'inert-host-admission' });
        expect(await annexClient.requestActionsHistory(FP, 'action?/#')).toEqual([]);
        const intent = { operation: 'fixture', admission: 'inert-host-admission', change: { type: 'run' as const, id: 'host-action', expected: 'a'.repeat(64) } };
        expect(await annexClient.submitActionsIntent(FP, intent)).toMatchObject({ runId: 'mock-run' });
        await annexClient.requestActionsOutcome(FP, 'fixture');
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([
          ['GET', '/api/v1/actions/catalog'], ['GET', '/api/v1/actions/admission'], ['GET', '/api/v1/actions/history/action%3F%2F%23'], ['POST', '/api/v1/actions/operations'], ['GET', '/api/v1/actions/operations/fixture'],
        ]);
        expect(requests[3].body).toEqual(intent);
      });
      it('reports an old-host refusal without retrying the mutation', async () => {
        answers.push({ status: 404, body: { private: '/host/private/body' } });
        await expect(annexClient.submitActionsIntent(FP, { operation: 'fixture', admission: 'inert-host-admission', change: { type: 'run', id: 'action', expected: 'a'.repeat(64) } })).rejects.toThrow('actions_not_supported_or_outcome_unknown');
        expect(requests).toHaveLength(1);
      });
      it('rejects a late mutation reply after host pin replacement without resubmission', async () => {
        let release!: () => void;
        answers.push({ status: 200, body: { operation: 'fixture', state: 'completed', runId: 'late' }, hold: done => { release = done; } });
        const response = annexClient.submitActionsIntent(FP, { operation: 'fixture', admission: 'inert-host-admission', change: { type: 'run', id: 'action', expected: 'a'.repeat(64) } });
        const rejected = expect(response).rejects.toThrow(/aborted|revoked/);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'replaced-pin' } as never);
        release(); await rejected; expect(requests).toHaveLength(1);
      });
    });

    describe('selected-host helper settings transport (#4000)', () => {
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as never); });
      it('reads and changes only the selected host helper defaults using bounded dedicated routes', async () => {
        const settings = { defaultTemplate: 'host-template', templateChoice: false, globalHelperCap: 6, templates: [{ id: 'host-template', name: 'Host template' }] };
        const admission = { operation: 'fixture', admission: 'inert' };
        answers.push({ status: 200, body: settings }, { status: 200, body: admission }, { status: 200, body: { operation: 'fixture', state: 'completed' } }, { status: 200, body: { operation: 'fixture', state: 'completed' } });
        expect(await annexClient.requestHelperSettings(FP)).toEqual(settings); expect(await annexClient.requestHelperSettingsAdmission(FP)).toEqual(admission);
        const intent = { ...admission, change: { key: 'templateChoice' as const, value: true, expected: false } };
        await annexClient.submitHelperSettingsIntent(FP, intent); await annexClient.requestHelperSettingsOutcome(FP, 'fixture');
        expect(requests.map(r => [r.method, new URL(r.url).pathname])).toEqual([['GET', '/api/v1/helper-settings'], ['GET', '/api/v1/helper-settings/admission'], ['POST', '/api/v1/helper-settings/operations'], ['GET', '/api/v1/helper-settings/operations/fixture']]);
        expect(requests[2].body).toEqual(intent);
      });
    });

    describe('remote image transport (#2398)', () => {
      const ref = `${'a'.repeat(64)}.png`;
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const caps = { richContent: { version: 1, enabled: true, maximumBytes: 8 * 1024 * 1024 }, attachments: { version: 1, imageTypes: ['image/png'], maxImageBytes: 3932160, maxCount: 10 } };
      const image = { kind: 'image', name: ref, mimeType: 'image/png', base64: png.toString('base64') };
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as never); });
      it('reads only the pinned host ref route through the actual bounded request path', async () => {
        answers.push({ status: 200, body: caps }, { status: 200, body: image });
        expect(await annexClient.requestChatMedia(FP, 'a?/#', ref)).toEqual({ mimeType: 'image/png', data: new Uint8Array(png) });
        expect(requests.map((r) => r.url)).toEqual([expect.stringContaining('/api/v1/mobile/capabilities'), expect.stringContaining(`/api/v1/mobile/agents/a%3F%2F%23/content?mediaRef=${ref}`)]);
      });
      it.each(['disconnect', 'pin'])('discards a valid media response after %s without local fallback', async (change) => {
        let finish: (() => void) | undefined;
        answers.push({ status: 200, body: caps }, { status: 200, body: image, hold: (done) => { finish = done; } });
        const pending = annexClient.requestChatMedia(FP, 'a', ref);
        const rejected = expect(pending).rejects.toThrow(/aborted|revoked/);
        await vi.waitFor(() => expect(finish).toBeDefined());
        if (change === 'disconnect') annexClient._receiveSatelliteDisconnectForTesting(FP);
        else vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'replacement-pin' } as never);
        finish!(); await rejected;
      });
      it('writes raw image bytes, never a JSON path or base64 wrapper', async () => {
        const writes: Buffer[] = [];
        vi.mocked(https.request).mockImplementation(((_url: string, options: https.RequestOptions, callback: (response: unknown) => void) => Object.assign(new EventEmitter(), {
          destroy: vi.fn(), write: (bytes: Buffer) => writes.push(bytes), end: () => {
            const response = Object.assign(new EventEmitter(), { statusCode: 200 }); callback(response);
            response.emit('data', Buffer.from(JSON.stringify(options.method === 'GET' ? caps : { version: 1, attachmentId: 'id', mimeType: 'image/png', bytes: png.length }))); response.emit('end');
          },
        })) as never);
        expect(await annexClient.requestChatImageUpload(FP, 'agent', png)).toMatchObject({ attachmentId: 'id' });
        expect(writes).toEqual([png]);
      });
    });

    describe('selected Dispatcher role transport', () => {
      const response = (): SelectedDispatcherDetails => ({ version: 1, role: 'dispatcher', agentId: 'role1', details: { version: 1, agentId: 'role1', readOnly: true, readAt: 1, providerId: 'PRIVATE_ROLE_RESPONSE', running: false, status: 'sleeping', spawnedAt: null,
        sessionId: null, nativeSessionId: null, settings: null, cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1 })) } });
      beforeEach(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as never); });
      it('uses only the selected pinned host and fixed metadata GET, retaining no role response on satellites', async () => {
        const value = response(); answers.push({ status: 200, body: value });
        expect(await annexClient.requestDispatcherDetails(FP)).toEqual({ status: 'ok', value });
        expect(requests).toHaveLength(1); expect(requests[0]).toMatchObject({ method: 'GET' });
        expect(requests[0].url).toContain('/api/v1/dispatcher/details'); expect(requests[0].url).not.toContain('?');
        expect(await annexClient.requestDispatcherDetails('role@other-machine')).toEqual({ status: 'offline' }); expect(requests).toHaveLength(1);
        expect(JSON.stringify(annexClient.getSatellites())).not.toContain('PRIVATE_ROLE_RESPONSE');
      });
      it('keeps legacy/unbound/changed, denied and busy responses distinct without fallback URLs or error text', async () => {
        for (const status of [404, 405, 409, 401, 403, 429, 500]) {
          answers.push({ status, body: { private: 'PRIVATE_HOST_ERROR' } });
          const result = await annexClient.requestDispatcherDetails(FP);
          expect(result.status).toBe([404, 405, 409].includes(status) ? 'unavailable' : status === 401 || status === 403 ? 'forbidden' : status === 429 ? 'rate_limited' : 'error');
          expect(JSON.stringify(result)).not.toContain('PRIVATE_HOST_ERROR');
        }
        expect(requests.every((r) => r.url.endsWith('/api/v1/dispatcher/details'))).toBe(true);
      });
      it('rejects wrong role/id, private wrapper fields and every partial page kind', async () => {
        for (const patch of [{ role: 'controller' }, { agentId: 'other' }, { receipt: {} }]) {
          answers.push({ status: 200, body: { ...response(), ...patch } }); expect(await annexClient.requestDispatcherDetails(FP)).toEqual({ status: 'error' });
        }
        for (const field of ['helperPageOnly', 'connectionPageOnly', 'inventoryPageOnly']) {
          const value = response(); Object.assign(value.details, { [field]: true }); answers.push({ status: 200, body: value });
          expect(await annexClient.requestDispatcherDetails(FP)).toEqual({ status: 'error' });
        }
      });
      it('pages role Connections bound to the first page\'s role agent, with older hosts unavailable', async () => {
        const query = { card: 'connections' as const, source: 'incoming' as const, offset: 25, projectOffset: 0 };
        const page = (agentId = 'role1', source: NonNullable<RemoteDetailsCard['connectionPage']>['source'] = 'incoming') => { const value = response(); value.agentId = agentId; Object.assign(value.details, { agentId, connectionPageEnvelope: 1, connectionPageOnly: true, connectionPages: 1 });
          value.details.cards = value.details.cards.map((c): RemoteDetailsCard => c.id === 'connections' ? { ...c, connectionPage: { source, offset: 25, projectOffset: 0, next: null, known: 0, complete: true } } : { ...c, requested: false }); return value; };
        const value = page(); answers.push({ status: 200, body: value });
        expect(await annexClient.requestDispatcherDetails(FP, query, 'role1')).toEqual({ status: 'ok', value });
        expect(requests.at(-1)!.url).toContain('/api/v1/dispatcher/details?card=connections&source=incoming&offset=25&projectOffset=0');
        // A different role between pages, a mismatched page or a whole read is an error, never admitted.
        for (const body of [page('role2'), page('role1', 'outgoing'), response()]) {
          answers.push({ status: 200, body }); expect(await annexClient.requestDispatcherDetails(FP, query, 'role1')).toEqual({ status: 'error' });
        }
        answers.push({ status: 400, body: { error: 'invalid_dispatcher_details_query' } });
        expect(await annexClient.requestDispatcherDetails(FP, query, 'role1')).toEqual({ status: 'unavailable' });
        const before = requests.length;
        expect(await annexClient.requestDispatcherDetails(FP, query)).toEqual({ status: 'error' });
        expect(await annexClient.requestDispatcherDetails(FP, { card: 'orchestrate', source: 'helpers' } as never, 'role1')).toEqual({ status: 'error' });
        expect(requests).toHaveLength(before);
        // A whole read keeps 400 as an error; only a page query maps it to unavailable.
        answers.push({ status: 400, body: {} }); expect(await annexClient.requestDispatcherDetails(FP)).toEqual({ status: 'error' });
      });

      it('pages role Actions relationships bound to the role agent and the requested page, with older hosts unavailable (#14)', async () => {
        const selection = 'e'.repeat(64), query = { card: 'actions' as const, source: 'selected-action-relationships' as const, offset: 25, selection };
        const page = (agentId = 'role1', patch: Record<string, unknown> = {}) => { const value = response(); value.agentId = agentId;
          Object.assign(value.details, { agentId, inventoryPages: 1, inventorySources: ['selected-action-relationships'], inventoryPageOnly: true,
            inventoryPage: { version: 1, source: 'selected-action-relationships', state: 'unavailable', offset: 25, reason: 'changed', observedAt: 1, notes: [], ...patch } });
          value.details.cards = value.details.cards.map((c): RemoteDetailsCard => c.id === 'actions' ? c : { ...c, requested: false }); return value; };
        const value = page(); answers.push({ status: 200, body: value });
        expect(await annexClient.requestDispatcherDetails(FP, query, 'role1')).toEqual({ status: 'ok', value });
        expect(requests.at(-1)!.url).toContain(`/api/v1/dispatcher/details?card=actions&source=selected-action-relationships&offset=25&selection=${selection}`);
        // Another role agent, another page or a whole read is an error, never admitted.
        for (const body of [page('role2'), page('role1', { offset: 0 }), response()]) {
          answers.push({ status: 200, body }); expect(await annexClient.requestDispatcherDetails(FP, query, 'role1')).toEqual({ status: 'error' });
        }
        answers.push({ status: 400, body: { error: 'invalid_dispatcher_details_query' } });
        expect(await annexClient.requestDispatcherDetails(FP, query, 'role1')).toEqual({ status: 'unavailable' });
        const before = requests.length;
        expect(await annexClient.requestDispatcherDetails(FP, query)).toEqual({ status: 'error' });
        for (const bad of [{ ...query, selection: undefined }, { ...query, offset: 30 }, { ...query, projectOffset: 0 }, { card: 'actions', source: 'selected-managed-skills' }]) {
          expect(await annexClient.requestDispatcherDetails(FP, bad as never, 'role1')).toEqual({ status: 'error' });
        }
        expect(requests).toHaveLength(before);
      });

      it.each(['connections', 'actions'] as const)('captures the %s page query before any await: later caller mutation changes neither the URL nor the response binding', async (card) => {
        const selection = 'f'.repeat(64);
        const query: Record<string, unknown> = card === 'actions' ? { card, source: 'selected-action-relationships', offset: 25, selection } : { card, source: 'incoming', offset: 25, projectOffset: 0 };
        const value = response();
        if (card === 'actions') {
          Object.assign(value.details, { inventoryPages: 1, inventorySources: ['selected-action-relationships'], inventoryPageOnly: true, inventoryPage: { version: 1, source: 'selected-action-relationships', state: 'unavailable', offset: 25, reason: 'changed', observedAt: 1, notes: [] } });
          value.details.cards = value.details.cards.map((c): RemoteDetailsCard => c.id === 'actions' ? c : { ...c, requested: false });
        } else {
          Object.assign(value.details, { connectionPageEnvelope: 1, connectionPageOnly: true, connectionPages: 1 });
          value.details.cards = value.details.cards.map((c): RemoteDetailsCard => c.id === 'connections' ? { ...c, connectionPage: { source: 'incoming', offset: 25, projectOffset: 0, next: null, known: 0, complete: true } } : { ...c, requested: false });
        }
        answers.push({ status: 200, body: value });
        const pending = annexClient.requestDispatcherDetails(FP, query as never, 'role1');
        Object.assign(query, card === 'actions' ? { offset: 50, selection: 'a'.repeat(64) } : { source: 'outgoing', offset: 0 });
        expect(await pending).toEqual({ status: 'ok', value });
        expect(requests.at(-1)!.url).toContain(card === 'actions' ? `card=actions&source=selected-action-relationships&offset=25&selection=${selection}` : 'card=connections&source=incoming&offset=25&projectOffset=0');
      });

      it('reads each caller query field once: a getter changing on a later read cannot desynchronize validation, URL and response binding', async () => {
        const selection = 'f'.repeat(64); let reads = 0;
        const query = { card: 'actions', source: 'selected-action-relationships', selection, get offset() { reads += 1; return reads === 1 ? 25 : 50; } };
        const value = response();
        Object.assign(value.details, { inventoryPages: 1, inventorySources: ['selected-action-relationships'], inventoryPageOnly: true, inventoryPage: { version: 1, source: 'selected-action-relationships', state: 'unavailable', offset: 25, reason: 'changed', observedAt: 1, notes: [] } });
        value.details.cards = value.details.cards.map((c): RemoteDetailsCard => c.id === 'actions' ? c : { ...c, requested: false });
        answers.push({ status: 200, body: value });
        expect(await annexClient.requestDispatcherDetails(FP, query as never, 'role1')).toEqual({ status: 'ok', value });
        expect(reads).toBe(1); expect(requests.at(-1)!.url).toContain(`offset=25&selection=${selection}`);
      });

      it.each(['pin', 'kind', 'role', 'pending', 'removed'] as const)('fences an in-flight response after peer %s changes, including in-place peer mutation', async (mode) => {
        let peer: Record<string, unknown> | undefined = { fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' };
        vi.mocked(annexPeers.getPeer).mockImplementation(() => peer as never);
        let finish!: () => void;
        vi.mocked(https.request).mockImplementationOnce(((_url: string, _opts: unknown, callback: (response: unknown) => void) => Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn(), end: () => {
          finish = () => { const res = Object.assign(new EventEmitter(), { statusCode: 200 }); callback(res); res.emit('data', Buffer.from(JSON.stringify(response()))); res.emit('end'); };
        } })) as never);
        const pending = annexClient.requestDispatcherDetails(FP);
        if (mode === 'removed') peer = undefined;
        else peer[mode === 'pin' ? 'tlsCertificateFingerprint' : mode === 'pending' ? 'networkPending' : mode] = mode === 'pin' ? 'new-pin' : mode === 'pending' ? true : mode === 'kind' ? 'phone' : 'controller';
        finish(); expect(await pending).toEqual({ status: 'offline' });
      });
      it('fences a role response across an in-place reconnect generation', async () => {
        let finish!: () => void;
        vi.mocked(https.request).mockImplementationOnce(((_url: string, _opts: unknown, callback: (response: unknown) => void) => Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn(), end: () => {
          finish = () => { const res = Object.assign(new EventEmitter(), { statusCode: 200 }); callback(res); res.emit('data', Buffer.from(JSON.stringify(response()))); res.emit('end'); };
        } })) as never);
        const pending = annexClient.requestDispatcherDetails(FP), epoch = annexClient.getSatellite(FP)!.connectionGeneration;
        annexClient._receiveSatelliteDisconnectForTesting(FP); annexClient.connect(FP);
        await vi.waitFor(() => expect(annexClient.getSatellite(FP)?.state).toBe('connected'));
        expect(annexClient.getSatellite(FP)!.connectionGeneration).toBeGreaterThan(epoch!);
        finish(); expect(await pending).toEqual({ status: 'offline' });
      });
    });

    describe('controller-only request routes', () => {
      let targetPeer: AnnexPeer | undefined;
      let accepted = true;
      const value: { version: number; events: unknown[]; readOnly: boolean } = { version: 1, events: [], readOnly: true };

      beforeEach(() => {
        annexClient.stopClient();
        targetPeer = {
          fingerprint: FP, publicKey: 'target', alias: 'Target', icon: 'computer', color: 'indigo',
          pairedAt: '', lastSeen: '', role: 'member', kind: 'desktop',
          tlsCertificateFingerprint: 'target-pin', tlsCertificatePem: 'target-cert',
        };
        accepted = true;
        vi.mocked(annexPeers.getPeer).mockImplementation((fp) => fp.toLowerCase() === FP ? targetPeer : undefined);
        vi.mocked(annexPeers.listPeers).mockImplementation(() => targetPeer ? [targetPeer] : []);
        vi.spyOn(annexControl, 'getLinkReadiness').mockImplementation((fp) => ({
          acceptedHere: fp === FP && accepted, openedHere: false,
        }));
        vi.spyOn(annexControl, 'request').mockResolvedValue({
          status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)),
        });
        annexClient.startClient();
      });

      afterEach(() => {
        annexClient.stopClient();
        vi.mocked(annexControl.getLinkReadiness).mockRestore();
        vi.mocked(annexControl.request).mockRestore();
      });

      it('routes Actions management through the owned reverse lease without a return dial or mutation replay', async () => {
        const receipt = { operation: 'fixture', state: 'completed', runId: 'mock-run' };
        vi.mocked(annexControl.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(receipt)) });
        const intent = { operation: 'fixture', admission: 'inert-host-admission', change: { type: 'run' as const, id: 'host-action', expected: 'a'.repeat(64) } };
        expect(await annexClient.submitActionsIntent(FP, intent)).toEqual(receipt);
        expect(annexControl.request).toHaveBeenCalledWith(FP, expect.objectContaining({ method: 'POST', path: '/api/v1/actions/operations', body: JSON.stringify(intent) }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(https.request).not.toHaveBeenCalled();
        vi.mocked(annexControl.request).mockRejectedValueOnce(new annexControl.ControlRequestError('transport_unavailable', true, 'lost-operation'));
        await expect(annexClient.submitActionsIntent(FP, { ...intent, operation: 'separate-fixture' })).rejects.toThrow();
        expect(annexControl.request).toHaveBeenCalledTimes(2); expect(https.request).not.toHaveBeenCalled();
      });

      it('routes helper settings through the owned reverse stream without a return dial', async () => {
        const intent = { operation: 'fixture', admission: 'inert', change: { key: 'globalHelperCap' as const, expected: 6, value: 7 } };
        vi.mocked(annexControl.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ operation: 'fixture', state: 'completed' })) });
        expect(await annexClient.submitHelperSettingsIntent(FP, intent)).toEqual({ operation: 'fixture', state: 'completed' });
        expect(annexControl.request).toHaveBeenCalledWith(FP, expect.objectContaining({ method: 'POST', path: '/api/v1/helper-settings/operations', body: JSON.stringify(intent) }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(https.request).not.toHaveBeenCalled();
      });

      it('routes remote image refs and raw upload bytes through the existing reverse lease and bulk request', async () => {
        const ref = `${'a'.repeat(64)}.png`;
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const caps = { richContent: { version: 1, enabled: true, maximumBytes: 8388608 }, attachments: { version: 1, imageTypes: ['image/png'], maxImageBytes: 3932160, maxCount: 10 } };
        vi.mocked(annexControl.request).mockImplementation(async (_fp, input) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(input.path.endsWith('capabilities') ? caps : input.method === 'POST' ? { version: 1, attachmentId: 'id', mimeType: 'image/png', bytes: png.length } : { kind: 'image', name: ref, mimeType: 'image/png', base64: png.toString('base64') })) }));
        await expect(annexClient.requestChatMedia(FP, 'agent', ref)).resolves.toEqual({ mimeType: 'image/png', data: new Uint8Array(png) });
        await expect(annexClient.requestChatImageUpload(FP, 'agent', png)).resolves.toMatchObject({ attachmentId: 'id' });
        expect(annexControl.request).toHaveBeenCalledWith(FP, expect.objectContaining({ method: 'POST', path: '/api/v1/mobile/agents/agent/attachments', body: png }), expect.objectContaining({ maxResponseBytes: 65536, signal: expect.any(AbortSignal) }));
        const notes = Buffer.from('# notes\n');
        vi.mocked(annexControl.request).mockResolvedValueOnce({
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ version: 1, attachmentId: 'file-id', kind: 'file', name: 'notes.md', mimeType: 'text/plain', bytes: notes.length })),
        });
        await expect(annexClient.requestChatFileUpload(FP, 'agent', notes, 'notes.md')).resolves.toEqual({
          attachmentId: 'file-id', kind: 'file', name: 'notes.md', mimeType: 'text/plain', bytes: notes.length,
        });
        expect(annexControl.request).toHaveBeenLastCalledWith(
          FP,
          expect.objectContaining({
            method: 'POST',
            path: '/api/v1/mobile/agents/agent/file-attachments',
            headers: { 'content-type': 'application/octet-stream', 'x-clubhouse-attachment-name': 'notes.md' },
            body: notes,
          }),
          expect.objectContaining({ maxResponseBytes: 65536, signal: expect.any(AbortSignal) }),
        );
        expect(https.request).not.toHaveBeenCalled();
      });
      it('withholds reverse image content if the original trust changes during the read', async () => {
        const ref = `${'a'.repeat(64)}.png`;
        let finish: ((value: annexControl.ControlResult) => void) | undefined;
        vi.mocked(annexControl.request).mockImplementation((_fp, input) => input.path.endsWith('capabilities')
          ? Promise.resolve({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ richContent: { version: 1, enabled: true, maximumBytes: 8388608 } })) })
          : new Promise((resolve) => { finish = resolve; }));
        const pending = annexClient.requestChatMedia(FP, 'agent', ref);
        const rejected = expect(pending).rejects.toThrow(/revoked|aborted/);
        await vi.waitFor(() => expect(finish).toBeDefined());
        targetPeer!.tlsCertificateFingerprint = 'new-pin';
        finish!({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ kind: 'image', name: ref, mimeType: 'image/png', base64: 'iVBORw0KGgo=' })) });
        await rejected;
        expect(https.request).not.toHaveBeenCalled();
      });

      it('preserves read revision across one actual notification burst without revising unrelated presence', async () => {
        vi.useFakeTimers();
        annexClient.stopClient();
        resetDeviceSignalForTests();
        annexClient.startClient();
        const before = annexClient.getControllerReadObservation(FP);
        let finish!: (result: annexControl.ControlResult) => void;
        let signal: AbortSignal | undefined;
        vi.mocked(annexControl.request).mockImplementation((_fp, _input, options) => new Promise((resolve) => {
          finish = resolve; signal = options?.signal;
        }));
        const pending = annexClient.requestControllerChatPage(FP);
        const observed: annexClient.ControllerReadObservation[] = [];
        const stop = onDevicesChanged(() => { observed.push(annexClient.getControllerReadObservation(FP)); });
        try {
          accepted = false; devicesChanged();
          expect(signal?.aborted).toBe(true);
          accepted = true; devicesChanged();
          await vi.advanceTimersByTimeAsync(50);
          expect(observed).toHaveLength(1);
          expect(observed[0].ready).toBe(true);
          expect(observed[0].revision).toBeGreaterThan(before.revision);
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'offline' });
          vi.mocked(annexControl.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'ok', value });
          const stable = annexClient.getControllerReadObservation(FP).revision;
          targetPeer!.alias = 'Renamed';
          devicesChanged('last-seen');
          devicesChanged();
          await vi.advanceTimersByTimeAsync(50);
          expect(annexClient.getControllerReadObservation(FP).revision).toBe(stable);
          expect(annexControl.request).toHaveBeenCalledTimes(2);
        } finally { stop(); vi.useRealTimers(); }
      });

      it('retires only the old accepted-link epoch while a newly-owned read remains valid', async () => {
        const epoch = vi.spyOn(annexControl, 'getAcceptedLinkEpoch').mockReturnValue(1);
        const held: Array<{ finish: (result: annexControl.ControlResult) => void; signal: AbortSignal | undefined }> = [];
        vi.mocked(annexControl.request).mockImplementation((_fp, _input, options) => new Promise((resolve) => {
          held.push({ finish: resolve, signal: options?.signal });
        }));
        const old = annexClient.requestControllerChatPage(FP);
        epoch.mockReturnValue(2);
        const fresh = annexClient.requestControllerChatSessions(FP);
        devicesChanged();
        expect(held[0].signal?.aborted).toBe(true);
        expect(held[1].signal?.aborted).toBe(false);
        for (const pending of held) pending.finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
        expect(await old).toEqual({ status: 'offline' });
        expect(await fresh).toEqual({ status: 'ok', value });
      });

      describe('actual SAVE_SETTINGS controller lease lifecycle', () => {
        let save: (event: unknown, settings: AnnexSettings) => unknown;
        let finish: (result: annexControl.ControlResult) => void;
        let signal: AbortSignal | undefined;
        let pending: ReturnType<typeof annexClient.requestControllerChatPage>;
        let enabled: AnnexSettings;

        beforeEach(async () => {
          const { BrowserWindow } = await import('electron');
          const { installTestHostEntryUrl, wrapTestHostHandler } = await import('../ipc/__test-utils__/mock-host-event');
          installTestHostEntryUrl();
          vi.spyOn(BrowserWindow, 'fromWebContents').mockReturnValue({ isDestroyed: () => false } as never);
          const handlers = new Map<string, (...args: unknown[]) => unknown>();
          vi.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => { handlers.set(channel, wrapTestHostHandler(handler)); });
          const { registerAnnexHandlers } = await import('../ipc/annex-handlers');
          registerAnnexHandlers();
          save = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
          enabled = { ...annexSettings.getSettings(), networkEnabled: true };
          vi.mocked(annexSettings.getSettings).mockReturnValue(enabled);
          vi.mocked(annexSettings.saveSettings).mockImplementation(async (settings) => {
            vi.mocked(annexSettings.getSettings).mockReturnValue(settings);
          });
          vi.mocked(annexControl.request).mockImplementation((_fp, _input, options) => new Promise((resolve) => {
            finish = resolve; signal = options?.signal;
          }));
          pending = annexClient.requestControllerChatPage(FP);
          expect(annexControl.request).toHaveBeenCalledTimes(1);
        });

        afterEach(() => {
          vi.mocked(ipcMain.handle).mockRestore();
          resetDeviceSignalForTests();
        });

        it.each(['sequential', 'overlapping'] as const)('retires the old lease across %s network disable/re-enable without injecting a device event', async (order) => {
          const disabling = save({}, { ...enabled, networkEnabled: false });
          if (order === 'sequential') {
            await disabling;
            expect(signal?.aborted).toBe(true);
          }
          const enabling = save({}, enabled);
          await Promise.all([disabling, enabling]);
          expect(signal?.aborted).toBe(true);
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'offline' });
          vi.mocked(annexControl.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'ok', value });
          expect(annexControl.request).toHaveBeenCalledTimes(2);
        });

        it.each(['failed', 'no-op'] as const)('keeps the current lease through a %s settings save', async (kind) => {
          if (kind === 'failed') {
            vi.mocked(annexSettings.saveSettings).mockRejectedValue(new Error('save failed'));
            await expect(save({}, { ...enabled, networkEnabled: false })).rejects.toThrow('save failed');
          } else await save({}, enabled);
          expect(signal?.aborted).toBe(false);
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'ok', value });
          expect(annexControl.request).toHaveBeenCalledTimes(1);
        });

        it('retires a committed disable after an overlapping optimistic disable failed', async () => {
          let rejectFirst!: () => void;
          let writes = 0;
          vi.mocked(annexSettings.saveSettings).mockImplementation((settings) => {
            const previous = annexSettings.getSettings();
            vi.mocked(annexSettings.getSettings).mockReturnValue(settings);
            if (writes++ > 0) return Promise.resolve();
            return new Promise((_resolve, reject) => {
              rejectFirst = () => {
                if (annexSettings.getSettings() === settings) vi.mocked(annexSettings.getSettings).mockReturnValue(previous);
                reject(new Error('first save failed'));
              };
            });
          });
          const first = save({}, { ...enabled, networkEnabled: false });
          const failed = expect(first).rejects.toThrow('first save failed');
          const second = save({}, { ...enabled, networkEnabled: false });
          await Promise.resolve();
          rejectFirst();
          await failed;
          await second;
          expect(signal?.aborted).toBe(true);
          await save({}, enabled);
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'offline' });
          vi.mocked(annexControl.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'ok', value });
        });

        it('keeps the successful disable when a queued optimistic re-enable fails, then accepts a fresh successful retry', async () => {
          let writes = 0;
          vi.mocked(annexSettings.saveSettings).mockImplementation(async (settings) => {
            const previous = annexSettings.getSettings();
            vi.mocked(annexSettings.getSettings).mockReturnValue(settings);
            if (++writes === 2) {
              vi.mocked(annexSettings.getSettings).mockReturnValue(previous);
              throw new Error('second save failed');
            }
          });
          const first = save({}, { ...enabled, networkEnabled: false });
          const second = expect(save({}, enabled)).rejects.toThrow('second save failed');
          await first;
          await second;
          expect(annexSettings.getSettings().networkEnabled).toBe(false);
          expect(signal?.aborted).toBe(true);
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'offline' });
          await save({}, enabled);
          vi.mocked(annexControl.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'ok', value });
        });

        it('does not revise already-disabled reads for repeated or unrelated settings saves', async () => {
          const disabled = { ...enabled, networkEnabled: false };
          await save({}, disabled);
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'offline' });
          const revision = annexClient.getControllerReadObservation(FP).revision;
          await save({}, disabled);
          await save({}, { ...disabled, alias: 'Renamed' });
          expect(annexClient.getControllerReadObservation(FP).revision).toBe(revision);
          expect(annexControl.request).toHaveBeenCalledTimes(1);
        });

        it('does not reset a main socket or cancel an already-sent direct controller request while retiring reverse leases', async () => {
          let finishDirect!: () => void;
          annexClient._addConnectedSatelliteForTesting(FP);
          answers.push({ status: 200, body: value, hold: (resolve) => { finishDirect = resolve; } });
          const direct = annexClient.requestControllerChatPage(FP);
          expect(requests).toHaveLength(1);
          await save({}, { ...enabled, networkEnabled: false });
          expect(signal?.aborted).toBe(true);
          expect(annexClient.getSatellite(FP)?.state).toBe('connected');
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'offline' });
          finishDirect();
          expect(await direct).toEqual({ status: 'ok', value });
          expect(annexControl.request).toHaveBeenCalledTimes(1);
        });

        it('retires leases on actual client-off and does not clear a manual pause on network re-enable', async () => {
          await save({}, { ...enabled, enableClient: false });
          expect(signal?.aborted).toBe(true);
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'offline' });
          await save({}, enabled);
          annexClient.disconnect(FP);
          await save({}, { ...enabled, networkEnabled: false });
          await save({}, enabled);
          expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'offline' });
          expect(annexControl.request).toHaveBeenCalledTimes(1);
        });
      });

      it('keeps bounded controller reads separate from common requests on an authorized reverse route without a main address', async () => {
        expect(await annexClient.requestControllerChatPage(FP, { sessionId: 'a?/#', beforeSeq: 3 })).toEqual({ status: 'ok', value });
        expect(await annexClient.requestControllerChatSessions(FP)).toEqual({ status: 'ok', value });
        expect(annexControl.request).toHaveBeenNthCalledWith(1, FP,
          { method: 'GET', path: '/api/v1/network/dispatcher/controller/chat?sessionId=a%3F%2F%23&beforeSeq=3' },
          expect.objectContaining({ maxResponseBytes: CONTROLLER_CHAT_MAX_BYTES, timeoutMs: 30_000 }));
        expect(annexControl.request).toHaveBeenNthCalledWith(2, FP,
          { method: 'GET', path: '/api/v1/network/dispatcher/controller/chat/sessions' },
          expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(requests).toHaveLength(0);
        expect(annexClient.isMachineConnected(FP)).toBe(false);
        vi.mocked(annexControl.request).mockResolvedValueOnce({ status: 404, headers: {}, body: Buffer.from('{}') });
        expect(await annexClient.requestAgentSettings(FP, 'a')).toEqual({ status: 'unavailable' });
        expect(annexControl.request).toHaveBeenCalledTimes(3);
        await expect(annexClient.postToMachine(FP, '/api/v1/anything', {})).resolves.toEqual({ status: 200, body: value });
        expect(annexControl.request).toHaveBeenCalledTimes(4);
        expect(requests).toHaveLength(0);
      });

      it('keeps direct requests preferred and never retries a failed direct request on control', async () => {
        annexClient._addConnectedSatelliteForTesting(FP);
        answers.push({ status: 200, body: value });
        expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'ok', value });
        vi.mocked(https.request).mockImplementationOnce(() => { throw new Error('reset'); });
        expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'error' });
        expect(annexControl.request).not.toHaveBeenCalled();
        expect(requests).toHaveLength(1);
      });

      it.each([404, 405, 401, 403, 429, 500])('preserves reverse controller status %s without route retries', async (status) => {
        vi.mocked(annexControl.request).mockResolvedValue({
          status, headers: { 'retry-after': '3' }, body: Buffer.from('{}'),
        });
        const expected = status === 404 || status === 405 ? { status: 'unavailable' }
          : status === 401 || status === 403 ? { status: 'forbidden' }
          : status === 429 ? { status: 'rate_limited', retryAfterMs: 3000 } : { status: 'error' };
        expect(await annexClient.requestControllerChatPage(FP)).toEqual(expected);
        expect(annexControl.request).toHaveBeenCalledTimes(1);
        expect(requests).toHaveLength(0);
      });

      it.each(['phone', 'pending', 'unpaired', 'one-way', 'opposite'] as const)('never treats %s as reverse read authority', async (kind) => {
        if (kind === 'phone') targetPeer!.kind = 'phone';
        if (kind === 'pending') targetPeer!.networkPending = true;
        if (kind === 'unpaired') vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(true);
        if (kind === 'one-way') targetPeer!.role = 'satellite';
        if (kind === 'opposite') vi.mocked(annexControl.getLinkReadiness).mockReturnValue({ acceptedHere: false, openedHere: true });
        expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'offline' });
        expect(annexControl.request).not.toHaveBeenCalled();
        expect(requests).toHaveLength(0);
      });

      it('retains old-peer direct reads and does not retry a failed reverse request', async () => {
        accepted = false;
        expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'offline' });
        annexClient._addConnectedSatelliteForTesting(FP);
        answers.push({ status: 200, body: value });
        expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'ok', value });
        annexClient._receiveSatelliteDisconnectForTesting(FP);
        accepted = true;
        vi.mocked(annexControl.request).mockRejectedValue(new annexControl.ControlRequestError('transport_unavailable', false, 'once'));
        expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'error' });
        expect(annexControl.request).toHaveBeenCalledTimes(1);
        expect(requests).toHaveLength(1);
      });

      it.each(['disconnect', 'stop', 'off', 'forget', 'pin', 'pairing', 'revocation', 'host'] as const)(
        'cancels a reverse controller lease on %s without accepting its late response', async (kind) => {
          let finish!: (result: annexControl.ControlResult) => void;
          let signal: AbortSignal | undefined;
          vi.mocked(annexControl.request).mockImplementation((_fp, _input, options) => new Promise((resolve, reject) => {
            finish = resolve;
            signal = options?.signal;
            signal?.addEventListener('abort', () => reject(new annexControl.ControlRequestError('cancelled', false, 'held')), { once: true });
          }));
          const pending = annexClient.requestControllerChatPage(FP);
          expect(annexControl.request).toHaveBeenCalledTimes(1);
          if (kind === 'disconnect') annexClient.disconnect(FP);
          if (kind === 'stop') annexClient.stopClient();
          if (kind === 'off') vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), enableClient: false });
          if (kind === 'forget') { annexClient.forgetSatellite(FP); targetPeer = undefined; }
          if (kind === 'pin') targetPeer!.tlsCertificateFingerprint = 'replacement-pin';
          if (kind === 'pairing') vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(true);
          if (kind === 'revocation') targetPeer = undefined;
          if (kind === 'host') expect(await annexClient.setSatelliteHost(FP, 'replacement.local:9443')).toEqual({ ok: true });
          devicesChanged();
          expect(signal?.aborted).toBe(true);
          finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
          expect(await pending).toEqual({ status: 'offline' });
          expect(annexControl.request).toHaveBeenCalledTimes(1);
        },
      );

      it('keeps a reverse lease across an ordinary main connection epoch withdrawal', async () => {
        let finish!: (result: annexControl.ControlResult) => void;
        let signal: AbortSignal | undefined;
        vi.mocked(annexControl.request).mockImplementation((_fp, _input, options) => new Promise((resolve) => {
          finish = resolve; signal = options?.signal;
        }));
        const pending = annexClient.requestControllerChatPage(FP);
        expect(annexControl.request).toHaveBeenCalledTimes(1);
        annexClient._addConnectedSatelliteForTesting(FP);
        annexClient._receiveSatelliteDisconnectForTesting(FP);
        devicesChanged();
        expect(signal?.aborted).toBe(false);
        finish({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
        expect(await pending).toEqual({ status: 'ok', value });
      });

      it('requires an explicit connect after a manual pause, without redefining main connectivity', async () => {
        annexClient.disconnect(FP);
        expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'offline' });
        annexClient.connect(FP);
        expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'ok', value });
        expect(annexClient.isMachineConnected(FP)).toBe(false);
      });
    });

    it.each(['requestAgentSettings', 'requestAgentDetails', 'requestAgentChanges'] as const)('discards %s responses across an in-place disconnect/reconnect epoch', async (method) => {
      let finish!: () => void;
      vi.mocked(https.request).mockImplementationOnce(((_url: string, _opts: unknown, callback: (response: unknown) => void) => {
        const req = Object.assign(new EventEmitter(), { end: () => {
          finish = () => {
            const res = Object.assign(new EventEmitter(), { statusCode: 200 });
            callback(res); res.emit('data', Buffer.from('{}')); res.emit('end');
          };
        }, destroy: vi.fn() });
        return req;
      }) as any);
      const pending = method === 'requestAgentChanges' ? annexClient.requestAgentChanges(FP, 'a1', { scope: 'branch' })
        : annexClient[method](FP, 'a1');
      annexClient._receiveSatelliteDisconnectForTesting(FP);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as any);
      annexClient.connect(FP);
      await vi.waitFor(() => expect(annexClient.getSatellite(FP)?.state).toBe('connected'));
      finish();
      expect(await pending).toEqual({ status: 'offline' });
    });

    it('binds bounded selected-source Details pages and refuses malformed/old-host page responses', async () => {
      const { REMOTE_DETAILS_CARD_IDS, isRemoteAgentDetails } = await import('../../shared/remote-agent-details');
      const query = { card: 'connections' as const, source: 'helpers' as const, offset: 8, projectOffset: 16 };
      const value: RemoteAgentDetails = { version: 1, connectionPages: 1, agentId: 'a1', readOnly: true, readAt: 1, providerId: 'codex', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1, ...(id === 'connections' && { connectionPage: { source: 'helpers', offset: 8, projectOffset: 16, known: 9, complete: true, next: null } } satisfies Pick<RemoteDetailsCard, 'connectionPage'>) })) };
      answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'ok', value });
      expect(requests[0]).toMatchObject({ method: 'GET' }); expect(requests[0].url).toContain('/agents/a1/details?card=connections&source=helpers&offset=8&projectOffset=16');
      const { selectedConnectionPageEnvelope } = await import('./remote-details-presentation');
      const independent = structuredClone(value); selectedConnectionPageEnvelope(independent);
      expect(isRemoteAgentDetails(independent, 'a1')).toBe(true); answers.push({ status: 200, body: independent }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'ok', value: independent });
      answers.push({ status: 200, body: independent }); expect(await annexClient.requestAgentDetails(FP, 'a1')).toEqual({ status: 'error' });
      const ignored = { ...value, connectionPageEnvelope: 1 }; expect(isRemoteAgentDetails(ignored, 'a1')).toBe(true); answers.push({ status: 200, body: ignored }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      const before = requests.length;
      expect(await annexClient.requestAgentDetails(FP, 'a1', { ...query, offset: 4097 })).toEqual({ status: 'error' }); expect(requests).toHaveLength(before);
      answers.push({ status: 200, body: { ...value, cards: value.cards.map((c) => c.id === 'connections' ? { ...c, connectionPage: { ...c.connectionPage, offset: 0 } } : c) } });
      expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      answers.push({ status: 400, body: { error: 'invalid_details_query' } });
      expect(await annexClient.requestAgentDetails(FP, 'a1', { ...query, source: 'tool-records' })).toEqual({ status: 'unavailable' });
      answers.push({ status: 200, body: { ...value, connectionPages: undefined, cards: value.cards.map<RemoteDetailsCard>((c) => ({ ...c, connectionPage: undefined })) } });
      expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'unavailable' });
    });

    it('binds managed inventory pages to exact source, ordered selection, offset and page-only envelope', async () => {
      const { REMOTE_DETAILS_CARD_IDS, isRemoteAgentDetails } = await import('../../shared/remote-agent-details');
      const selection = 'a'.repeat(64), query = { card: 'skills-mcp' as const, source: 'selected-managed-skills' as const, offset: 100, selection };
      const value: RemoteAgentDetails = { version: 1, inventoryPages: 1, inventorySources: ['selected-managed-skills'], inventoryPageOnly: true, agentId: 'a1', readOnly: true, readAt: 1, providerId: 'unknown', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        inventoryPage: { version: 1, source: query.source, offset: 100, observedAt: 1, notes: [], state: 'recorded', selection, total: 101, next: null, rows: [{ key: 'b'.repeat(64), kind: 'skill', state: 'recorded', name: 'Last selected skill', revision: 1, builtin: false }] },
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1, ...(id !== 'skills-mcp' && { requested: false }) })) };
      expect(isRemoteAgentDetails(value, 'a1')).toBe(true); answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'ok', value });
      expect(requests[0].url).toContain(`card=skills-mcp&source=selected-managed-skills&offset=100&selection=${selection}`); expect(requests[0].url).not.toContain('projectOffset');
      for (const patch of [{ selection: 'c'.repeat(64) }, { offset: 0 }]) {
        answers.push({ status: 200, body: { ...value, inventoryPage: { ...value.inventoryPage, ...patch } } }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      }
      answers.push({ status: 200, body: value }); expect(await annexClient.requestAgentDetails(FP, 'a1')).toEqual({ status: 'error' });
      answers.push({ status: 200, body: { ...value, PRIVATE_UNRELATED: 'PRIVATE' } }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      answers.push({ status: 403, body: {} }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'forbidden' });
      const before = requests.length; expect(await annexClient.requestAgentDetails(FP, 'a1', { ...query, selection: undefined })).toEqual({ status: 'error' }); expect(requests).toHaveLength(before);
    });

    it('sends the selected board query exactly and binds the page to the requested agent, member and selection (#13 preview)', async () => {
      const { REMOTE_DETAILS_CARD_IDS, isRemoteAgentDetails } = await import('../../shared/remote-agent-details');
      const member = 'a'.repeat(64), selection = 'b'.repeat(64), query = { card: 'canvases' as const, source: 'selected-canvas-board' as const, member, selection };
      const boardPage = { version: 1, source: 'selected-canvas-board', agentId: 'a1', projectId: 'p1', member, selection, observedAt: 1, notes: [], state: 'recorded', scope: 'project', canvasId: 'board-1', viewId: 'view-1', name: 'Board',
        views: [{ key: member, type: 'agent', label: 'Selected', member: true, x: 0, y: 0, w: 10, h: 10, z: 0 }], total: 1 };
      const value = { version: 1, inventoryPages: 1, inventorySources: ['selected-action-relationships', 'selected-canvas-memberships'], inventoryPageOnly: true, agentId: 'a1', readOnly: true, readAt: 1, providerId: 'unknown', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        inventoryPage: boardPage, cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1, ...(id !== 'canvases' && { requested: false }) })) } as unknown as RemoteAgentDetails;
      expect(isRemoteAgentDetails(value, 'a1')).toBe(true); answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'ok', value });
      expect(requests[0].url).toContain(`/agents/a1/details?card=canvases&source=selected-canvas-board&member=${member}&selection=${selection}`);
      expect(requests[0].url).not.toMatch(/offset|projectOffset/);
      // Main binds what it asked for; a structurally valid page for another row or selection is an error.
      for (const patch of [{ member: 'c'.repeat(64), views: [{ ...boardPage.views[0], key: 'c'.repeat(64) }] }, { selection: 'c'.repeat(64) }]) {
        answers.push({ status: 200, body: { ...value, inventoryPage: { ...boardPage, ...patch } } }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      }
      answers.push({ status: 200, body: { ...value, inventoryPage: { ...boardPage, views: [{ ...boardPage.views[0], member: false }] } } }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      answers.push({ status: 200, body: { ...value, inventorySources: ['selected-action-relationships'] } }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      answers.push({ status: 200, body: value }); expect(await annexClient.requestAgentDetails(FP, 'a1')).toEqual({ status: 'error' });
      // A membership request never accepts a board page.
      answers.push({ status: 200, body: value }); expect(await annexClient.requestAgentDetails(FP, 'a1', { card: 'canvases', source: 'selected-canvas-memberships' })).toEqual({ status: 'error' });
      answers.push({ status: 400, body: { error: 'unsupported_inventory_page' } }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'unavailable' });
      // An older host's route refuses the unknown member key as invalid_details_query: also unavailable, never an error.
      answers.push({ status: 400, body: { error: 'invalid_details_query' } }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'unavailable' });
      answers.push({ status: 403, body: {} }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'forbidden' });
      const before = requests.length;
      for (const bad of [{ ...query, offset: 0 }, { ...query, member: 'x' }, { ...query, canvasId: 'board-1' }]) expect(await annexClient.requestAgentDetails(FP, 'a1', bad as never)).toEqual({ status: 'error' });
      expect(requests).toHaveLength(before);
    });

    it('captures the board query once before any await: later mutation and getter re-reads change neither URL nor binding', async () => {
      const { REMOTE_DETAILS_CARD_IDS } = await import('../../shared/remote-agent-details');
      const member = 'a'.repeat(64), selection = 'b'.repeat(64);
      const boardPage = { version: 1, source: 'selected-canvas-board', agentId: 'a1', projectId: 'p1', member, selection, observedAt: 1, notes: [], state: 'unavailable', reason: 'limit' };
      const value = { version: 1, inventoryPages: 1, inventorySources: ['selected-canvas-memberships'], inventoryPageOnly: true, agentId: 'a1', readOnly: true, readAt: 1, providerId: 'unknown', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        inventoryPage: boardPage, cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1, ...(id !== 'canvases' && { requested: false }) })) } as unknown as RemoteAgentDetails;
      const query: Record<string, unknown> = { card: 'canvases', source: 'selected-canvas-board', member, selection };
      answers.push({ status: 200, body: value });
      const pending = annexClient.requestAgentDetails(FP, 'a1', query as never);
      Object.assign(query, { member: 'c'.repeat(64), selection: 'd'.repeat(64) });
      expect(await pending).toEqual({ status: 'ok', value }); expect(requests.at(-1)!.url).toContain(`member=${member}&selection=${selection}`);
      let reads = 0; const getter = { card: 'canvases', source: 'selected-canvas-board', selection, get member() { reads += 1; return reads === 1 ? member : 'c'.repeat(64); } };
      answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentDetails(FP, 'a1', getter as never)).toEqual({ status: 'ok', value });
      expect(reads).toBe(1); expect(requests.at(-1)!.url).toContain(`member=${member}`);
    });

    it('binds helper-only Details pages to exact selected offsets and rejects mixed/default envelopes', async () => {
      const { REMOTE_DETAILS_CARD_IDS, isRemoteAgentDetails } = await import('../../shared/remote-agent-details');
      const query = { card: 'orchestrate' as const, source: 'helpers' as const, offset: 8 };
      const value: RemoteAgentDetails = { version: 1, helperPages: 1, helperPageOnly: true, agentId: 'a1', readOnly: true, readAt: 1, providerId: 'codex', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        helperPage: { version: 1, source: 'selected-direct-helpers', state: 'ok', offset: 8, next: null, total: 9, liveCount: 9, disposedCount: 0, pendingCount: 0, rows: [{ key: 'last', name: 'Last helper', projectName: null, status: 'unknown', statusSource: 'unknown', branch: null, failure: 'unknown', disposedAt: null, work: { state: 'unavailable', reason: 'identity' } }], pending: [], notes: [] },
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1, ...(id !== 'orchestrate' && { requested: false }) })) };
      expect(isRemoteAgentDetails(value, 'a1')).toBe(true); answers.push({ status: 200, body: value }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'ok', value });
      expect(requests[0].url).toContain('card=orchestrate&source=helpers&offset=8&projectOffset=0');
      answers.push({ status: 200, body: value }); expect(await annexClient.requestAgentDetails(FP, 'a1')).toEqual({ status: 'error' });
      answers.push({ status: 200, body: { ...value, helperPage: { ...value.helperPage, state: 'unavailable', offset: 0, total: null, liveCount: null, disposedCount: null, next: null, rows: [] } } }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      answers.push({ status: 400, body: {} }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'unavailable' });
      answers.push({ status: 403, body: {} }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'forbidden' });
      const before = requests.length; expect(await annexClient.requestAgentDetails(FP, 'a1', { ...query, projectOffset: 1 })).toEqual({ status: 'error' }); expect(requests).toHaveLength(before);
    });

    it('binds Actions inventory GETs to selected source/offset/order and connection epochs without default-body reuse', async () => {
      const { REMOTE_DETAILS_CARD_IDS, isRemoteAgentDetails } = await import('../../shared/remote-agent-details');
      const selection = 'a'.repeat(64), query = { card: 'actions' as const, source: 'selected-action-relationships' as const, offset: 25, selection };
      const value: RemoteAgentDetails = { version: 1, inventoryPages: 1, inventorySources: [query.source], inventoryPageOnly: true, agentId: 'a1', readOnly: true, readAt: 1, providerId: 'unknown', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        inventoryPage: { version: 1, source: query.source, offset: 25, observedAt: 1, notes: [], state: 'recorded', selection, totalRelationships: 26, uniqueActions: 13, next: null, rows: [{ key: 'b'.repeat(64), group: 'triggered-by', enabled: false, description: 'Message Selected', name: 'Last relationship' }] },
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1, ...(id !== 'actions' && { requested: false }) })) };
      expect(isRemoteAgentDetails(value, 'a1')).toBe(true); answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'ok', value });
      expect(requests[0].url).toContain(`card=actions&source=selected-action-relationships&offset=25&selection=${selection}`);
      const invalid: Array<{ selection?: string; inventoryPageOnly?: true; settings?: Record<string, boolean> }> = [{ selection: 'c'.repeat(64) }, { inventoryPageOnly: undefined }, { settings: { PRIVATE: true } }];
      for (const patch of invalid) {
        const body = 'selection' in patch ? { ...value, inventoryPage: { ...value.inventoryPage, selection: patch.selection } } : { ...value, ...patch };
        answers.push({ status: 200, body }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      }
      answers.push({ status: 200, body: value }); expect(await annexClient.requestAgentDetails(FP, 'a1')).toEqual({ status: 'error' });
      answers.push({ status: 403, body: {} }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'forbidden' });
      let finish!: () => void;
      vi.mocked(https.request).mockImplementationOnce(((_url: string, _opts: unknown, callback: (response: unknown) => void) => Object.assign(new EventEmitter(), { end: () => { finish = () => { const res = Object.assign(new EventEmitter(), { statusCode: 200 }); callback(res); res.emit('data', Buffer.from(JSON.stringify(value))); res.emit('end'); }; }, destroy: vi.fn() })) as any);
      const pending = annexClient.requestAgentDetails(FP, 'a1', query); await vi.waitFor(() => expect(finish).toBeTypeOf('function')); annexClient._receiveSatelliteDisconnectForTesting(FP); finish();
      expect(await pending).toEqual({ status: 'offline' });
    });

    it('binds Canvas inventory GETs to selected source/offset/order and connection epochs without default-body reuse', async () => {
      const { REMOTE_DETAILS_CARD_IDS, isRemoteAgentDetails } = await import('../../shared/remote-agent-details');
      const selection = 'a'.repeat(64), query = { card: 'canvases' as const, source: 'selected-canvas-memberships' as const, offset: 25, selection };
      const value: RemoteAgentDetails = { version: 1, inventoryPages: 1, inventorySources: [query.source], inventoryPageOnly: true, agentId: 'a1', readOnly: true, readAt: 1, providerId: 'unknown', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        inventoryPage: { version: 1, source: query.source, offset: 25, observedAt: 1, notes: [], agentId: 'a1', projectId: 'p1', state: 'recorded', selection, total: 26, next: null, rows: [{ key: 'b'.repeat(64), scope: 'project', canvasId: 'board', viewId: 'view', name: 'Last membership' }] },
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1, ...(id !== 'canvases' && { requested: false }) })) };
      expect(isRemoteAgentDetails(value, 'a1')).toBe(true); answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'ok', value });
      expect(requests[0].url).toContain(`card=canvases&source=selected-canvas-memberships&offset=25&selection=${selection}`);
      const invalid: Array<{ selection?: string; inventoryPageOnly?: true; settings?: Record<string, boolean> }> = [{ selection: 'c'.repeat(64) }, { inventoryPageOnly: undefined }, { settings: { PRIVATE: true } }];
      for (const patch of invalid) {
        const body = 'selection' in patch ? { ...value, inventoryPage: { ...value.inventoryPage, selection: patch.selection } } : { ...value, ...patch };
        answers.push({ status: 200, body }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'error' });
      }
      answers.push({ status: 200, body: value }); expect(await annexClient.requestAgentDetails(FP, 'a1')).toEqual({ status: 'error' });
      answers.push({ status: 403, body: {} }); expect(await annexClient.requestAgentDetails(FP, 'a1', query)).toEqual({ status: 'forbidden' });
      let finish!: () => void;
      vi.mocked(https.request).mockImplementationOnce(((_url: string, _opts: unknown, callback: (response: unknown) => void) => Object.assign(new EventEmitter(), { end: () => { finish = () => { const res = Object.assign(new EventEmitter(), { statusCode: 200 }); callback(res); res.emit('data', Buffer.from(JSON.stringify(value))); res.emit('end'); }; }, destroy: vi.fn() })) as any);
      const pending = annexClient.requestAgentDetails(FP, 'a1', query); await vi.waitFor(() => expect(finish).toBeTypeOf('function')); annexClient._receiveSatelliteDisconnectForTesting(FP); finish();
      expect(await pending).toEqual({ status: 'offline' });
    });

    it('reads remote connection inventory and canvas navigation over Annex (#4664)', async () => {
      answers.push(
        { status: 200, body: { bindings: [{ agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'A2' }] } },
        { status: 200, body: { pairs: [{ agentId: 'a1', targetId: 'a2' }] } },
        { status: 200, body: { links: [{ agentId: 'a1', targetId: 'a2', agentName: 'A1', targetName: 'A2', status: 'active' }] } },
        { status: 200, body: { pairs: [], unreadable: [] } },
        { status: 200, body: { targets: [], machines: [] } },
        { status: 200, body: { stores: [], groupProjects: [] } },
        { status: 200, body: { canvases: [], wires: [], zoneWires: [] } },
        { status: 200, body: { canvases: [], wires: [], zoneWires: [] } },
        { status: 200, body: { project: { id: 'p1', name: 'Proj' }, config: { id: 'a1', name: 'A1', color: 'indigo' } } },
      );
      expect(await annexClient.remoteConnections.getBindings(FP)).toHaveLength(1);
      expect(await annexClient.remoteConnections.getToolConnections(FP)).toEqual([{ agentId: 'a1', targetId: 'a2' }]);
      expect(await annexClient.remoteConnections.getDispatcherLinks(FP)).toHaveLength(1);
      expect(await annexClient.remoteConnections.getConnectionSources(FP, 'a1')).toEqual({ pairs: [], unreadable: [] });
      expect(await annexClient.remoteConnections.listCardTargets(FP, 'a1')).toEqual({ targets: [], machines: [] });
      expect(await annexClient.remoteConnections.getTargetCanvases(FP, 'browser', 'v1')).toEqual({ stores: [], groupProjects: [] });
      expect(await annexClient.remoteConnections.readForNavigation(FP, 'browser', 'v1')).toEqual({ canvases: [], wires: [], zoneWires: [] });
      expect(await annexClient.remoteConnections.readForNavigation(FP, 'browser', 'v1', 'p1')).toEqual({ canvases: [], wires: [], zoneWires: [] });
      expect(await annexClient.remoteConnections.resolveAgentTarget(FP, 'a1')).toEqual({
        project: { id: 'p1', name: 'Proj' },
        config: { id: 'a1', name: 'A1', color: 'indigo' },
      });

      expect(requests.map((r) => new URL(r.url).pathname + new URL(r.url).search)).toEqual([
        '/api/v1/connections/bindings',
        '/api/v1/connections/tool-connections',
        '/api/v1/connections/dispatcher-links',
        '/api/v1/connections/sources?agentId=a1',
        '/api/v1/connections/card-targets?agentId=a1',
        '/api/v1/connections/canvas-targets?kind=browser&targetId=v1',
        '/api/v1/connections/canvas-navigation?kind=browser&targetId=v1',
        '/api/v1/connections/canvas-navigation?kind=browser&targetId=v1&projectId=p1',
        '/api/v1/connections/agent-target?agentId=a1',
      ]);

      await expect(annexClient.remoteConnections.readForNavigation(FP, 'browser', 'v1', '../bad')).rejects.toThrow('Invalid project id');
      answers.push({ status: 409, body: { error: 'canvas_navigation_unavailable', message: 'The saved Canvas is missing or unreadable.' } });
      await expect(annexClient.remoteConnections.readForNavigation(FP, 'browser', 'v1')).rejects.toThrow('The saved Canvas is missing or unreadable.');
      // Fix 9: 409 error messages containing the substring "JSON" must not be swallowed.
      answers.push({ status: 409, body: { error: 'canvas_navigation_unavailable', message: 'Saved JSON metadata is corrupt.' } });
      await expect(annexClient.remoteConnections.readForNavigation(FP, 'browser', 'v1')).rejects.toThrow('Saved JSON metadata is corrupt.');
    });

    it('reads, previews, saves connection guidance and restores wire instructions over Annex (#4664)', async () => {
      const snap = {
        agentId: 'a1', targetId: 'a2', instructions: { '*': 'Rule' }, hasOverride: true, sources: [], unreadable: [],
        conflictingSources: false, needsSourceConfirmation: false, readOnly: false, revision: 'rev-1',
      };
      answers.push(
        { status: 200, body: snap },
        { status: 200, body: { state: 'available', tools: [] } },
        { status: 200, body: { descriptions: { send_message: 'Desc' } } },
        { status: 200, body: { ...snap, revision: 'rev-2' } },
        { status: 200, body: { ok: true } },
      );
      expect(await annexClient.remoteConnections.getConnectionGuidance(FP, 'a1', 'a2')).toEqual(snap);
      expect(await annexClient.remoteConnections.getConnectionToolCatalog(FP, 'a1', 'a2')).toEqual({ state: 'available', tools: [] });
      expect(await annexClient.remoteConnections.previewConnectionGuidance(FP, 'a1', 'a2', { '*': 'Rule' })).toEqual({ send_message: 'Desc' });
      expect(await annexClient.remoteConnections.saveConnectionGuidance(FP, 'a1', 'a2', { instructions: { '*': 'Rule' }, revision: 'rev-1' })).toEqual({ ...snap, revision: 'rev-2' });
      await annexClient.remoteConnections.setInstructions(FP, 'a1', 'a2', { '*': 'Restored' });

      expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`)).toEqual([
        'GET /api/v1/connections/guidance?agentId=a1&targetId=a2',
        'GET /api/v1/connections/guidance/tool-catalog?agentId=a1&targetId=a2',
        'POST /api/v1/connections/guidance/preview',
        'POST /api/v1/connections/guidance',
        'POST /api/v1/connections/instructions',
      ]);

      answers.push({ status: 409, body: { error: 'connections_committed_connection_changed', committed: true } });
      await expect(annexClient.remoteConnections.saveConnectionGuidance(FP, 'a1', 'a2', { instructions: {}, revision: 'rev-1' }))
        .rejects.toThrow('connections_committed_connection_changed');
      // Fix 9: POST 409 error messages containing "JSON" must not be swallowed.
      answers.push({ status: 409, body: { error: 'connection_guidance_save_refused', message: 'Invalid JSON in guidance store.' } });
      await expect(annexClient.remoteConnections.saveConnectionGuidance(FP, 'a1', 'a2', { instructions: {}, revision: 'rev-1' }))
        .rejects.toThrow('Invalid JSON in guidance store.');
    });

    it('passes on a pending switch change as pending, and a refusal’s own words', async () => {
      const pending = { ok: true, disabledTools: ['post_bulletin'], waitingForHost: true };
      answers.push({ status: 200, body: pending });
      expect(await annexClient.remoteConnections.setDisabledTools(FP, 'a1', 'gp-1', [], { turnOn: ['post_bulletin'] })).toEqual(pending);
      answers.push({ status: 409, body: { error: 'set_disabled_tools_unconfirmed', message: 'The host may have applied this change.', disabledTools: ['post_bulletin'] } });
      await expect(annexClient.remoteConnections.setDisabledTools(FP, 'a1', 'gp-1', [])).rejects.toThrow('The host may have applied this change.');
    });

    it('doesn’t read a code it doesn’t know as a refusal, or pass on its words', async () => {
      answers.push({ status: 409, body: { error: 'something_newer', message: 'Refused by /Users/someone', operationId: 'op-2', disabledTools: ['clear_topic'], keptOff: [] } });
      await expect(annexClient.remoteConnections.setDisabledTools(FP, 'a1', 'gp-1', [])).rejects.toMatchObject({
        outcome: 'unknown', message: 'It isn’t known whether the switches changed. Check them on the other computer before making a new change.',
        details: { code: 'something_newer', operationId: 'op-2', disabledTools: ['clear_topic'], keptOff: [] },
      });
    });

    // The same 409 means three different things; a status alone says none of them.
    it.each([
      ['unknown', 409, { error: 'set_disabled_tools_unconfirmed', operationId: 'op-1' }, 'set_disabled_tools_unconfirmed'],
      ['refused', 409, { error: 'set_disabled_tools_refused', keptOff: ['clear_topic'] }, 'set_disabled_tools_refused'],
      ['unchanged', 409, { error: 'set_disabled_tools_enable_unavailable' }, 'set_disabled_tools_enable_unavailable'],
      ['unchanged', 403, { error: 'authorization_revoked' }, 'authorization_revoked'],
      ['unchanged', 401, { error: 'unauthorized' }, 'unauthorized'],
      ['unchanged', 403, {}, undefined],
      ['unknown', 409, { error: 'connections_committed_connection_changed', committed: true }, 'connections_committed_connection_changed'],
      ['unknown', 500, { error: 'internal' }, 'internal'],
      ['unknown', 409, {}, undefined],
      ['unknown', 200, { ok: false }, undefined],
      ['unknown', 200, { ok: true, disabledTools: 'all' }, undefined],
    ])('reads a switch change as %s from a %i answering %o', async (outcome, status, body, code) => {
      answers.push({ status, body });
      const sent = requests.length;
      await expect(annexClient.remoteConnections.setDisabledTools(FP, 'a1', 'gp-1', [])).rejects.toMatchObject({
        name: 'SetDisabledToolsError', outcome, details: code ? { code } : {},
      });
      // Never sent again.
      expect(requests.length).toBe(sent + 1);
    });

    it('adds card connections, makes two-way, sets disabled tools/wake and removes connection sources over Annex (#4664)', async () => {
      answers.push(
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true, remaining: [], stillConnected: false } },
      );
      await annexClient.remoteConnections.addCardConnection(FP, {
        agentId: 'a1', targetId: 'gp-1', targetKind: 'group-project', twoWay: false, allow: [], allowBack: [],
      });
      await annexClient.remoteConnections.makeTwoWay(FP, 'a1', 'a2');
      await annexClient.remoteConnections.setDisabledTools(FP, 'a1', 'a2', ['read_output'], { start: true });
      await annexClient.remoteConnections.setLocalWake(FP, 'a1', 'a2', true);
      expect(await annexClient.remoteConnections.removeConnectionSource(FP, 'a1', 'a2', 'dispatcher_link')).toEqual({
        ok: true, remaining: [], stillConnected: false,
      });

      expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        'POST /api/v1/connections/card',
        'POST /api/v1/connections/make-two-way',
        'POST /api/v1/connections/disabled-tools',
        'POST /api/v1/connections/local-wake',
        'POST /api/v1/connections/sources/remove',
      ]);
    });

    it('sets cross-machine tools, removes remote sources and binds/unbinds canvas wires over Annex (#4664)', async () => {
      const peerFp = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
      answers.push(
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true } },
        { status: 200, body: { result: null } },
        { status: 200, body: { result: { notMember: true, reason: 'out_of_scope' } } },
        { status: 200, body: { kept: false } },
        { status: 200, body: { kept: true } },
      );
      await annexClient.remoteConnections.setToolsAcrossMachines(FP, 'a1', `a2@${peerFp}`, true, ['read_output']);
      await annexClient.remoteConnections.removeRemoteSource(FP, 'a1', `a2@${peerFp}`, 'card_link');
      expect(await annexClient.remoteConnections.bind(FP, 'a1', { targetId: 'v1', targetKind: 'browser', label: 'Browser' })).toBeUndefined();
      expect(await annexClient.remoteConnections.bind(FP, 'a1', { targetId: 'gp-1', targetKind: 'group-project', label: 'Group' }, 'restore')).toEqual({
        notMember: true,
        reason: 'out_of_scope',
      });
      expect(await annexClient.remoteConnections.unbind(FP, 'a1', 'v1')).toEqual({ kept: false });
      expect(await annexClient.remoteConnections.unbind(FP, 'a1', 'a2', 'canvas-cleanup')).toEqual({ kept: true });

      expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        'POST /api/v1/connections/remote-tools',
        'POST /api/v1/connections/remote-sources/remove',
        'POST /api/v1/connections/bind',
        'POST /api/v1/connections/bind',
        'POST /api/v1/connections/unbind',
        'POST /api/v1/connections/unbind',
      ]);
    });

    it.each([404, 405])('keeps new-client/older-host selected reads unavailable (%s), with no projection fallback (#5527)', async status => {
      for (const [route, read] of [
        ['settings-details', () => annexClient.requestAgentSettings(FP, 'a1')],
        ['details', () => annexClient.requestAgentDetails(FP, 'a1')],
        ['changes?scope=branch', () => annexClient.requestAgentChanges(FP, 'a1', { scope: 'branch' })],
      ] as const) {
        const before = requests.length;
        answers.push({ status, body: { error: 'not_found' } });
        expect(await read()).toEqual({ status: 'unavailable' });
        expect(requests).toHaveLength(before + 1);
        expect(requests[before].method).toBe('GET');
        expect(requests[before].url.endsWith(`/agents/a1/${route}`)).toBe(true);
      }
    });

    it('reads bounded exact-agent Details and treats old/refused/malformed contracts explicitly', async () => {
      const { REMOTE_DETAILS_CARD_IDS } = await import('../../shared/remote-agent-details');
      const value: RemoteAgentDetails = { version: 1, agentId: 'a?/#', readOnly: true, readAt: 1, providerId: 'codex-cli', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1 })) };
      answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentDetails(FP, 'a?/#')).toEqual({ status: 'ok', value });
      expect(requests[0]).toMatchObject({ method: 'GET' });
      expect(requests[0].url).toContain('/agents/a%3F%2F%23/details');
      for (const status of [404, 405, 401, 403, 429]) {
        answers.push({ status, body: { private: 'PRIVATE_ERROR' } });
        expect((await annexClient.requestAgentDetails(FP, 'a1')).status).toBe(status === 429 ? 'rate_limited' : status === 404 || status === 405 ? 'unavailable' : 'forbidden');
      }
      answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentDetails(FP, 'other')).toEqual({ status: 'error' });
      answers.push({ status: 200, body: { ...value, version: 2 } });
      expect(await annexClient.requestAgentDetails(FP, 'a?/#')).toEqual({ status: 'error' });
    });
    it('withholds a schema-valid prior Details snapshot after the same record reconnects', async () => {
      const { REMOTE_DETAILS_CARD_IDS, isRemoteAgentDetails } = await import('../../shared/remote-agent-details');
      const value: RemoteAgentDetails = { version: 1, agentId: 'a1', readOnly: true, readAt: 1, providerId: 'claude-code', running: false, status: 'sleeping', spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
        cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>((id) => ({ id, title: id, state: 'ok', summary: 'PRIVATE_PRIOR_EPOCH', rows: [], notes: [], omitted: 0, observedAt: 1 })) };
      expect(isRemoteAgentDetails(value, 'a1')).toBe(true);
      let finish!: () => void;
      vi.mocked(https.request).mockImplementationOnce(((_url: string, _opts: unknown, callback: (response: unknown) => void) => {
        const req = Object.assign(new EventEmitter(), { end: () => { finish = () => {
          const res = Object.assign(new EventEmitter(), { statusCode: 200 }); callback(res); res.emit('data', Buffer.from(JSON.stringify(value))); res.emit('end');
        }; }, destroy: vi.fn() });
        return req;
      }) as any);
      const admitted = annexClient.getSatellite(FP), pending = annexClient.requestAgentDetails(FP, 'a1');
      annexClient._receiveSatelliteDisconnectForTesting(FP);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'satellite', kind: 'desktop', tlsCertificateFingerprint: 'pin' } as any);
      annexClient.connect(FP); await vi.waitFor(() => expect(annexClient.getSatellite(FP)?.state).toBe('connected'));
      // This accessor returns a fresh public projection. The production guard
      // retains internal object identity; the epoch negative control keeps
      // that identity check intact while proving this reconnect boundary.
      expect(annexClient.getSatellite(FP)).toMatchObject({ id: admitted!.id, fingerprint: admitted!.fingerprint });
      finish(); const result = await pending;
      expect.soft(result).toEqual({ status: 'offline' }); expect.soft(JSON.stringify(result)).not.toContain('PRIVATE_PRIOR_EPOCH');
    });
    it('reads only an exact selected-agent Changes scope/page/key and rejects old/refused/malformed responses', async () => {
      const value: RemoteAgentChanges = { version: 1, readOnly: true, agentId: 'a?/#', observedAt: 1, scope: 'branch', state: 'ok', branch: 'feature', base: 'main', sessionId: null, turnId: null, live: true, shared: false, files: [], totalFiles: 0, offset: 0, nextOffset: null, uncompared: 0, skippedLarge: [], skippedRepos: [], skippedOmitted: 0 };
      answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentChanges(FP, 'a?/#', { scope: 'branch' })).toEqual({ status: 'ok', value });
      expect(requests[0].url).toContain('/agents/a%3F%2F%23/changes?scope=branch');
      expect(requests[0].method).toBe('GET');
      for (const status of [404, 405, 401, 403, 429]) {
        answers.push({ status, body: { private: 'PRIVATE_ERROR' } });
        expect((await annexClient.requestAgentChanges(FP, 'a1', { scope: 'branch' })).status).toBe(status === 429 ? 'rate_limited' : status === 404 || status === 405 ? 'unavailable' : 'forbidden');
      }
      const invalid: Array<{ agentId?: string; scope?: string; version?: number; files?: unknown[]; nextOffset?: number }> = [{ agentId: 'other' }, { scope: 'turn' }, { version: 2 }, { files: [null] }, { nextOffset: -1 }];
      for (const patch of invalid) {
        answers.push({ status: 200, body: { ...value, ...patch } });
        expect(await annexClient.requestAgentChanges(FP, 'a?/#', { scope: 'branch' })).toEqual({ status: 'error' });
      }
      const count = requests.length;
      expect(await annexClient.requestAgentChanges(FP, 'a1', { scope: 'branch', path: '/private' })).toEqual({ status: 'error' });
      expect(requests).toHaveLength(count);
    });

    it.each([404, 405])('represents older project-management routes (%s) without retrying', async status => {
      answers.push({ status, body: {} });
      expect(await annexClient.requestProjectManagement(FP, 'settings', { projectId: 'p' })).toMatchObject({ status: 'unavailable', message: expect.stringMatching(/older version/) });
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toMatch(/\/mobile\/projects\/p\/settings$/);
    });
    it.each([
      ['defaults', 'GET', 'p/defaults'], ['save-defaults', 'POST', 'p/defaults'],
      ['reset-preview', 'GET', 'p/reset-preview'], ['reset', 'POST', 'p/reset'],
      ['imports', 'GET', 'imports'], ['cancel-import', 'POST', 'imports/cancel'],
    ] as const)('uses additive project maintenance transport for %s', async (operation, method, route) => {
      const result = { status: method === 'GET' ? 'completed' : 'needs_approval', computer: 'Studio' };
      answers.push({ status: method === 'GET' ? 200 : 202, body: result });
      expect(await annexClient.requestProjectManagement(FP, operation, { projectId: 'p', operationId: 'maintenance' })).toEqual(result);
      expect(requests).toHaveLength(1); expect(requests[0].method).toBe(method);
      expect(requests[0].url).toMatch(new RegExp(`/mobile/projects/${route}$`));
    });
    it('preserves the receiving host project approval status without turning it into completion', async () => {
      const result = { status: 'needs_approval', computer: 'Studio', requestId: 'review' };
      answers.push({ status: 202, body: result });
      expect(await annexClient.requestProjectManagement(FP, 'add', { path: '/typed/on/host', operationId: 'chosen' })).toEqual(result);
      expect(requests[0]).toMatchObject({ method: 'POST', body: { path: '/typed/on/host', operationId: 'chosen' } });
    });

    it.each([404, 405])('represents an older Settings host (%s) without retries or local fallback', async (status) => {
      answers.push({ status, body: {} });
      expect(await annexClient.requestAgentSettings(FP, 'a1')).toEqual({ status: 'unavailable' });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ method: 'GET', body: undefined });
      expect(requests[0].url).toMatch(/\/agents\/a1\/settings-details$/);
    });
    it('reads only the fixed Settings route and rejects malformed or wrong-agent data', async () => {
      const value: Record<string, unknown> = { version: 1, readOnly: true, agentId: 'a?/#', provider: 'Host', model: 'Model', runtime: 'terminal', access: 'Ask first', executionPolicy: 'Host defaults', autoSleep: null, context: null,
        setup: { state: 'ok', managed: false, template: null, instructions: 'None', skills: null, mcps: null } };
      answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentSettings(FP, 'a?/#')).toEqual({ status: 'ok', value });
      expect(requests[0].url).toContain('/agents/a%3F%2F%23/settings-details');
      answers.push({ status: 200, body: value });
      expect(await annexClient.requestAgentSettings(FP, 'other')).toEqual({ status: 'error' });
      // An id that can't be written in an address is refused like any other failed read.
      expect(await annexClient.requestAgentSettings(FP, '\ud800')).toEqual({ status: 'error' });
      expect(await annexClient.requestAgentDetails(FP, '\ud800')).toEqual({ status: 'error' });
      answers.push({ status: 200, body: {} });
      expect(await annexClient.requestAgentSettings(FP, 'a')).toEqual({ status: 'error' });
      answers.push({ status: 403, body: { error: 'private-error' } });
      expect(await annexClient.requestAgentSettings(FP, 'a')).toEqual({ status: 'forbidden' });
      expect(await annexClient.requestAgentSettings('missing', 'a')).toEqual({ status: 'offline' });
    });

    it.each([404, 405])('represents an old controller-chat server (%s) without retrying', async (status) => {
      answers.push({ status, body: { error: 'not_found' } });
      expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'unavailable' });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ method: 'GET' });
      expect(requests[0].url).toContain('/api/v1/network/dispatcher/controller/chat');
    });
    it('reads controller pages and archives only over the dedicated GET routes', async () => {
      answers.push({ status: 200, body: { version: 1, events: [], readOnly: true } });
      expect(await annexClient.requestControllerChatPage(FP, { sessionId: 's?/#', beforeSeq: 20, limit: 10 })).toMatchObject({ status: 'ok', value: { events: [] } });
      expect(requests[0].url).toMatch(/sessionId=s%3F%2F%23&beforeSeq=20&limit=10$/);
      answers.push({ status: 200, body: { sessions: [] } });
      expect(await annexClient.requestControllerChatSessions(FP)).toEqual({ status: 'ok', value: { sessions: [] } });
      expect(requests[1].url).toMatch(/\/controller\/chat\/sessions$/);
      expect(requests.every((r) => r.method === 'GET' && !r.body)).toBe(true);
    });
    it('represents offline, refused and failing controller reads safely', async () => {
      expect(await annexClient.requestControllerChatPage('missing')).toEqual({ status: 'offline' });
      expect(requests).toHaveLength(0);
      answers.push({ status: 403, body: { error: 'agent_read_required' } });
      expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'forbidden' });
      answers.push({ status: 500, body: { error: 'private-error-text' } });
      expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'error' });
    });
    it.each([
      { header: '3', expected: 3000 },
      { header: new Date(1_700_000_004_000).toUTCString(), expected: 4000 },
      { header: 'invalid', expected: 1000 },
      { header: undefined, expected: 1000 },
    ])('returns a retryable controller 429 honoring Retry-After=$header', async ({ header, expected }) => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      answers.push({ status: 429, body: { error: 'rate_limited' }, headers: header ? { 'retry-after': header } : {} });
      expect(await annexClient.requestControllerChatPage(FP)).toEqual({ status: 'rate_limited', retryAfterMs: expected });
      expect(requests).toHaveLength(1);
    });

    it('fetches complete chat and native permission reviews through their pinned host routes', async () => {
      answers.push({ status: 200, body: { event: { seq: 9 }, digest: 'sha256:chat' } });
      expect(await annexClient.requestChatPage(FP, 'durable_chat', { fullEventSeq: 9, sessionId: 's1' })).toMatchObject({ digest: 'sha256:chat' });
      expect(requests[0].url).toMatch(/\/chat\/events\/9\?sessionId=s1$/);
      answers.push({ status: 200, body: { request: { requestId: 'native' }, digest: 'sha256:native' } });
      expect(await annexClient.requestChatPage(FP, 'durable_term', { permissionRequestId: 'native' })).toMatchObject({ digest: 'sha256:native' });
      expect(requests[1].url).toMatch(/\/api\/v1\/agents\/durable_term\/permissions\/native$/);
      await expect(annexClient.requestChatPage(FP, 'durable_chat', { fullEventSeq: -1, sessionId: 's1' })).rejects.toThrow('Invalid full-event query');
      expect(requests).toHaveLength(2);
    });

    it('reads a chat page through the satellite\'s phone route, and remembers its epoch', async () => {
      answers.push({ status: 200, body: { epoch: 'ep_1', events: [] } });
      expect(await annexClient.requestChatPage(FP, 'durable_chat', { limit: 50 })).toEqual({ epoch: 'ep_1', events: [] });
      expect(requests[0]).toMatchObject({ method: 'GET' });
      expect(requests[0].url).toMatch(/\/api\/v1\/mobile\/agents\/durable_chat\/chat\?limit=50$/);
      // The next command uses that epoch, with no capabilities read.
      answers.push({ status: 200, body: { status: 'completed', result: { interrupted: true } } });
      await annexClient.sendChatCommand(FP, { type: 'chat.interrupt', agentId: 'durable_chat', sessionId: 's1' });
      expect(requests[1]).toMatchObject({ method: 'POST', body: { type: 'chat.interrupt', agentId: 'durable_chat', sessionId: 's1', version: 1, epoch: 'ep_1' } });
      expect(requests[1].body.commandId).toEqual(expect.any(String));
    });

    it('forwards existing canvas host failures to the controller UI', () => {
      const payload = { projectId: 'p', canvasId: 'c', message: 'Read-only canvas' };
      annexClient._receiveSatelliteMessageForTesting(FP, { type: 'canvas:mutation:error', payload });
      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX_CLIENT.SATELLITE_EVENT, expect.objectContaining({ satelliteId: FP, type: 'canvas:mutation:error', payload }));
    });

    it('replaces a reattached shell screen and suppresses output already covered by its snapshot', async () => {
      annexClient.cacheRemotePtyData(FP, 'shell-replay', 'old screen\r\n', 12);
      annexClient._receiveSatelliteMessageForTesting(FP, { type: 'pty:reattach-shell:ack', payload: { sessionId: 'shell-replay', buffer: 'output while disconnected\r\n', outputSeq: 100, cols: 80, rows: 24 } });
      const snapshot = await annexClient.requestPtyBufferSnapshot(FP, 'shell-replay');
      expect(snapshot.data).toContain('output while disconnected');
      expect(snapshot.data).not.toContain('old screen');
      expect(annexClient.cacheRemotePtyData(FP, 'shell-replay', 'disconnected\r\n', 100).data).toBe('');
    });

    it('keeps live shell output newer than a reattach snapshot exactly once', async () => {
      annexClient.sendToSatellite(FP, { type: 'pty:reattach-shell', payload: { sessionId: 'shell-tail' } });
      annexClient._receiveSatelliteMessageForTesting(FP, { type: 'pty:data', payload: { agentId: 'shell-tail', data: 'after snapshot\r\n', outputSeq: 116 } });
      annexClient._receiveSatelliteMessageForTesting(FP, { type: 'pty:reattach-shell:ack', payload: { sessionId: 'shell-tail', buffer: 'snapshot screen\r\n', outputSeq: 100, cols: 80, rows: 24 } });
      const snapshot = await annexClient.requestPtyBufferSnapshot(FP, 'shell-tail');
      expect(snapshot.data).toContain('snapshot screen');
      expect(snapshot.data.match(/after snapshot/g)).toHaveLength(1);
      expect(annexClient.cacheRemotePtyData(FP, 'shell-tail', 'after snapshot\r\n', 116).data).toBe('');
      expect(annexClient.cacheRemotePtyData(FP, 'shell-tail', 'new output\r\n', 128).data).toBe('new output\r\n');
    });

    it.each(['agent.start', 'agent.stop', 'agent.spawn'])('requires a host completion receipt for %s', async (type) => {
      answers.push({ status: 200, body: { epoch: 'ep' } });
      answers.push({ status: 200, body: { status: 'completed', result: { agentId: 'a' } } });
      await expect(annexClient.sendLifecycleCommand(FP, { type, agentId: 'a' })).resolves.toEqual({ agentId: 'a' });
      expect(requests[1]).toMatchObject({ method: 'POST', body: { type, version: 1, epoch: 'ep' } });
      answers.push({ status: 409, body: { status: 'failed', error: { code: 'start_failed', message: 'Provider refused' } } });
      await expect(annexClient.sendLifecycleCommand(FP, { type, agentId: 'a' })).rejects.toThrow('Provider refused');
    });

    it('withdraws the cached command epoch on a main drop without closing independent control', async () => {
      answers.push({ status: 200, body: { epoch: 'before-drop', events: [] } });
      await annexClient.requestChatPage(FP, 'durable_chat');
      const close = vi.spyOn(annexControl, 'closeFor');
      try {
        annexClient._receiveSatelliteDisconnectForTesting(FP);
        expect(annexClient.getSatellite(FP)?.state).toBe('disconnected');
        expect(close).not.toHaveBeenCalledWith(FP, 'out');
        annexClient._addConnectedSatelliteForTesting(FP);
        answers.push({ status: 200, body: { epoch: 'after-drop' } });
        answers.push({ status: 200, body: { status: 'completed', result: {} } });
        await annexClient.sendChatCommand(FP, { type: 'chat.interrupt', agentId: 'durable_chat', sessionId: 's1' });
        expect(requests.slice(1).map((request) => `${request.method} ${request.url.replace(/^https:\/\/[^/]+/, '')}`))
          .toEqual(['GET /api/v1/mobile/capabilities', 'POST /api/v1/mobile/commands']);
        expect(requests[2].body.epoch).toBe('after-drop');
      } finally { close.mockRestore(); }
    });

    it('sends a terminal answer to its original agent over the pinned permission endpoint', async () => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, tlsCertificatePem: 'B-CERT', tlsCertificateFingerprint: 'B-PIN' } as never);
      answers.push({ status: 200, body: { ok: true, requestId: 'request', decision: 'deny' } });
      expect(await annexClient.respondPermission(FP, 'agent/id', 'request', 'deny')).toEqual({ status: 'resolved' });
      expect(requests).toEqual([{ url: expect.stringMatching(/\/api\/v1\/agents\/agent%2Fid\/permission-response$/), method: 'POST', body: { requestId: 'request', decision: 'deny' } }]);
      expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'B-CERT', fingerprint: 'B-PIN' });
      expect(https.request).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ pinned: true }), expect.any(Function));
    });

    it('preserves host refusal authority for late, mismatched and incomplete terminal answers', async () => {
      answers.push({ status: 404, body: { error: 'request_not_found' } });
      expect(await annexClient.respondPermission(FP, 'agent', 'request', 'allow')).toEqual({ status: 'rejected', reason: 'not_found' });
      answers.push({ status: 403, body: { error: 'agent_mismatch' } });
      expect(await annexClient.respondPermission(FP, 'agent', 'request', 'deny')).toEqual({ status: 'rejected', reason: 'agent_mismatch' });
      answers.push({ status: 409, body: { error: 'incomplete_representation' } });
      await expect(annexClient.respondPermission(FP, 'agent', 'request', 'allow')).rejects.toThrow('only a preview');
      await expect(annexClient.respondPermission('missing', 'agent', 'request', 'allow')).rejects.toThrow('Satellite not connected');
    });

    it('reads the epoch from capabilities when it has none, and sends again once after a stale epoch', async () => {
      answers.push({ status: 200, body: { epoch: 'ep_old' } });
      answers.push({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } });
      answers.push({ status: 200, body: { epoch: 'ep_new' } });
      answers.push({ status: 200, body: { status: 'completed', result: {} } });
      expect(await annexClient.sendChatCommand(FP, { type: 'chat.setLevel', agentId: 'a', sessionId: 's', level: 'plan' })).toEqual({ status: 'completed', result: {} });
      expect(requests.map((r) => `${r.method} ${r.url.replace(/^https:\/\/[^/]+/, '')}`)).toEqual([
        'GET /api/v1/mobile/capabilities', 'POST /api/v1/mobile/commands', 'GET /api/v1/mobile/capabilities', 'POST /api/v1/mobile/commands',
      ]);
      expect(requests[3].body.epoch).toBe('ep_new');
      expect(requests[3].body.commandId).not.toBe(requests[1].body.commandId);
    });

    it('sends a person’s grant answer over the pinned authenticated Annex command route (#3654)', async () => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, tlsCertificatePem: 'B-CERT', tlsCertificateFingerprint: 'B-PIN' } as never);
      answers.push({ status: 200, body: { epoch: 'ep' } });
      answers.push({ status: 200, body: { status: 'completed', result: { requestId: 'gr_connection' } } });
      await expect(annexClient.answerRemoteGrantRequest(FP, 'gr_connection', 'allow_once', 'a'.repeat(64))).resolves.toMatchObject({ status: 'completed' });
      expect(requests[1]).toMatchObject({ method: 'POST', body: { type: 'grant.answer', requestId: 'gr_connection', answer: 'allow_once', reviewedDigest: 'a'.repeat(64), version: 1, epoch: 'ep' } });
      expect(requests[1].url).toMatch(/^https:.*\/api\/v1\/mobile\/commands$/);
      expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'B-CERT', fingerprint: 'B-PIN' });
      expect(https.request).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ pinned: true, method: 'POST' }), expect.any(Function));
      await expect(annexClient.sendChatCommand(FP, { type: 'grant.answer', requestId: 'gr_connection', answer: 'allow_once' })).rejects.toThrow('Unsupported remote command');
    });

    it.each(['when_idle', 'now'] as const)('sends the reviewed desktop update choice %s as a one-time grant answer (#5790)', async (updateMode) => {
      answers.push({ status: 200, body: { epoch: 'ep' } });
      answers.push({ status: 200, body: { status: 'completed', result: { requestId: 'gr_update' } } });
      await annexClient.answerRemoteGrantRequest(FP, 'gr_update', 'allow_once', undefined, updateMode);
      expect(requests[1]).toMatchObject({
        method: 'POST', url: expect.stringMatching(/\/api\/v1\/mobile\/commands$/),
        body: { type: 'grant.answer', requestId: 'gr_update', answer: 'allow_once', updateMode, version: 1, epoch: 'ep' },
      });
    });

    it('sends only the fixed update check and request commands and returns their host results (#4702)', async () => {
      answers.push({ status: 200, body: { epoch: 'ep' } });
      answers.push({ status: 200, body: { status: 'completed', result: { state: 'ready', currentVersion: '1.0.0' } } });
      await expect(annexClient.checkRemoteAppUpdate(FP)).resolves.toEqual({ state: 'ready', currentVersion: '1.0.0' });
      answers.push({ status: 200, body: { status: 'completed', result: { requestId: 'gr_update', state: 'pending_approval' } } });
      await expect(annexClient.requestRemoteAppUpdate(FP)).resolves.toEqual({ requestId: 'gr_update', state: 'pending_approval' });
      expect(requests.filter((r) => r.method === 'POST').map((r) => Object.keys(r.body).sort().join(',') + ':' + r.body.type)).toEqual([
        'commandId,epoch,type,version:app.update.check', 'commandId,epoch,type,version:app.update.request',
      ]);
    });

    it('keeps the host’s fixed update refusal wording and never invents a result (#4702)', async () => {
      answers.push({ status: 200, body: { epoch: 'ep' } });
      answers.push({ status: 409, body: { status: 'rejected', error: { code: 'update_not_ready', message: 'Wait until the update is ready to install.' } } });
      await expect(annexClient.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ name: 'RemoteAppUpdateRefusal', code: 'update_not_ready', message: 'Wait until the update is ready to install.' });
      answers.push({ status: 403, body: { status: 'rejected', error: { code: 'authorization_revoked', message: 'authorization_revoked' } } });
      await expect(annexClient.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ code: 'authorization_revoked', message: 'The host refused update access. Reconnect or pair again before retrying.' });
      answers.push({ status: 409, body: { status: 'rejected', error: { code: 'update_unsupported', message: 'Updates are managed by your package manager.' } } });
      await expect(annexClient.checkRemoteAppUpdate(FP)).rejects.toMatchObject({ code: 'update_unsupported', message: 'Updates are managed by your package manager.' });
    });

    it('treats failed, unknown-code, pending and outcome-unknown update receipts as unconfirmed (#4702)', async () => {
      const check = 'The target computer did not confirm an update check. Check its update status before retrying.';
      const request = 'The target computer did not confirm an update approval request. Check its update status before retrying.';
      answers.push({ status: 200, body: { epoch: 'ep' } });
      // A failed receipt never relays host text, even for an allowlisted code.
      answers.push({ status: 500, body: { status: 'failed', error: { code: 'update_not_ready', message: '/Users/private-host-user/updater.log' } } });
      await expect(annexClient.checkRemoteAppUpdate(FP)).rejects.toMatchObject({ name: 'RemoteAppUpdateRefusal', code: 'update_not_ready', message: check });
      answers.push({ status: 409, body: { status: 'rejected', error: { code: 'some_new_code', message: 'Unreviewed host text' } } });
      await expect(annexClient.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ name: 'RemoteAppUpdateRefusal', code: 'some_new_code', message: request });
      answers.push({ status: 202, body: { status: 'pending' } });
      await expect(annexClient.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ name: 'RemoteAppUpdateRefusal', code: 'command_pending', message: request });
      answers.push({ status: 504, body: { status: 'failed', error: { code: 'command_outcome_unknown', message: 'command_outcome_unknown' } } });
      await expect(annexClient.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ name: 'RemoteAppUpdateRefusal', code: 'command_outcome_unknown', message: request });
    });

    it.each(MOBILE_COMMAND_TYPES)('forwards the existing phone command %s and retains host rejection', async (type) => {
      if (DESKTOP_HUMAN_ANSWER_COMMANDS.has(type) || DESKTOP_REVIEWED_MUTATION_COMMANDS.has(type)) {
        await expect(annexClient.sendChatCommand(FP, { type })).rejects.toThrow('Unsupported remote command');
        expect(requests).toHaveLength(0);
        return;
      }
      answers.push({ status: 200, body: { epoch: 'host-epoch' } });
      answers.push({ status: 200, body: { status: 'completed', result: { type } } });
      expect(await annexClient.sendChatCommand(FP, { type })).toEqual({ status: 'completed', result: { type } });
      expect(requests[1]).toMatchObject({ method: 'POST', body: { type, version: 1, epoch: 'host-epoch' } });
      expect(new URL(requests[1].url).pathname).toBe('/api/v1/mobile/commands');
      expect(new URL(requests[1].url).search).toBe(type === 'agent.restart' || type === 'dispatcher.restart' ? '?receiptVersion=1' : '');
      answers.push({ status: 403, body: { status: 'rejected', error: { code: 'authorization_revoked', message: 'No longer permitted' } } });
      expect(await annexClient.sendChatCommand(FP, { type })).toMatchObject({ status: 'rejected', error: { message: 'No longer permitted' } });
    });

    it('refuses a literal well-formed reviewed deleteWithPatch on generic sendChatCommand with zero requests', async () => {
      const reverse = vi.spyOn(annexControl, 'request');
      await expect(annexClient.sendChatCommand(FP, { version: 1, type: 'agent.deleteWithPatch', epoch: 'original-host-epoch', commandId: 'original-intent',
        projectId: 'registered-project', agentId: 'registered-agent', helpers: 'dispose', force: true, reviewId: 'host-issued-review', reviewedDigest: 'a'.repeat(64) })).rejects.toThrow('Unsupported remote command');
      expect(requests).toEqual([]); expect(reverse).not.toHaveBeenCalled();
    });

    it.each(['chat.permission', 'chat.question'])('routes a human %s answer through its dedicated path preserving fields', async (type) => {
      const command = { type, agentId: 'a', sessionId: 's', requestId: 'r', ...(type === 'chat.permission' ? { reviewedDigest: 'exact-human-reviewed-digest', optionId: 'allow' } : { answers: {} }) };
      answers.push({ status: 200, body: { epoch: 'e' } }, { status: 200, body: { status: 'completed' } });
      expect(await annexClient.answerRemoteChatInteraction(FP, command)).toMatchObject({ status: 'completed' });
      expect(requests[1]).toMatchObject({ method: 'POST', body: command });
      answers.push({ status: 409, body: { status: 'rejected', error: { code: 'stale_request' } } });
      expect(await annexClient.answerRemoteChatInteraction(FP, command)).toMatchObject({ status: 'rejected' });
      await expect(annexClient.answerRemoteChatInteraction(FP, { type: 'grant.answer' })).rejects.toThrow('Unsupported chat answer');
    });

    it.each(['chat.permission', 'chat.question'])('returns the host refusal for an old %s record unchanged', async (type) => {
      for (const requestId of ['perm-1', 'acp-question-2', '7', 'codex-12345678-1234-4123-8123-123456789abc-1']) {
        const command = { type, agentId: 'a', sessionId: 'same-session', requestId, ...(type === 'chat.permission' ? { optionId: 'allow' } : { answers: { q: 'Yes' } }) };
        if (!requests.length) answers.push({ status: 200, body: { epoch: 'e' } });
        const refusal = { status: 'rejected', error: { code: 'pending_request_not_found', message: 'pending_request_not_found' } };
        answers.push({ status: 409, body: refusal });
        expect(await annexClient.answerRemoteChatInteraction(FP, command)).toEqual(refusal);
        expect(requests.at(-1)).toMatchObject({ method: 'POST', body: command });
      }
    });

    it.each(['approve', 'decline'] as const)('routes helper %s only through its dedicated human answer path', async (answer) => {
      answers.push({ status: 200, body: { epoch: 'e' } }, { status: 200, body: { status: 'completed' } });
      expect(await annexClient.answerRemoteHelperRequest(FP, 'r', answer, true)).toMatchObject({ status: 'completed' });
      expect(requests[1]).toMatchObject({ method: 'POST', body: { type: `helper.${answer}`, requestId: 'r', ...(answer === 'approve' && { force: true }) } });
      expect(requests[1].body.force).toBe(answer === 'approve' ? true : undefined);
      answers.push({ status: 409, body: { status: 'rejected', error: { code: 'already_answered' } } });
      expect(await annexClient.answerRemoteHelperRequest(FP, 'r', answer)).toMatchObject({ status: 'rejected' });
    });

    it.each([
      ['agent-settings', 'a/b', '/api/v1/mobile/agents/a%2Fb/settings'],
      ['create-options', 'p/b', '/api/v1/mobile/projects/p%2Fb/create-options'],
      ['dispatcher-settings', undefined, '/api/v1/mobile/dispatcher/settings'],
      ['helper-routing', undefined, '/api/v1/mobile/helper-routing'],
    ])('reads only the fixed %s phone route and reports refusal', async (resource, id, suffix) => {
      answers.push({ status: 200, body: { epoch: 'host-epoch', settings: {} } });
      expect(await annexClient.requestMobileRead(FP, resource!, id)).toMatchObject({ epoch: 'host-epoch' });
      expect(requests[0]).toMatchObject({ method: 'GET' });
      expect(requests[0].url.endsWith(suffix!)).toBe(true);
      answers.push({ status: 403, body: { error: 'authorization_revoked' } });
      await expect(annexClient.requestMobileRead(FP, resource!, id)).rejects.toThrow('authorization_revoked');
    });

    it('passes on the Dispatcher settings route\'s off answer with its Forget everything confirmation, and nothing else (#4663)', async () => {
      const off = { error: 'dispatcher_off', forgetEverything: { expectedState: 'opaque' } };
      answers.push({ status: 404, body: off });
      expect(await annexClient.requestMobileRead(FP, 'dispatcher-settings')).toEqual(off);
      answers.push({ status: 404, body: { error: 'dispatcher_off' } });
      expect(await annexClient.requestMobileRead(FP, 'dispatcher-settings')).toEqual({ error: 'dispatcher_off' });
      answers.push({ status: 404, body: { error: 'dispatcher_off', forgetEverything: { expectedState: 42 } } });
      await expect(annexClient.requestMobileRead(FP, 'dispatcher-settings')).rejects.toThrow('dispatcher_off');
      answers.push({ status: 404, body: off });
      await expect(annexClient.requestMobileRead(FP, 'helper-routing')).rejects.toThrow('dispatcher_off');
    });

    it('rejects arbitrary read paths before transport', async () => {
      await expect(annexClient.requestMobileRead(FP, '/api/v1/secret')).rejects.toThrow('Unsupported remote read');
      expect(requests).toHaveLength(0);
    });

    it('notifies onRemoteHelperRoutingRead listeners when helper-routing returns providers (#4764)', async () => {
      const seen: Array<[string, Record<string, unknown>]> = [];
      const unsubOk = annexClient.onRemoteHelperRoutingRead((machine, providers) => { seen.push([machine, providers]); });
      const unsubBad = annexClient.onRemoteHelperRoutingRead(() => { throw new Error('observer boom'); });
      try {
        const providers = { 'claude-code': { quota: { state: 'near_limit', source: 'cli_query', asOf: '2026-12-05T18:00:00.000Z' } } };
        answers.push({ status: 200, body: { epoch: 'host-epoch', providers } });
        expect(await annexClient.requestMobileRead(FP, 'helper-routing')).toMatchObject({ epoch: 'host-epoch', providers });
        expect(seen).toEqual([[FP.toLowerCase(), providers]]);
      } finally {
        unsubOk();
        unsubBad();
      }
    });

    it('answers a refusal as its receipt, and refuses unknown command types', async () => {
      answers.push({ status: 200, body: { epoch: 'ep' } });
      answers.push({ status: 409, body: { status: 'rejected', error: { code: 'session_mismatch' } } });
      expect(await annexClient.sendChatCommand(FP, { type: 'chat.send', agentId: 'a', sessionId: 's', text: 'x' })).toMatchObject({ status: 'rejected' });
      await expect(annexClient.sendChatCommand(FP, { type: 'agent.delete', agentId: 'a' })).rejects.toThrow(/Unsupported remote command/);
    });
  });

  describe('pairing over TLS', () => {
    const SAT_FP = 'bb:02:bb:02:bb:02:bb:02:bb:02:bb:02:bb:02:bb:02';
    const CERT = 'ab'.repeat(32);
    const CERT_COLONS = Array(32).fill('AB').join(':');
    let posted: Array<{ url: string; options: any; body: any }>;

    function answerPair(status: number, body: object) {
      vi.mocked(https.request).mockImplementation(((url: string, options: any, cb: any) => {
        const req = Object.assign(new EventEmitter(), {
          setTimeout: vi.fn(), destroy: vi.fn(),
          write: (chunk: string) => { posted.push({ url, options, body: JSON.parse(chunk) }); },
          end: () => {
            const res = Object.assign(new EventEmitter(), { statusCode: status });
            cb(res);
            res.emit('data', Buffer.from(JSON.stringify(body)));
            res.emit('end');
          },
        });
        return req;
      }) as any);
    }

    async function link(overrides: Partial<{ hosts: string[]; cert: string; pin: string }> = {}) {
      const { buildPairingUrl } = await import('./annex-pairing-url');
      return buildPairingUrl({ hosts: overrides.hosts ?? ['192.168.1.60'], port: 9443, fingerprint: SAT_FP, certFingerprint: overrides.cert ?? CERT, pin: overrides.pin ?? '123456', name: 'Mini' })!;
    }

    beforeEach(() => {
      posted = [];
      vi.mocked(annexIdentity.computeFingerprint).mockImplementation((key: string) => (key === 'sat-pk' ? SAT_FP : 'other'));
      vi.mocked(annexTls.probePeerCertificate).mockResolvedValue({ certPem: 'PROBED-PEM', fingerprint: CERT_COLONS });
      answerPair(200, { token: 't', fingerprint: SAT_FP, publicKey: 'sat-pk', alias: 'Mini', icon: 'server', color: 'teal', tlsCertificateFingerprint: CERT_COLONS });
    });

    it('mints a fresh private saved incarnation on each accepted client-side pairing', async () => {
      expect((await annexClient.pairWithLink(await link())).success).toBe(true);
      const first = vi.mocked(annexPeers.addPeer).mock.calls[0][0], one = savedPairingIncarnation(first)!;
      expect((await annexClient.pairWithLink(await link())).success).toBe(true);
      const second = vi.mocked(annexPeers.addPeer).mock.calls[1][0], two = savedPairingIncarnation(second)!;
      expect(one).toMatch(/^[a-f0-9]{32}$/); expect(two).toMatch(/^[a-f0-9]{32}$/); expect(two).not.toBe(one);
      expect(JSON.stringify([posted, annexClient.getSatellite(SAT_FP), first, second])).not.toContain(one);
      expect(JSON.stringify([posted, annexClient.getSatellite(SAT_FP), first, second])).not.toContain(two);
    });

    it('pairs from a link: PIN only to the certificate it names, binding sent, answer checked, pin stored', async () => {
      const result = await annexClient.pairWithLink(await link());
      expect(result).toEqual({ success: true, alias: 'Mini', fingerprint: SAT_FP });
      expect(annexTls.probePeerCertificate).toHaveBeenCalledWith('192.168.1.60', 9443);
      expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'PROBED-PEM', fingerprint: CERT_COLONS });
      expect(posted).toHaveLength(1);
      expect(posted[0].url).toBe('https://192.168.1.60:9443/pair');
      expect(posted[0].options).toMatchObject({ pinned: true, method: 'POST' });
      // Annex Network is on by default, so it asks to join (#3061).
      expect(posted[0].body).toEqual({ pin: '123456', publicKey: 'local-pub-key', alias: 'Test Mac', icon: 'computer', color: 'indigo', certBinding: 'cert-binding', network: 1 });
      expect(annexPeers.addPeer).toHaveBeenCalledWith(expect.objectContaining({
        fingerprint: SAT_FP, publicKey: 'sat-pk', alias: 'Mini', role: 'satellite', tlsCertificateFingerprint: CERT_COLONS, tlsCertificatePem: 'PROBED-PEM',
        knownHosts: ['192.168.1.60'], mainPort: 9443,
        hostPorts: { '192.168.1.60': 9443 },
      }));
      // A satellite that didn't agree to join (older, or Annex Network off) stays a satellite.
      expect(vi.mocked(annexPeers.addPeer).mock.calls[0][0].role).toBe('satellite');
      expect(annexClient.getSatellite(SAT_FP)).toMatchObject({ host: '192.168.1.60', mainPort: 9443 });
    });

    it('pairs only through the override and saves both its port and the original link ports', async () => {
      expect(await annexClient.pairWithLink(await link(), ' 127.0.0.1:7443 ')).toMatchObject({ success: true });
      expect(annexTls.probePeerCertificate).toHaveBeenCalledExactlyOnceWith('127.0.0.1', 7443);
      expect(posted.map((p) => p.url)).toEqual(['https://127.0.0.1:7443/pair']);
      expect(annexPeers.addPeer).toHaveBeenCalledWith(expect.objectContaining({
        knownHosts: ['127.0.0.1', '192.168.1.60'], mainPort: 9443,
        hostPorts: { '127.0.0.1': 7443, '192.168.1.60': 9443 },
      }));
      expect(annexClient.getSatellite(SAT_FP)).toMatchObject({ host: '127.0.0.1', mainPort: 7443 });
    });

    it.each([CERT, CERT_COLONS, Array(32).fill('aB').join(' ')])('pairs without a link using a full fingerprint %j and the same pinned request', async (certificate) => {
      expect(await annexClient.pairWithEndpoint(' 127.0.0.1:7443 ', '123456', certificate)).toEqual({
        success: true, alias: 'Mini', fingerprint: SAT_FP,
      });
      expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'PROBED-PEM', fingerprint: CERT_COLONS });
      expect(posted[0]).toMatchObject({ url: 'https://127.0.0.1:7443/pair', body: { pin: '123456', network: 1 } });
      expect(annexPeers.addPeer).toHaveBeenCalledWith(expect.objectContaining({
        fingerprint: SAT_FP, knownHosts: ['127.0.0.1'], hostPorts: { '127.0.0.1': 7443 }, mainPort: 7443,
      }));
    });

    describe('own routes and pairing again (#3608)', () => {
      const saved = () => vi.mocked(annexPeers.addPeer).mock.calls.at(-1)![0];

      it('a plain link pairing on a LAN address stays shared, with nothing private', async () => {
        expect(await annexClient.pairWithLink(await link())).toMatchObject({ success: true });
        expect(saved()).toMatchObject({ knownHosts: ['192.168.1.60'], sharedEndpoints: { '192.168.1.60': 9443 } });
        expect(saved().privateHosts).toBeUndefined();
      });

      it('a non-loopback override address is this computer\'s own, while the link hosts stay shared', async () => {
        expect(await annexClient.pairWithLink(await link(), '10.20.0.5:7443')).toMatchObject({ success: true });
        expect(saved()).toMatchObject({ privateHosts: ['10.20.0.5'], sharedEndpoints: { '192.168.1.60': 9443 }, hostPorts: { '10.20.0.5': 7443, '192.168.1.60': 9443 } });
      });

      it('the address used to pair without a link is this computer\'s own', async () => {
        expect(await annexClient.pairWithEndpoint('10.20.0.5:7443', '123456', CERT)).toMatchObject({ success: true });
        expect(saved()).toMatchObject({ privateHosts: ['10.20.0.5'] });
        expect(saved().sharedEndpoints).toBeUndefined();
      });

      it('pairing again through a private remapped port keeps the old default port for the same certificate', async () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: SAT_FP, publicKey: 'sat-pk', alias: 'Mini', icon: 'server', color: 'teal', pairedAt: '', lastSeen: '',
          role: 'member', tlsCertificateFingerprint: CERT_COLONS, knownHosts: ['10.20.0.5'], hostPorts: { '10.20.0.5': 9443 }, mainPort: 9443,
          sharedEndpoints: { '10.20.0.5': 9443 } });
        expect(await annexClient.pairWithEndpoint('10.20.0.5:7443', '123456', CERT)).toMatchObject({ success: true });
        expect(saved()).toMatchObject({ privateHosts: ['10.20.0.5'], hostPorts: { '10.20.0.5': 7443 }, mainPort: 9443 });
        // A different certificate takes nothing over: the address used is the default it has.
        vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: SAT_FP, publicKey: 'sat-pk', alias: 'Mini', icon: 'server', color: 'teal', pairedAt: '', lastSeen: '',
          role: 'member', tlsCertificateFingerprint: 'cd'.repeat(32), mainPort: 9443 });
        await annexClient.pairWithEndpoint('10.20.0.5:7443', '123456', CERT);
        expect(saved().mainPort).toBe(7443);
      });

      it('carries saved routes over only for the same pinned certificate', async () => {
        const stored = { fingerprint: SAT_FP, publicKey: 'sat-pk', alias: 'Mini', icon: 'server', color: 'teal', pairedAt: '', lastSeen: '',
          role: 'member' as const, tlsCertificateFingerprint: CERT_COLONS, typedHost: '127.0.0.1:7555' };
        vi.mocked(annexPeers.getPeer).mockReturnValue(stored);
        await annexClient.pairWithLink(await link());
        expect(annexPeers.withSavedRoutes).toHaveBeenLastCalledWith(stored, expect.objectContaining({ fingerprint: SAT_FP }), true);

        // The same identity at a new certificate: nothing in the answer proves it's the same machine, so routes are held.
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...stored, tlsCertificateFingerprint: 'cd'.repeat(32) });
        await annexClient.pairWithLink(await link());
        expect(annexPeers.withSavedRoutes).toHaveBeenLastCalledWith(expect.objectContaining({ typedHost: '127.0.0.1:7555' }), expect.anything(), false);
      });
    });

    it('pairs manually using bracketed IPv6 and remembers the unbracketed host with its port', async () => {
      expect(await annexClient.pairWithEndpoint('[::1]:7443', '123456', CERT)).toMatchObject({ success: true });
      expect(annexTls.probePeerCertificate).toHaveBeenCalledExactlyOnceWith('::1', 7443);
      expect(posted[0].url).toBe('https://[::1]:7443/pair');
      expect(annexPeers.addPeer).toHaveBeenCalledWith(expect.objectContaining({
        knownHosts: ['::1'], hostPorts: { '::1': 7443 }, mainPort: 7443,
      }));
    });

    it('never sends a manual PIN when the presented certificate differs', async () => {
      vi.mocked(annexTls.probePeerCertificate).mockResolvedValue({ certPem: 'OTHER', fingerprint: 'cd'.repeat(32) });
      expect(await annexClient.pairWithEndpoint('[::1]:7443', '123456', CERT)).toMatchObject({
        success: false, error: expect.stringMatching(/doesn't match.*code was not sent/),
      });
      expect(posted).toHaveLength(0);
      expect(annexPeers.addPeer).not.toHaveBeenCalled();
    });

    it.each(['', 'AB12 CD34 EF56 7890', 'ab'.repeat(20), 'ab'.repeat(31), 'ab'.repeat(33), 'zz'.repeat(32)])('rejects malformed manual fingerprint %j before dialing', async (certificate) => {
      expect(await annexClient.pairWithEndpoint('localhost:7443', '123456', certificate)).toMatchObject({
        success: false, error: expect.stringMatching(/full certificate fingerprint/),
      });
      expect(annexTls.probePeerCertificate).not.toHaveBeenCalled();
      expect(posted).toHaveLength(0);
    });

    it.each([
      'localhost', 'localhost:', 'localhost:0', 'localhost:65536', 'localhost:1.5',
      'localhost:-1', 'https://localhost:7443', 'user@localhost:7443',
      'localhost:7443/pair', 'localhost:7443?pin=123456', 'localhost:7443#fragment',
      'localhost\\other:7443', '[::1]:0', '[::1]:65536',
    ])('rejects missing or invalid manual port %j', async (address) => {
      expect(await annexClient.pairWithEndpoint(address, '123456', CERT)).toMatchObject({
        success: false, error: expect.stringMatching(/main TLS port/),
      });
      expect(annexTls.probePeerCertificate).not.toHaveBeenCalled();
    });

    it('reports an invalid manual PIN before dialing, and a wrong PIN from the server', async () => {
      expect(await annexClient.pairWithEndpoint('localhost:7443', '12345', CERT)).toMatchObject({ success: false, error: expect.stringMatching(/six-digit/) });
      expect(annexTls.probePeerCertificate).not.toHaveBeenCalled();
      answerPair(401, { error: 'invalid_pin' });
      expect(await annexClient.pairWithEndpoint('localhost:7443', '123456', CERT)).toMatchObject({ success: false, error: expect.stringMatching(/code doesn't match/) });
      expect(annexPeers.addPeer).not.toHaveBeenCalled();
    });

    it('reports an unreachable manual endpoint without sending its PIN', async () => {
      vi.mocked(annexTls.probePeerCertificate).mockRejectedValue(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      expect(await annexClient.pairWithEndpoint('localhost:7443', '123456', CERT)).toMatchObject({ success: false, error: expect.stringMatching(/local forward is running/) });
      expect(posted).toHaveLength(0);
    });

    it('uses the link TLS port when the override is just a host', async () => {
      expect(await annexClient.pairWithLink(await link(), '[::1]')).toMatchObject({ success: true });
      expect(annexTls.probePeerCertificate).toHaveBeenCalledExactlyOnceWith('::1', 9443);
      expect(posted[0].url).toBe('https://[::1]:9443/pair');
    });

    it.each(['https://127.0.0.1:7443', '127.0.0.1:0', '127.0.0.1:65536', 'localhost:', 'not a host'])('rejects invalid override %j before dialing', async (override) => {
      expect(await annexClient.pairWithLink(await link(), override)).toMatchObject({ success: false, error: expect.stringMatching(/TLS port/) });
      expect(annexTls.probePeerCertificate).not.toHaveBeenCalled();
      expect(posted).toHaveLength(0);
    });

    it('never sends the PIN or falls back to link hosts when the override presents another certificate', async () => {
      vi.mocked(annexTls.probePeerCertificate).mockResolvedValue({ certPem: 'PROXY-PEM', fingerprint: 'cd'.repeat(32) });
      expect(await annexClient.pairWithLink(await link(), '127.0.0.1:7443')).toMatchObject({
        success: false, error: expect.stringMatching(/not the one in the link/),
      });
      expect(annexTls.probePeerCertificate).toHaveBeenCalledExactlyOnceWith('127.0.0.1', 7443);
      expect(posted).toHaveLength(0);
      expect(annexPeers.addPeer).not.toHaveBeenCalled();
    });

    it('suggests checking the forward when a loopback override refuses the connection', async () => {
      vi.mocked(annexTls.probePeerCertificate).mockRejectedValue(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }));
      expect(await annexClient.pairWithLink(await link(), '127.0.0.1:7443')).toMatchObject({
        success: false, error: expect.stringMatching(/local forward is running/),
      });
      expect(posted).toHaveLength(0);
    });

    it('joins as a network member when the satellite agrees, and stays one-to-one when Annex Network is off (#3061)', async () => {
      const membershipMod = await import('./annex-network-membership');
      const mine = { id: 'pairing-mine-0001', joinedAt: '2026-11-01T09:00:00.000Z' };
      vi.mocked(membershipMod.ownPairing).mockReturnValue(mine);
      answerPair(200, {
        token: 't', fingerprint: SAT_FP, publicKey: 'sat-pk', alias: 'Mini', icon: 'server', color: 'teal', tlsCertificateFingerprint: CERT_COLONS, network: 1,
        pairing: mine, serverPairing: { id: 'pairing-sat-00001', joinedAt: '2026-10-01T09:00:00.000Z' },
      });
      await annexClient.pairWithLink(await link());
      // It offers the pairing it has (#3107), records the satellite by the satellite's own pairing, and keeps its answer.
      expect(posted[0].body.selfPairing).toEqual(mine);
      expect(annexPeers.addPeer).toHaveBeenLastCalledWith(expect.objectContaining({
        role: 'member', kind: 'desktop', addedBy: LOCAL_IDENTITY.fingerprint, pairingId: 'pairing-sat-00001', pairedAt: '2026-10-01T09:00:00.000Z',
      }));
      expect(membershipMod.adoptOwnPairing).toHaveBeenCalledWith(mine);
      expect(membershipMod.noteLocalJoin).toHaveBeenCalledWith(SAT_FP);
      vi.mocked(membershipMod.ownPairing).mockReturnValue(undefined);

      vi.mocked(annexSettings.getSettings).mockReturnValue({ enableClient: true, alias: 'Test Mac', icon: 'computer', color: 'indigo', networkEnabled: false } as any);
      posted = [];
      await annexClient.pairWithLink(await link());
      expect(posted[0].body).not.toHaveProperty('network');
      expect(annexPeers.addPeer).toHaveBeenLastCalledWith(expect.objectContaining({ role: 'satellite' }));
    });

    it('sends nothing to an address showing another certificate, and tries the next', async () => {
      vi.mocked(annexTls.probePeerCertificate)
        .mockResolvedValueOnce({ certPem: 'OTHER', fingerprint: 'CD'.repeat(32) })
        .mockResolvedValueOnce({ certPem: 'PROBED-PEM', fingerprint: CERT_COLONS });
      expect((await annexClient.pairWithLink(await link({ hosts: ['10.0.0.1', '10.0.0.2'] }))).success).toBe(true);
      expect(posted.map((p) => p.url)).toEqual(['https://10.0.0.2:9443/pair']);

      posted = [];
      vi.mocked(annexTls.probePeerCertificate).mockResolvedValue({ certPem: 'OTHER', fingerprint: 'CD'.repeat(32) });
      expect(await annexClient.pairWithLink(await link())).toEqual({ success: false, error: expect.stringMatching(/not the one in the link/) });
      expect(posted).toHaveLength(0);
    });

    it('refuses an answer whose identity does not check out, and saves nothing', async () => {
      answerPair(200, { fingerprint: SAT_FP, publicKey: 'impostor-pk', alias: 'Mini' });
      expect((await annexClient.pairWithLink(await link())).success).toBe(false);
      answerPair(200, { fingerprint: SAT_FP, publicKey: 'sat-pk', alias: 'Mini', tlsCertificateFingerprint: 'EF'.repeat(32) });
      expect((await annexClient.pairWithLink(await link())).success).toBe(false);
      expect(annexPeers.addPeer).not.toHaveBeenCalled();
    });

    it("shows the satellite's own message when it refuses", async () => {
      answerPair(410, { error: 'pin_used', message: 'That code was already used. Show a new code.' });
      expect(await annexClient.pairWithLink(await link())).toEqual({ success: false, error: 'That code was already used. Show a new code.' });
      answerPair(404, { error: 'not_found' });
      expect((await annexClient.pairWithLink(await link())).error).toMatch(/newer version/);
    });

    it('says the certificate changed, not to retry blindly, when it changes between the check and the pairing', async () => {
      vi.mocked(annexTls.createPinnedTlsClientOptions).mockReturnValueOnce({ pinned: true } as any);
      vi.mocked(https.request).mockImplementationOnce(((_url: string, _options: unknown, _cb: unknown) => {
        const req = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), write: vi.fn(), end: () => req.emit('error', Object.assign(new Error('pin mismatch'), { code: 'ERR_ANNEX_PIN_MISMATCH' })), destroy: vi.fn() });
        return req;
      }) as any);
      expect(await annexClient.pairWithLink(await link())).toEqual({
        success: false,
        error: "Mini showed a different certificate. The computer at that address isn't the one you meant. Check the link or code, then try again.",
      });
    });

    it('says what happened and what to do when no address in the link answers', async () => {
      vi.mocked(annexTls.probePeerCertificate).mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED 192.168.1.60:9443'), { code: 'ECONNREFUSED' }));
      expect(await annexClient.pairWithLink(await link())).toEqual({
        success: false,
        error: "Mini isn't accepting connections. Check that Clubhouse is open there with Annex turned on.",
      });
      expect(posted).toHaveLength(0);
    });

    it('rejects something that is not a pairing link without dialling anything', async () => {
      expect((await annexClient.pairWithLink('https://example.com/pair')).success).toBe(false);
      expect(annexTls.probePeerCertificate).not.toHaveBeenCalled();
    });

    it('pairs a discovered service only after its certificate was read, and only to that certificate', async () => {
      mockHttpGetIdentity({ fingerprint: SAT_FP, alias: 'Mini', icon: 'server', color: 'teal', publicKey: 'sat-pk' });
      annexClient.startClient();
      await bonjourFindCallback!(makeService({ addresses: ['192.168.1.60'], port: 9443 }));
      expect(await annexClient.pairWithService(SAT_FP, '123456')).toEqual({ success: false, error: expect.stringMatching(/certificate code first/) });
      expect(posted).toHaveLength(0);
      expect(await annexClient.probeService(SAT_FP)).toEqual({ success: true, certFingerprint: CERT_COLONS });
      expect((await annexClient.pairWithService(SAT_FP, '123456')).success).toBe(true);
      expect(posted[0].url).toBe('https://192.168.1.60:9443/pair');
      expect(annexTls.createPinnedTlsClientOptions).toHaveBeenCalledWith(LOCAL_IDENTITY, { certPem: 'PROBED-PEM', fingerprint: CERT_COLONS });
      expect(annexClient.getDiscoveredServices()).toHaveLength(0);
    });
  });

});
