/**
 * Behavioral main-process tests for Annex client Group Project proxy methods
 * (requestGroupProjectUpdate over PATCH, requestBulletinPostMessage,
 * requestShoulderTap), GP IPC handler registration and validation
 * (annex-client-handlers), and agent lifecycle event forwarding
 * (agent:woken, agent:spawned, agent:completed).
 *
 * Replaces the client-side and handler-side source-reading assertions
 * previously held in GroupProjectCanvasWidget.test.ts (#4530).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { ClientRequest, IncomingMessage } from 'http';
import type * as tls from 'tls';
import type { AnnexPeer } from '../../shared/types';

const { mockBrowser, mockBonjourInstance, BonjourConstructor, WebSocketMock } = vi.hoisted(() => {
  const browser = { stop: vi.fn() };
  const bonjour = { find: vi.fn(), destroy: vi.fn() };
  const ctor = vi.fn();
  const wsMock = Object.assign(vi.fn(), { OPEN: 1, CLOSED: 3 });
  return { mockBrowser: browser, mockBonjourInstance: bonjour, BonjourConstructor: ctor, WebSocketMock: wsMock };
});

vi.mock('bonjour-service', () => ({ default: BonjourConstructor }));
vi.mock('./annex-network-channel', () => ({ connectTo: vi.fn(), closeFor: vi.fn(), closeAll: vi.fn(), hasChannel: vi.fn(() => false) }));
vi.mock('./annex-network-membership', () => ({
  initNetworkMembership: vi.fn(),
  noteLocalJoin: vi.fn(),
  noteLocalRemoval: vi.fn(),
  ownPairing: vi.fn(() => undefined),
  readPairing: (v: { id?: unknown; joinedAt?: unknown } | null | undefined) => (v && typeof v.id === 'string' && typeof v.joinedAt === 'string' ? { id: v.id, joinedAt: v.joinedAt } : undefined),
  pairingForJoiner: vi.fn((_fp: string, offered?: { id: string; joinedAt: string }) => offered ?? { id: '6f1c2a3e-0000-4000-8000-00000000a001', joinedAt: '2026-11-08T10:00:00.000Z' }),
  ensureOwnPairing: vi.fn(() => ({ id: '6f1c2a3e-0000-4000-8000-00000000aaaa', joinedAt: '2026-11-01T09:00:00.000Z' })),
  adoptOwnPairing: vi.fn(),
  refusesNewMember: vi.fn(() => false),
}));
vi.mock('ws', () => ({ WebSocket: WebSocketMock }));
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
  createPinnedTlsClientOptions: vi.fn(),
  probePeerCertificate: vi.fn(),
  verifyPinnedEndpoint: vi.fn(),
  signCertBinding: vi.fn(),
  sameCertificateFingerprint: (a?: string, b?: string) => !!a && a.replace(/:/g, '').toLowerCase() === b?.replace(/:/g, '').toLowerCase(),
}));
vi.mock('./annex-peers', () => ({
  controlsThisMachine: (p?: { role?: string } | null) => p?.role === 'controller' || p?.role === 'member',
  controlledFromHere: (p?: { role?: string; kind?: string } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
  noteReached: vi.fn(),
  setTypedHost: vi.fn(() => true),
  getPeer: vi.fn(),
  peekPeerAlias: vi.fn(),
  addPeer: vi.fn(),
  updateLastSeen: vi.fn(),
  recordClientInfo: vi.fn(),
  recordLastSeen: vi.fn(),
  removePeer: vi.fn(),
  listPeers: vi.fn(),
  listPeersForDisplay: vi.fn(),
  peerNeedsPairing: vi.fn(),
  trustOf: vi.fn(),
  commitVerifiedRoute: vi.fn(),
  withSavedRoutes: vi.fn(),
}));
vi.mock('./annex-settings', () => ({
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn(),
  getLastPorts: vi.fn(),
  saveSettings: vi.fn(),
}));
vi.mock('./annex-server', () => ({
  closeSocketsUnlessController: vi.fn(),
  liveListenerPorts: vi.fn(() => ({})),
}));
vi.mock('./clubhouse-mcp/tools/device-tools', () => ({ setDeviceToolHost: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/annex-network-tools', () => ({ setAnnexNetworkToolHost: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({
  onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));
vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  return { ...actual, get: vi.fn(), request: vi.fn() };
});
vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  return { ...actual, get: vi.fn(), request: vi.fn(actual.request) };
});

import * as https from 'https';
import { BrowserWindow, ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as annexClient from './annex-client';
import * as annexServer from './annex-server';
import * as annexPeers from './annex-peers';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as annexSettings from './annex-settings';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { registerAnnexClientHandlers } from '../ipc/annex-client-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from '../ipc/__test-utils__/mock-host-event';

const LOCAL_IDENTITY = {
  publicKey: 'local-pub-key',
  privateKey: 'local-priv-key',
  fingerprint: 'aa:bb:cc:dd',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const SAT_FP = 'dd:04:dd:04';

const SAT_PEER: AnnexPeer = {
  fingerprint: SAT_FP,
  publicKey: 'sat-pub-key',
  alias: 'Remote Studio',
  icon: 'computer',
  color: 'indigo',
  pairedAt: '2026-01-01T00:00:00.000Z',
  lastSeen: '2026-01-01T00:00:00.000Z',
  role: 'satellite',
  kind: 'desktop',
  tlsCertificateFingerprint: '11:22:33:44',
  tlsCertificatePem: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n',
};

interface RecordedRequest {
  url: string;
  method: string;
  options: Record<string, unknown>;
  body: unknown;
}

interface MockAnswer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

describe('annex-client group project proxy, GP IPC handlers, and lifecycle event forwarding', () => {
  let requests: RecordedRequest[];
  let getRequests: Array<{ url: string; options: Record<string, unknown> }>;
  let answers: MockAnswer[];
  let getAnswers: MockAnswer[];
  let handlers: Map<string, (...args: unknown[]) => unknown>;

  beforeEach(() => {
    requests = [];
    getRequests = [];
    answers = [];
    getAnswers = [];
    handlers = new Map();

    BonjourConstructor.mockImplementation(function () { return mockBonjourInstance; });
    mockBonjourInstance.find.mockReturnValue(mockBrowser);

    vi.mocked(annexIdentity.getOrCreateIdentity).mockReturnValue(LOCAL_IDENTITY);
    vi.mocked(annexIdentity.getIdentity).mockReturnValue(LOCAL_IDENTITY);
    vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === SAT_FP ? { ...SAT_PEER } : undefined));
    vi.mocked(annexPeers.peekPeerAlias).mockReturnValue(undefined);
    vi.mocked(annexPeers.peerNeedsPairing).mockReturnValue(false);
    vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...SAT_PEER }]);
    vi.mocked(annexPeers.listPeersForDisplay).mockReturnValue([]);
    vi.mocked(annexPeers.trustOf).mockImplementation((p: AnnexPeer) => ({
      fingerprint: p.fingerprint,
      tlsCertificateFingerprint: p.tlsCertificateFingerprint,
      pairingId: p.pairingId,
    }) as never);
    vi.mocked(annexPeers.commitVerifiedRoute).mockReturnValue(true);
    vi.mocked(annexPeers.withSavedRoutes).mockImplementation((_prev, next) => next);
    vi.mocked(annexSettings.getSettings).mockReturnValue({
      enableServer: true,
      enableClient: true,
      deviceName: 'Test Mac',
      alias: 'Test Mac',
      icon: 'computer',
      color: 'indigo',
      autoReconnect: true,
    });
    vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 0, pairingPort: 0 });
    vi.mocked(annexTls.createPinnedTlsClientOptions).mockReturnValue({ pinned: true } as unknown as tls.ConnectionOptions);
    vi.mocked(annexTls.signCertBinding).mockReturnValue('cert-binding');
    vi.mocked(annexTls.verifyPinnedEndpoint).mockResolvedValue(undefined);
    vi.mocked(annexServer.liveListenerPorts).mockReturnValue({});

    vi.mocked(https.request).mockImplementation(((url: string, options: Record<string, unknown>, cb: (res: IncomingMessage) => void) => {
      let body: unknown;
      const req = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        destroy: vi.fn(),
        write: (chunk: string) => { body = JSON.parse(chunk); },
        end: () => {
          requests.push({ url, method: String(options.method ?? ''), options, body });
          const answer = answers.shift() ?? { status: 200, body: {} };
          const res = Object.assign(new EventEmitter(), { statusCode: answer.status, headers: answer.headers ?? {} });
          cb(res as unknown as IncomingMessage);
          res.emit('data', Buffer.from(JSON.stringify(answer.body)));
          res.emit('end');
        },
      });
      return req as unknown as ClientRequest;
    }) as unknown as typeof https.request);

    vi.mocked(https.get).mockImplementation(((url: string, options: Record<string, unknown>, cb: (res: IncomingMessage) => void) => {
      getRequests.push({ url, options });
      const answer = getAnswers.shift() ?? { status: 200, body: [] };
      const res = Object.assign(new EventEmitter(), {
        statusCode: answer.status,
        headers: answer.headers ?? {},
        resume: vi.fn(),
      });
      queueMicrotask(() => {
        cb(res as unknown as IncomingMessage);
        res.emit('data', Buffer.from(JSON.stringify(answer.body)));
        res.emit('end');
      });
      return Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn() }) as unknown as ClientRequest;
    }) as unknown as typeof https.get);

    installTestHostEntryUrl();
    vi.spyOn(BrowserWindow, 'fromWebContents').mockReturnValue({ isDestroyed: () => false } as never);
    vi.spyOn(ipcMain, 'handle').mockImplementation(((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    }) as unknown as typeof ipcMain.handle);

    annexClient._addConnectedSatelliteForTesting(SAT_FP);
  });

  afterEach(() => {
    annexClient.stopClient();
    annexClient.setOwnListenerPortsProvider(null);
  });

  // ── Annex client proxy methods & PATCH transport ──

  describe('group project HTTPS proxy methods', () => {
    it('requestGroupProjectUpdate sends a pinned PATCH request with JSON fields and URL-encoded project id', async () => {
      const fields = {
        name: 'Renamed Squad',
        description: 'Handles releases',
        instructions: 'Check CI first',
        metadata: { maxPerTopic: 120 },
      };
      const updated = { id: 'gp/1?v=2', ...fields };
      answers.push({ status: 200, body: updated });

      const result = await annexClient.requestGroupProjectUpdate(SAT_FP, 'gp/1?v=2', fields);

      expect(result).toEqual(updated);
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe('PATCH');
      expect(new URL(requests[0].url).pathname).toBe('/api/v1/group-projects/gp%2F1%3Fv%3D2');
      expect(requests[0].body).toEqual(fields);
      expect(requests[0].options).toMatchObject({
        pinned: true,
        headers: expect.objectContaining({ 'content-type': 'application/json' }),
      });
    });

    it('requestBulletinPostMessage sends a pinned POST request to the bulletin messages route', async () => {
      const posted = { id: 'msg_9', sender: 'user', topic: 'general', body: 'Ship it', timestamp: '2026-01-02T00:00:00.000Z' };
      answers.push({ status: 200, body: posted });

      const result = await annexClient.requestBulletinPostMessage(SAT_FP, 'gp_1', 'user', 'general', 'Ship it');

      expect(result).toEqual(posted);
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe('POST');
      expect(new URL(requests[0].url).pathname).toBe('/api/v1/group-projects/gp_1/bulletin/messages');
      expect(requests[0].body).toEqual({ sender: 'user', topic: 'general', body: 'Ship it' });
      expect(requests[0].options).toMatchObject({ pinned: true });
    });

    it('requestShoulderTap sends a pinned POST request and defaults omitted sender to "remote"', async () => {
      answers.push(
        { status: 200, body: { taskId: 'msg_1', deprecated: true } },
        { status: 200, body: { taskId: 'msg_2', deprecated: true } },
      );

      await annexClient.requestShoulderTap(SAT_FP, 'gp_1', 'agent-7', 'Ping', 'alice');
      await annexClient.requestShoulderTap(SAT_FP, 'gp_1', null, 'Broadcast');

      expect(requests).toHaveLength(2);
      expect(requests[0].method).toBe('POST');
      expect(new URL(requests[0].url).pathname).toBe('/api/v1/group-projects/gp_1/shoulder-tap');
      expect(requests[0].body).toEqual({ targetAgentId: 'agent-7', message: 'Ping', sender: 'alice' });
      expect(requests[0].options).toMatchObject({ pinned: true });

      expect(requests[1].method).toBe('POST');
      expect(new URL(requests[1].url).pathname).toBe('/api/v1/group-projects/gp_1/shoulder-tap');
      expect(requests[1].body).toEqual({ targetAgentId: null, message: 'Broadcast', sender: 'remote' });
    });

    it('rejects proxy writes when satellite is disconnected and surfaces HTTP 401/400 refusals', async () => {
      await expect(annexClient.requestGroupProjectUpdate('ff:ff:ff:ff', 'gp_1', { name: 'No' }))
        .rejects.toThrow('Satellite not connected');
      expect(requests).toHaveLength(0);

      answers.push({ status: 400, body: { error: 'no_fields_to_update' } });
      await expect(annexClient.requestGroupProjectUpdate(SAT_FP, 'gp_1', {}))
        .rejects.toThrow(/HTTP 400/);

      answers.push({ status: 401, body: { error: 'peer_not_paired', message: 'unpaired' } });
      await expect(annexClient.requestBulletinPostMessage(SAT_FP, 'gp_1', 'user', 'general', 'hello'))
        .rejects.toThrow(/HTTP 401/);
      expect(annexClient.getSatellite(SAT_FP)).toMatchObject({ needsPairing: true });
    });
  });

  // ── GP IPC handler registration, end-to-end wiring, and validation ──

  describe('annex-client-handlers GP IPC channels', () => {
    const fakeEvent = {};

    beforeEach(() => {
      registerAnnexClientHandlers();
    });

    it('registers and wires GP_GET, GP_UPDATE, GP_BULLETIN_DIGEST, GP_BULLETIN_ALL, GP_BULLETIN_POST, and GP_SHOULDER_TAP', async () => {
      const channels = [
        IPC.ANNEX_CLIENT.GP_GET,
        IPC.ANNEX_CLIENT.GP_UPDATE,
        IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST,
        IPC.ANNEX_CLIENT.GP_BULLETIN_ALL,
        IPC.ANNEX_CLIENT.GP_BULLETIN_POST,
        IPC.ANNEX_CLIENT.GP_SHOULDER_TAP,
      ];
      for (const channel of channels) {
        expect(handlers.has(channel), `expected IPC handler for ${channel}`).toBe(true);
      }

      const gp = { id: 'gp_1', name: 'Squad' };
      const updated = { id: 'gp_1', name: 'Squad v2', description: 'New' };
      const posted = { id: 'msg_10', sender: 'user', topic: 'general', body: 'Hello' };
      const tapReply = { taskId: 'msg_11', deprecated: true };
      const digest = [{ topic: 'general', messageCount: 2, newMessageCount: 1 }];
      const allMessages = [posted];

      // The bulletin reads go through the shared pinned request too (#4406), in call order.
      answers.push(
        { status: 200, body: gp },
        { status: 200, body: updated },
        { status: 200, body: digest },
        { status: 200, body: allMessages },
        { status: 200, body: posted },
        { status: 200, body: tapReply },
      );

      expect(await handlers.get(IPC.ANNEX_CLIENT.GP_GET)!(fakeEvent, SAT_FP, 'gp_1')).toEqual(gp);
      expect(await handlers.get(IPC.ANNEX_CLIENT.GP_UPDATE)!(fakeEvent, SAT_FP, 'gp_1', { name: 'Squad v2', description: 'New' })).toEqual(updated);
      expect(await handlers.get(IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST)!(fakeEvent, SAT_FP, 'gp_1', '2026-01-01T00:00:00.000Z')).toEqual(digest);
      expect(await handlers.get(IPC.ANNEX_CLIENT.GP_BULLETIN_ALL)!(fakeEvent, SAT_FP, 'gp_1', '2026-01-01T00:00:00.000Z', 25)).toEqual(allMessages);
      expect(await handlers.get(IPC.ANNEX_CLIENT.GP_BULLETIN_POST)!(fakeEvent, SAT_FP, 'gp_1', 'user', 'general', 'Hello')).toEqual(posted);
      expect(await handlers.get(IPC.ANNEX_CLIENT.GP_SHOULDER_TAP)!(fakeEvent, SAT_FP, 'gp_1', 'agent-1', 'Ping', 'alice')).toEqual(tapReply);

      expect(requests.map((r) => [r.method, `${new URL(r.url).pathname}${new URL(r.url).search}`])).toEqual([
        ['GET', '/api/v1/group-projects/gp_1'],
        ['PATCH', '/api/v1/group-projects/gp_1'],
        ['GET', '/api/v1/group-projects/gp_1/bulletin/digest?since=2026-01-01T00%3A00%3A00.000Z'],
        ['GET', '/api/v1/group-projects/gp_1/bulletin/messages?since=2026-01-01T00%3A00%3A00.000Z&limit=25'],
        ['POST', '/api/v1/group-projects/gp_1/bulletin/messages'],
        ['POST', '/api/v1/group-projects/gp_1/shoulder-tap'],
      ]);
      expect(getRequests).toHaveLength(0);
    });

    it('rejects invalid GP IPC arguments before issuing any outbound HTTPS request', () => {
      expect(() => handlers.get(IPC.ANNEX_CLIENT.GP_GET)!(fakeEvent, 123, 'gp_1')).toThrow(/must be a string/);
      expect(() => handlers.get(IPC.ANNEX_CLIENT.GP_UPDATE)!(fakeEvent, SAT_FP, 'gp_1', 'not-an-object')).toThrow(/must be an object/);
      expect(() => handlers.get(IPC.ANNEX_CLIENT.GP_BULLETIN_ALL)!(fakeEvent, SAT_FP, 'gp_1', undefined, 'not-a-number')).toThrow(/must be a number/);
      expect(() => handlers.get(IPC.ANNEX_CLIENT.GP_BULLETIN_POST)!(fakeEvent, SAT_FP, 'gp_1', 'user', 'general', null)).toThrow(/must be a string/);
      expect(() => handlers.get(IPC.ANNEX_CLIENT.GP_SHOULDER_TAP)!(fakeEvent, SAT_FP, 'gp_1', 'agent-1', 42)).toThrow(/must be a string/);
      expect(requests).toHaveLength(0);
      expect(getRequests).toHaveLength(0);
    });
  });

  // ── Agent lifecycle event forwarding to renderer windows ──

  describe('agent lifecycle event forwarding', () => {
    it.each([
      ['agent:woken', { agentId: 'durable_1', source: 'annex-v2' }],
      ['agent:spawned', { id: 'quick_1', kind: 'quick', projectId: 'proj_1' }],
      ['agent:completed', { id: 'quick_1', exitCode: 0 }],
    ] as const)('forwards %s from a connected satellite to renderer windows via SATELLITE_EVENT', (eventType, payload) => {
      annexClient._receiveSatelliteMessageForTesting(SAT_FP, { type: eventType, payload });

      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX_CLIENT.SATELLITE_EVENT, {
        satelliteId: SAT_FP,
        type: eventType,
        payload,
      });
    });

    it('does not forward lifecycle events for a disconnected or unknown satellite', () => {
      annexClient._receiveSatelliteMessageForTesting('ff:ff:ff:ff', {
        type: 'agent:woken',
        payload: { agentId: 'durable_1', source: 'annex-v2' },
      });
      expect(broadcastToAllWindows).not.toHaveBeenCalled();

      annexClient._receiveSatelliteDisconnectForTesting(SAT_FP);
      vi.mocked(broadcastToAllWindows).mockClear();

      for (const type of ['agent:woken', 'agent:spawned', 'agent:completed'] as const) {
        annexClient._receiveSatelliteMessageForTesting(SAT_FP, { type, payload: { id: 'a1' } });
      }

      const forwarded = vi.mocked(broadcastToAllWindows).mock.calls.filter(
        ([channel]) => channel === IPC.ANNEX_CLIENT.SATELLITE_EVENT,
      );
      expect(forwarded).toEqual([]);
    });
  });
});
