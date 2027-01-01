/**
 * Annex server pinned peer identity: TLS client certificate pinning, pairing
 * lifetimes, revocation, brute-force lockouts, and network channel/member
 * authentication. Split from annex-server.test.ts (#4519), whose mocks it shares.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  mobileHandoffReadFixture,
  mockBonjour,
  mockBroadcastToAllWindows,
  suiteTls,
} from './__fixtures__/annex-server-parent-mocks';
import { app } from 'electron';
import { EventEmitter } from 'events';
import http from 'http';
import https, { createServer as createHttpsServer } from 'https';
vi.mock('https', async (original) => {
  const actual = await original<typeof import('https')>();
  return { ...actual, createServer: vi.fn(actual.createServer) };
});
import forgeLib from 'node-forge';
import net from 'net';
import fs from 'fs';
import * as fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import * as nodeCrypto from 'crypto';
import * as tlsLib from 'tls';
import * as annexServer from './annex-server';
import * as annexControl from './annex-control';
import { appLog } from './log-service';
import * as annexSettings from './annex-settings';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as networkChannel from './annex-network-channel';
import * as annexPeers from './annex-peers';
import * as projectStore from './project-store';
import * as baseDir from './base-dir';
import * as agentConfigModule from './agent-config';
import * as ptyManagerModule from './pty-manager';
import * as agentSystem from './agent-system';
import * as permissionQueue from './annex-permission-queue';
import * as gitService from './git-service';
import * as mobileAgents from './mobile-agents';
import * as mobileDispatcherHelpers from './mobile-dispatcher-helpers';
import * as pluginStorage from './plugin-storage';
import * as chatTranscript from './agent-runtime/chat-transcript';
import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { readRemoteAgentDetails } from './remote-agent-details';
import { runMobileHandoff } from './mobile-handoffs';
import * as relationshipSources from './connection-sources';
import { bindingManager as relationshipBindings } from './clubhouse-mcp/binding-manager';
import { getConnectionDirection as relationshipDirection, linkCardDirections as relationshipLinks } from './connection-grants-store';
import { resetAllSettingsStoresForTests } from './settings-store';
import { localToolsFromAllow } from '../../shared/connection-grants';
import type { RelationshipAdmission, RelationshipView } from '../../shared/remote-relationships';
import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

const { suiteCredentials, request } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});
suiteTls.credentials = suiteCredentials;

/** A positive, minimally encoded certificate serial (first byte 0x01 to 0x7f). See #2992. */
function positiveSerial(): string {
  const bytes = forgeLib.random.getBytesSync(16);
  return forgeLib.util.bytesToHex(String.fromCharCode((bytes.charCodeAt(0) & 0x7f) || 0x01) + bytes.slice(1));
}

/** Real route/model/host adapter and temporary settings writer; no real project or live relationships. */
async function temporaryRelationshipHost() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-relationships-'));
  const project = { id: 'relationship-project', name: 'Fixture project', path: path.join(root, 'project'), icon: '' };
  const configs = [{ id: 'relationship-a', name: 'One', kind: 'durable' }, { id: 'relationship-b', name: 'Two', kind: 'durable', parentAgentId: 'relationship-a' }];
  const getPath = app.getPath.bind(app);
  const appPath = vi.spyOn(app, 'getPath').mockImplementation(name => name === 'userData' ? root : getPath(name));
  const base = vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(root);
  await fsp.mkdir(path.join(project.path, '.clubhouse'), { recursive: true });
  await fsp.writeFile(path.join(root, 'projects.json'), JSON.stringify({ version: 1, projects: [project] }));
  await fsp.writeFile(path.join(project.path, '.clubhouse', 'agents.json'), JSON.stringify({ agents: configs }));
  vi.mocked(projectStore.list).mockReturnValue([project] as never);
  vi.mocked(agentConfigModule.listDurable).mockReturnValue(configs as never);
  vi.mocked(agentConfigModule.peekDurableConfigsChecked).mockResolvedValue({ readable: true, agents: configs } as never);
  vi.mocked(relationshipBindings.getBindingsForAgent).mockReturnValue([]);
  vi.mocked(relationshipBindings.getVersion).mockReturnValue(0);
  resetAllSettingsStoresForTests();
  const from = { agentId: configs[0].id }, to = { agentId: configs[1].id };
  const sources = vi.spyOn(relationshipSources, 'listConnectionSources').mockImplementation(async () => {
    const held = relationshipDirection(from, to);
    return { unreadable: [], pairs: [{ agentId: from.agentId, targetId: to.agentId, bound: true, sources: [
      ...(held?.cardLink ? [{ kind: 'card_link' as const, sourceId: 'connections-card' }] : []),
      ...(held?.link ? [{ kind: 'user_link' as const, sourceId: 'user-links' }] : []),
      { kind: 'helper', sourceId: 'helpers' },
    ] }] };
  });
  await relationshipLinks([{ from, to, ...localToolsFromAllow(['get_status']) }]);
  return { root, project, selection: { projectId: project.id, agentId: from.agentId }, from, to,
    saved: () => fs.readFileSync(path.join(root, 'connection-grants.json'), 'utf8'),
    async close() { annexServer.stop(); resetAllSettingsStoresForTests(); sources.mockRestore(); base.mockRestore(); appPath.mockRestore(); await fsp.rm(root, { recursive: true, force: true }); },
  };
}

describe('annex-server', () => {
  // The app always has userData. The electron mock's folder is never created: in
  // annex-server.test.ts, these cases ran after ones that made it.
  beforeAll(() => { fs.mkdirSync(app.getPath('userData'), { recursive: true }); });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  describe('pinned peer identity', () => {
    type Credentials = { cert: string; key: string };
    type Device = Credentials & { publicKey: string; privateKey: nodeCrypto.KeyObject; fingerprint: string; der: Buffer; certFingerprint: string };
    type Answer = { status: number; body: any };
    type AnnexPeerShape = import('../../shared/types').AnnexPeer;

    let actualTls: typeof import('./annex-tls');
    let actualIdentity: typeof import('./annex-identity');
    let serverCredentials: Credentials;
    const peers = new Map<string, AnnexPeerShape>();

    /** A self-signed certificate (native RSA key, signed with forge). */
    function certificateFor(cn: string, validity: { notBefore?: Date; notAfter?: Date } = {}): Credentials {
      const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const cert = forgeLib.pki.createCertificate();
      cert.publicKey = forgeLib.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }) as string);
      cert.serialNumber = positiveSerial();
      cert.validity.notBefore = validity.notBefore ?? new Date(Date.now() - 60_000);
      cert.validity.notAfter = validity.notAfter ?? new Date(Date.now() + 86_400_000);
      cert.setSubject([{ name: 'commonName', value: cn }]);
      cert.setIssuer(cert.subject.attributes);
      const keyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
      cert.sign(forgeLib.pki.privateKeyFromPem(keyPem), forgeLib.md.sha256.create());
      return { cert: forgeLib.pki.certificateToPem(cert), key: keyPem };
    }

    /** A phone or computer: an Ed25519 identity and a client certificate named for it. */
    function device(validity?: { notBefore?: Date; notAfter?: Date }, identity?: Pick<Device, 'publicKey' | 'privateKey' | 'fingerprint'>): Device {
      const ed = identity ?? (() => {
        const pair = nodeCrypto.generateKeyPairSync('ed25519');
        const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        return { publicKey, privateKey: pair.privateKey, fingerprint: actualIdentity.computeFingerprint(publicKey) };
      })();
      const credentials = certificateFor(ed.fingerprint, validity);
      const x509 = new nodeCrypto.X509Certificate(credentials.cert);
      return { ...ed, ...credentials, der: x509.raw, certFingerprint: x509.fingerprint256 };
    }

    function binding(owner: Device, der: Buffer): string {
      const message = Buffer.concat([Buffer.from('annex-cert-binding/v1'), nodeCrypto.createHash('sha256').update(der).digest()]);
      return nodeCrypto.sign(null, message, owner.privateKey).toString('base64');
    }

    function pinned(d: Device, extra: Partial<AnnexPeerShape> = {}): AnnexPeerShape {
      return { fingerprint: d.fingerprint, publicKey: d.publicKey, alias: 'Paired', icon: 'phone', color: 'blue', pairedAt: '2026-01-01T00:00:00.000Z',
        lastSeen: '2026-01-01T00:00:00.000Z', role: 'controller', tlsCertificateFingerprint: d.certFingerprint, ...extra };
    }

    function call(method: string, route: string, client: Credentials | null, body?: object): Promise<Answer> {
      return new Promise((resolve, reject) => {
        const raw = body ? JSON.stringify(body) : undefined;
        const req = https.request({ host: '127.0.0.1', port: annexServer.getStatus().port, path: route, method, ...(client ?? {}),
          // Loopback test server with a throwaway self-signed certificate.
          rejectUnauthorized: false, agent: false,
          headers: { 'Content-Type': 'application/json', ...(raw && { 'Content-Length': String(Buffer.byteLength(raw)) }) } }, (res) => {
          let data = ''; res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => { let parsed: unknown = data; try { parsed = JSON.parse(data); } catch { /* not JSON */ } resolve({ status: res.statusCode!, body: parsed }); });
        });
        req.on('error', reject);
        if (raw) req.write(raw);
        req.end();
      });
    }

    function pair(d: Device, extra: Record<string, unknown> = {}, pin = annexServer.getStatus().pin): Promise<Answer> {
      return call('POST', '/pair', d, { pin, publicKey: d.publicKey, alias: 'Phone', icon: 'phone', color: 'blue', ...extra });
    }

    /**
     * Sends a WebSocket upgrade over a raw socket (this suite stubs `ws`, so an accepted upgrade
     * writes nothing back). Resolves with the refusal's status and JSON body, or with the
     * server-side socket it accepted.
     */
    function upgrade(client: Credentials | null, secure = true): Promise<{ accepted?: { close: (...args: unknown[]) => void }; status?: number; body?: any }> {
      return new Promise((resolve, reject) => {
        const wss = annexServer._testing.wss!;
        const before = new Set(wss.clients);
        const port = annexServer.getStatus().port;
        const socket = secure
          ? tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...(client ?? {}) })
          : net.connect({ host: '127.0.0.1', port });
        let data = '';
        socket.once(secure ? 'secureConnect' : 'connect', () => {
          socket.write([
            'GET /ws HTTP/1.1', 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
          ].join('\r\n'));
          // An accepted upgrade writes nothing back here: once the server has had the request, see what it added.
          setTimeout(() => {
            if (data) return;
            const accepted = [...wss.clients].find((c) => !before.has(c)) as unknown as { close: (...args: unknown[]) => void } | undefined;
            socket.destroy();
            resolve({ accepted });
          }, 300);
        });
        socket.on('data', (chunk) => { data += chunk; });
        socket.on('error', reject);
        socket.on('close', () => {
          if (!data) return;
          const [head, body] = data.split('\r\n\r\n');
          resolve({ status: Number(head.split(' ')[1]), body: JSON.parse(body) });
        });
      });
    }

    async function startServer(): Promise<void> {
      annexServer.start();
      await vi.waitFor(() => expect(annexServer.getStatus().port).toBeGreaterThan(0));
    }

    beforeEach(async () => {
      actualTls = await vi.importActual<typeof import('./annex-tls')>('./annex-tls');
      actualIdentity = await vi.importActual<typeof import('./annex-identity')>('./annex-identity');
      serverCredentials ??= certificateFor('annex-test-server');
      vi.mocked(annexTls.createTlsServerOptions).mockReturnValue({ ...serverCredentials, requestCert: true, rejectUnauthorized: false });
      vi.mocked(annexTls.extractPeerFingerprint).mockImplementation(actualTls.extractPeerFingerprint);
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockImplementation(actualTls.extractPeerCertificateFingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockImplementation(actualTls.extractPeerCertificateDer);
      vi.mocked(annexTls.verifyCertBinding).mockImplementation(actualTls.verifyCertBinding);
      vi.mocked(annexTls.getCertificateFingerprint).mockReturnValue(new nodeCrypto.X509Certificate(serverCredentials.cert).fingerprint256);
      vi.mocked(annexIdentity.computeFingerprint).mockImplementation(actualIdentity.computeFingerprint);
      peers.clear();
      vi.mocked(annexPeers.addPeer).mockImplementation((peer) => { peers.set(peer.fingerprint, { ...peer }); });
      vi.mocked(annexPeers.getPeer).mockImplementation((fp) => peers.get(fp));
      vi.mocked(annexPeers.removePeer).mockImplementation((fp) => peers.delete(fp));
      vi.mocked(annexPeers.listPeers).mockImplementation(() => [...peers.values()]);
      vi.mocked(annexPeers.recordFailedAttempt).mockClear();
    });

    afterEach(() => {
      annexServer._testing.setPinReusable(false);
      vi.restoreAllMocks();
    });

    it.each([
      ['session', 'session'], ['session', 'persistent'], ['persistent', 'session'], ['persistent', 'persistent'],
    ] as const)('#3999 refuses original %s → %s same-pin renewal after actual stage sync before relationship publication', async (initialMode, nextMode) => {
      const fixture = await temporaryRelationshipHost();
      let injected: ReturnType<typeof vi.spyOn> | undefined;
      try {
        await startServer(); const phone = device();
        expect((await pair(phone, { pairingMode: initialMode })).status).toBe(200);
        const original = annexServer.sessionOnlyPeers().find(p => p.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
        const read = await call('GET', `/api/v1/relationships/view?${new URLSearchParams(fixture.selection)}`, phone);
        expect(read.status).toBe(200);
        const view = read.body as RelationshipView;
        const admitted = await call('POST', '/api/v1/relationships/admission', phone, { selection: fixture.selection, readToken: view.readToken,
          action: { kind: 'set-tools', fromId: fixture.from.agentId, toId: fixture.to.agentId, allow: ['get_status', 'send_message'] } });
        expect(admitted.status).toBe(200); const before = fixture.saved(); let renewals = 0;
        const open = fs.promises.open.bind(fs.promises);
        injected = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
          const handle = await open(...args), sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
            await sync(); annexServer.regeneratePin();
            expect((await pair(phone, { pairingMode: nextMode })).status).toBe(200);
            const replacement = annexServer.sessionOnlyPeers().find(p => p.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
            // Equal scalar trust must not adopt a new effective registration at the final write.
            replacement.pairedAt = original.pairedAt;
            expect(replacement).toMatchObject({ fingerprint: original.fingerprint, publicKey: original.publicKey,
              tlsCertificateFingerprint: original.tlsCertificateFingerprint, pairedAt: original.pairedAt, role: original.role });
            renewals++;
          });
          return handle;
        });
        expect(await call('POST', '/api/v1/relationships/operations', phone, { admission: admitted.body })).toMatchObject({ status: 403, body: { error: 'relationship_authorization_revoked' } });
        expect(renewals).toBe(1); expect(fixture.saved()).toBe(before);
        expect(relationshipDirection(fixture.from, fixture.to)?.disabledTools).toEqual(localToolsFromAllow(['get_status']).disabledTools);
        // A fresh pairing cannot use the original owner's read or receipt, even with identical graph bytes.
        expect((await call('POST', '/api/v1/relationships/admission', phone, { selection: fixture.selection, readToken: view.readToken,
          action: { kind: 'set-tools', fromId: fixture.from.agentId, toId: fixture.to.agentId, allow: ['get_status'] } })).status).toBe(403);
        const intent = admitted.body as RelationshipAdmission;
        const query = new URLSearchParams({ version: '1', epoch: intent.epoch, expiresAt: String(intent.expiresAt), token: intent.token });
        expect((await call('GET', `/api/v1/relationships/operations/${intent.id}?${query}`, phone)).status).toBe(403);
      } finally { injected?.mockRestore(); await fixture.close(); }
    });

    it.each([{ scope: 'root', receipt: false }, { scope: 'agent', receipt: false }, { scope: 'root', receipt: true }, { scope: 'agent', receipt: true }])('#4001 $scope refuses a same-pin session pairing replacement during final discovery (receipt=$receipt)', async ({ scope, receipt }) => {
      const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-session-git-'));
      try {
        await startServer();
        const phone = device();
        expect((await pair(phone, { pairingMode: 'session' })).status).toBe(200);
        const original = annexServer.sessionOnlyPeers().find((p) => p.fingerprint === phone.fingerprint)!;
        original.pairedAt = '2026-01-01T00:00:00.000Z';
        expect(peers.has(phone.fingerprint)).toBe(false);
        const project = { id: 'session-git', name: 'Session Git', path: folder, icon: '' };
        let replaceOnDiscovery = false;
        let replacements = 0;
        vi.mocked(projectStore.list).mockImplementation(async () => {
          if (replaceOnDiscovery) {
            replaceOnDiscovery = false;
            expect((await pair(phone, { pairingMode: 'session' })).status).toBe(200);
            replacements++;
            const replacement = annexServer.sessionOnlyPeers().find((p) => p.fingerprint === phone.fingerprint)!;
            expect(replacement).not.toBe(original);
            expect(replacement).toMatchObject({ fingerprint: original.fingerprint, publicKey: original.publicKey,
              tlsCertificateFingerprint: original.tlsCertificateFingerprint, role: original.role });
            expect(replacement.pairedAt).not.toBe(original.pairedAt);
          }
          return [project];
        });
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'selected', worktreePath: folder }] as any);
        vi.spyOn(gitService, 'listWorktrees').mockResolvedValue([{ path: folder }] as any);
        let beforeEffects = 0;
        let effects = 0;
        vi.spyOn(gitService, 'push').mockImplementationOnce(async (_cwd, beforeEffect?: () => Promise<void>) => {
          if (typeof beforeEffect !== 'function') {
            throw new Error('Expected gitService.push to receive beforeEffect');
          }
          beforeEffects++;
          replaceOnDiscovery = true;
          await beforeEffect();
          effects++;
          return { ok: true, message: '' };
        });
        const capabilities = receipt ? await call('GET', '/api/v1/operations/capabilities', phone) : null;
        const body = { ...(scope === 'agent' ? { agentId: 'selected', expectedWorktreePath: folder } : {}),
          ...(receipt && { _operationReceipt: { version: 1, epoch: capabilities!.body.epoch, intentId: '00000000-0000-4000-8000-000000000001' } }) };
        expect(await call('POST', `/api/v1/projects/${project.id}/git/push`, phone, body)).toMatchObject(receipt
          ? { status: 403, body: { error: 'authorization_revoked' } }
          : { status: 500, body: { error: 'git_authorization_changed' } });
        expect(beforeEffects).toBe(1);
        expect(replacements).toBe(1);
        expect(effects).toBe(0);
      } finally { await fsp.rm(folder, { recursive: true, force: true }); }
    });

    describe('PHONE14 original human handoff authority', () => {
      it.each(['session', 'saved'] as const)('keeps original %s phone authority for expanded Details and refuses sibling reads', async mode => {
        annexServer.stop(); await startServer();
        const phone = device(), saved = mode === 'saved';
        expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
        const effective = () => annexServer.sessionOnlyPeers().find(peer => peer.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
        const original = effective(), route = '/api/v1/agents/selected/details';
        const body = { version: 1, agentId: 'selected', readOnly: true, marker: 'EXACT_DESKTOP_DETAILS' };
        vi.mocked(readRemoteAgentDetails).mockResolvedValueOnce({ status: 200, body } as never);
        expect(await call('GET', route, phone)).toMatchObject({ status: 200, body });
        for (const sibling of ['/api/v1/agents/selected/settings-details', '/api/v1/agents/selected/changes?scope=branch', '/api/v1/dispatcher/details']) {
          expect((await call('GET', sibling, phone)).status).toBe(403);
        }
        let release!: () => void, entered!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; }), admitted = new Promise<void>(resolve => { entered = resolve; });
        vi.mocked(readRemoteAgentDetails).mockImplementationOnce(async () => { entered(); await held; return { status: 200, body } as never; });
        const pending = call('GET', route, phone);
        try {
          await admitted; annexServer.regeneratePin();
          expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
          effective().pairedAt = original.pairedAt;
          release(); const retired = await pending;
          expect(retired).toMatchObject({ status: 403, body: { error: 'settings_read_refused' } });
          expect(JSON.stringify(retired.body)).not.toContain('EXACT_DESKTOP_DETAILS');
        } finally { release(); await pending; }
      });
      it.each(['session', 'saved'] as const)('retires equal-scalar %s renewal during a handoff read', async mode => {
        annexServer.stop(); await startServer();
        const phone = device(), saved = mode === 'saved';
        expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
        const effective = () => annexServer.sessionOnlyPeers().find(peer => peer.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
        const original = effective();
        vi.mocked(projectStore.list).mockResolvedValue([{ id: 'p', name: 'P', path: '/test/project' }] as never);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'sleeping', name: 'Sleeping', createdAt: '2026-01-01' }] as never);
        let release!: () => void, entered!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; }), admitted = new Promise<void>(resolve => { entered = resolve; });
        mobileHandoffReadFixture.list.mockImplementationOnce(async (_agent, _project, _query, current) => {
          entered(); await held; current(); return { revision: 'a'.repeat(64), handoffs: [{ private: 'never published' }] };
        });
        const pending = call('GET', '/api/v1/mobile/agents/sleeping/handoffs', phone);
        try {
          await admitted; annexServer.regeneratePin();
          expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
          effective().pairedAt = original.pairedAt;
          release(); expect(await pending).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
        } finally { release(); await pending; }
      });
      it.each(['session', 'saved'] as const)('retires equal-scalar %s renewal across receiving-helper preparation', async mode => {
        annexServer.stop(); await startServer();
        const phone = device(), saved = mode === 'saved';
        expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
        const effective = () => annexServer.sessionOnlyPeers().find(peer => peer.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
        const original = effective();
        const capabilities = await call('GET', '/api/v1/mobile/capabilities', phone);
        let entered!: () => void, release!: () => void, effects = 0;
        const admitted = new Promise<void>(resolve => { entered = resolve; });
        const held = new Promise<void>(resolve => { release = resolve; });
        vi.mocked(runMobileHandoff).mockImplementationOnce(async (_command, current) => {
          entered(); await held; current(); effects++;
          return { content: [{ type: 'text', text: '{}' }] };
        });
        const command = { version: 1, epoch: capabilities.body.epoch, commandId: `phone14-${mode}`, type: 'handoff.respond',
          agentId: 'sleeping-dispatcher', id: '17551191-93a4-4c8b-82d2-22629701d891', accept: true, target_agent: 'new_helper' };
        const pending = call('POST', '/api/v1/mobile/commands', phone, command);
        try {
          await admitted;
          annexServer.regeneratePin();
          expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
          effective().pairedAt = original.pairedAt; // Identical scalar trust is still a new human lifetime.
          release();
          const response = await pending;
          expect(response.status).toBe(403); expect(effects).toBe(0);
          expect(response.body.status).not.toBe('completed');
          const replay = await call('POST', '/api/v1/mobile/commands', phone, command);
          expect(replay.body.status).not.toBe('completed');
          expect(effects).toBe(0);
        } finally { release(); await pending; }
      });
    });

    describe('PHONE11 original human pairing lifetime', () => {
      // Real TLS/pairing/body/command routes and strict primary registry; no runtime is created.
      it.each(['body', 'provider'] as const)('keeps unchanged and cosmetic alias authority across %s preparation', async phase => {
        for (const mode of ['unchanged', 'alias'] as const) await pairingLifetimeCase(phase, mode);
      });
      it.each([
        ['body', 'session'], ['body', 'saved'], ['body', 'shadow'],
        ['provider', 'session'], ['provider', 'saved'], ['provider', 'shadow'],
      ] as const)('retires equal-scalar %s admission after %s renewal or shadow loss', pairingLifetimeCase);

      it.each(['session', 'saved', 'shadow', 'unchanged', 'alias'] as const)('isolates completed receipt and same-ID replay across %s authority', mode => pairingLifetimeCase('completed', mode));

      async function pairingLifetimeCase(phase: 'body' | 'provider' | 'completed', mode: 'unchanged' | 'alias' | 'session' | 'saved' | 'shadow') {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'phone11-pairing-'));
        let finishBody: (() => void) | undefined, finishProvider: (() => void) | undefined;
        try {
          const repoKeys = await import('./project-repo-keys'); vi.spyOn(repoKeys, 'cachedRepoKeys').mockReturnValue({});
          // The two cosmetic controls share a test but each gets its own server/pairing/registry.
          annexServer.stop();
          await startServer();
          const phone = device(), saved = mode === 'saved';
          expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
          const effective = () => annexServer.sessionOnlyPeers().find(peer => peer.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
          const original = effective(), originalTrust = annexPeers.trustOf(original);
          if (mode === 'shadow') peers.set(phone.fingerprint, { ...original });
          const project = { id: 'phone11-lifetime', name: 'Fixture', path: folder };
          vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(folder);
          fs.writeFileSync(path.join(folder, 'projects.json'), JSON.stringify([project]));
          vi.mocked(projectStore.list).mockResolvedValue([project]);
          vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({ id: 'claude-code', getCapabilities: () => ({ permissions: true }) } as never);
          const access = await import('./free-agent-settings'); vi.spyOn(access, 'getDefaultAccess').mockReturnValue('ask');
          let creates = 0;
          vi.mocked(agentSystem.spawnAgent).mockImplementationOnce(async params => {
            // A provider's async preparation happens before the existing final runtime fence.
            if (phase === 'provider') await new Promise<void>(resolve => { finishProvider = resolve; });
            params.beforeCreate?.(); creates++;
          });
          const capabilities = await call('GET', '/api/v1/mobile/capabilities', phone);
          const epoch = capabilities.body.epoch, commandId = `phone11-${phase}-${mode}`;
          const input = { version: 1, epoch, commandId, type: 'agent.spawn', contractVersion: 2, projectId: project.id, prompt: 'Synthetic pairing fixture', access: 'ask' };
          let answer: Promise<Answer>, terminal: Answer | undefined;
          if (phase === 'body') {
            const server = vi.mocked(createHttpsServer).mock.results.at(-1)!.value as https.Server;
            let admitted!: () => void;
            const bodyAdmitted = new Promise<void>(resolve => { admitted = resolve; });
            // Registered after the real handler: it has reached its capped-body await.
            server.once('request', admitted);
            answer = new Promise<Answer>((resolve, reject) => {
              const raw = JSON.stringify(input);
              const req = https.request({ host: '127.0.0.1', port: annexServer.getStatus().port, path: '/api/v1/mobile/commands', method: 'POST',
                cert: phone.cert, key: phone.key, rejectUnauthorized: false, agent: false,
                headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(raw)) } }, res => {
                let body = ''; res.on('data', chunk => { body += chunk; });
                res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(body) }));
              });
              req.on('error', reject); req.write(raw.slice(0, 1));
              finishBody = () => { finishBody = undefined; req.end(raw.slice(1)); };
            });
            await bodyAdmitted;
          } else {
            answer = call('POST', '/api/v1/mobile/commands', phone, input);
            if (phase === 'provider') await vi.waitFor(() => expect(finishProvider).toBeTypeOf('function'));
            else terminal = await answer;
          }
          if (mode === 'alias') original.alias = 'Cosmetic label only';
          else if (mode === 'session' || mode === 'saved') {
            annexServer.regeneratePin();
            expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
            expect(effective()).not.toBe(original);
            // Deliberately reproduce a renewal that is invisible to scalar comparisons.
            effective().pairedAt = original.pairedAt;
          } else if (mode === 'shadow') annexServer.disconnectPeer(phone.fingerprint);
          expect(annexPeers.trustOf(effective())).toEqual(originalTrust);
          finishBody?.(); finishProvider?.();
          const result = terminal ?? await answer;
          const retired = mode !== 'unchanged' && mode !== 'alias';
          expect(creates).toBe(phase === 'completed' || !retired ? 1 : 0);
          if (creates) expect(result.body.status).toBe('completed');
          else expect(result.body.status).not.toBe('completed');
          const receipt = await call('GET', `/api/v1/mobile/command-receipt?epoch=${epoch}&commandId=${commandId}`, phone);
          if (!retired) expect(receipt.body).toMatchObject({ status: 'completed', commandId });
          else expect(receipt.body.error?.code).toBe('receipt_unknown');
          expect(receipt.body).not.toHaveProperty('result');
          if (retired) {
            const replay = await call('POST', '/api/v1/mobile/commands', phone, input);
            expect(replay.body.error?.code).toBe('command_scope_changed');
            expect(creates).toBe(phase === 'completed' ? 1 : 0);
          }
        } finally {
          finishBody?.(); finishProvider?.();
          annexServer.stop(); await fsp.rm(folder, { recursive: true, force: true });
        }
      }
    });

    it('refuses controller chat and sessions for a session-only phone fingerprint (#3474)', async () => {
      await startServer();
      const phone = device();
      expect((await pair(phone, { pairingMode: 'session' })).status).toBe(200);
      expect(annexServer.sessionOnlyPeers().some((peer) => peer.fingerprint === phone.fingerprint)).toBe(true);
      for (const route of ['/api/v1/network/dispatcher/controller/chat', '/api/v1/network/dispatcher/controller/chat/sessions']) {
        expect((await call('GET', route, phone)).status).toBe(403);
      }
    });

    it.each([
      { role: 'member' as const, networkPending: true },
      { role: 'controller' as const, networkPending: false },
    ])('refuses controller chat for a pinned desktop with role=$role pending=$networkPending (#3474)', async (extra) => {
      const desktop = device();
      peers.set(desktop.fingerprint, pinned(desktop, { ...extra, kind: 'desktop' }));
      await startServer();
      for (const route of ['/api/v1/network/dispatcher/controller/chat', '/api/v1/network/dispatcher/controller/chat/sessions']) {
        expect((await call('GET', route, desktop)).status).toBe(403);
      }
    });

    it('cuts accepted sockets, including unfinished TLS and upgrades, when switching to loopback only', async () => {
      const servers: net.Server[] = [];
      const accepted: net.Socket[] = [];
      const clients: net.Socket[] = [];
      const originalListen = net.Server.prototype.listen;
      vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        servers.push(this);
        this.on('connection', (socket) => accepted.push(socket));
        return Reflect.apply(originalListen, this, args);
      });
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      try {
        await startServer();
        await vi.waitFor(() => expect(annexServer.getStatus().pairingPort).toBeGreaterThan(0));
        const { port, pairingPort } = annexServer.getStatus();
        vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: port, pairingPort });
        const pendingTls = net.connect({ host: '127.0.0.1', port });
        const upgrade = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...phone });
        const hint = net.connect({ host: '127.0.0.1', port: pairingPort });
        clients.push(pendingTls, upgrade, hint);
        const errors: Error[] = [];
        for (const socket of clients) socket.on('error', (err) => errors.push(err));
        await Promise.all([
          new Promise<void>((resolve) => pendingTls.once('connect', resolve)),
          new Promise<void>((resolve) => upgrade.once('secureConnect', resolve)),
          new Promise<void>((resolve) => hint.once('connect', resolve)),
        ]);
        upgrade.write(['GET /ws HTTP/1.1', 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
          'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', ''].join('\r\n'));
        hint.write('GET /api/v1/identity HTTP/1.1\r\nHost: 127.0.0.1\r\n');
        await vi.waitFor(() => expect(accepted).toHaveLength(3));
        expect(errors).toEqual([]);

        vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly: true });
        annexServer.stop();
        annexServer.start();
        await vi.waitFor(() => expect(annexServer.getStatus().pairingPort).toBe(pairingPort));
        await vi.waitFor(() => expect(clients.every((socket) => socket.destroyed)).toBe(true));
        expect(accepted.every((socket) => socket.destroyed)).toBe(true);
        for (const server of servers.slice(-2)) {
          expect(server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
        }
        expect(annexServer.getStatus()).toMatchObject({ port, pairingPort, advertising: false });
        const publishes = mockBonjour.publish.mock.calls.length;
        annexServer.republishAdvertisement();
        expect(mockBonjour.publish).toHaveBeenCalledTimes(publishes);
        expect(await call('GET', '/api/v1/identity', phone)).toMatchObject({ status: 200 });
        expect(peers.get(phone.fingerprint)).toEqual(pinned(phone));
      } finally {
        for (const socket of clients) socket.destroy();
      }
    });

    it('pairs over TLS, pins the client certificate, and answers with the fields phones read', async () => {
      await startServer();
      const phone = device();
      const pin = annexServer.getStatus().pin;
      const res = await pair(phone);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['alias', 'color', 'fingerprint', 'icon', 'mobileProtocolVersion', 'pairingMode', 'publicKey', 'tlsCertificateFingerprint', 'token']);
      expect(res.body).toMatchObject({ mobileProtocolVersion: 1, pairingMode: 'persistent', fingerprint: 'AA:BB:CC:DD', publicKey: 'fake-public-key',
        tlsCertificateFingerprint: new nodeCrypto.X509Certificate(serverCredentials.cert).fingerprint256 });
      expect(peers.get(phone.fingerprint)).toMatchObject({ role: 'controller', alias: 'Phone', tlsCertificateFingerprint: phone.certFingerprint });
      // One use: Settings now shows a new PIN.
      expect(annexServer.getStatus().pin).not.toBe(pin);
      // The main-port identity a phone checks on every connection is unchanged.
      expect(await call('GET', '/api/v1/identity', phone)).toEqual({ status: 200,
        body: { alias: 'Test Machine', icon: 'computer', color: 'indigo', fingerprint: 'AA:BB:CC:DD', publicKey: 'fake-public-key' } });
    });

    it('answers a wrong PIN with 409, and an expired or replaced one with 410, each with a plain message', async () => {
      await startServer();
      const phone = device();
      const pin = annexServer.getStatus().pin;
      const wrong = pin === '000000' ? '111111' : '000000';
      expect(await pair(phone, {}, wrong)).toEqual({ status: 409, body: { error: 'invalid_pin', message: expect.stringMatching(/doesn't match/) } });
      expect((await pair(phone, {}, 'éééééé')).status).toBe(409);
      // Every attempt is counted as it starts.
      expect(annexPeers.recordFailedAttempt).toHaveBeenCalledTimes(2);

      annexServer.regeneratePin();
      expect(await pair(phone, {}, pin)).toEqual({ status: 410, body: { error: 'pin_expired', message: expect.stringMatching(/expired/) } });

      const current = annexServer.getStatus().pin;
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + annexServer._testing.PIN_TTL_MS + 1);
      expect((await pair(phone, {}, current)).body.error).toBe('pin_expired');
      expect(peers.size).toBe(0);
    });

    describe('per-address attempts with the real counter', () => {
      beforeEach(async () => {
        const actualPeers = await vi.importActual<typeof import('./annex-peers')>('./annex-peers');
        actualPeers.resetForTests();
        vi.mocked(annexPeers.checkBruteForce).mockImplementation(actualPeers.checkBruteForce);
        vi.mocked(annexPeers.recordFailedAttempt).mockImplementation(actualPeers.recordFailedAttempt);
        vi.mocked(annexPeers.recordSuccessfulAttempt).mockImplementation(actualPeers.recordSuccessfulAttempt);
        vi.mocked(annexPeers.forgiveFailedAttempt).mockImplementation(actualPeers.forgiveFailedAttempt);
      });

      afterEach(async () => {
        (await vi.importActual<typeof import('./annex-peers')>('./annex-peers')).resetForTests();
      });

      it('a device retrying an expired PIN is never slowed or locked out, and then pairs with the current one', async () => {
        await startServer();
        const phone = device();
        const old = annexServer.getStatus().pin;
        annexServer.regeneratePin();
        // More retries than the per-address limit allows guesses.
        for (let i = 0; i < 8; i++) {
          expect(await pair(phone, {}, old)).toEqual({ status: 410, body: { error: 'pin_expired', message: expect.stringMatching(/expired/) } });
        }
        expect((await pair(phone)).status).toBe(200);
      });

      it('a PIN that ran out unused is not counted either', async () => {
        await startServer();
        const phone = device();
        const pin = annexServer.getStatus().pin;
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + annexServer._testing.PIN_TTL_MS + 1);
        for (let i = 0; i < 8; i++) expect((await pair(phone, {}, pin)).body.error).toBe('pin_expired');
        expect(annexServer.getStatus().pairingPaused).toBe(false);
      });

      it('used-PIN and already-paired answers are not counted, but malformed requests are', async () => {
        await startServer();
        const first = device(); const second = device();
        const pin = annexServer.getStatus().pin;
        expect((await pair(first, {}, pin)).status).toBe(200);
        for (let i = 0; i < 8; i++) expect((await pair(second, {}, pin)).body.error).toBe('pin_used');
        // The same identity with a new certificate and no proof it holds it.
        const swapped = device(undefined, first);
        for (let i = 0; i < 8; i++) expect((await pair(swapped)).body.error).toBe('peer_already_paired');
        // A body with no PIN is not a retry: three are free, then the address waits.
        for (let i = 0; i < 3; i++) expect((await call('POST', '/pair', second, { publicKey: second.publicKey })).body.error).toBe('invalid_json');
        expect(await call('POST', '/pair', second, { publicKey: second.publicKey })).toEqual({ status: 429, body: { error: 'rate_limited', retryAfterMs: expect.any(Number) } });
      });
    });

    it('a used PIN pairs nobody else, and the same device retrying gets the same answer with no change', async () => {
      await startServer();
      const first = device(); const second = device();
      const pin = annexServer.getStatus().pin;
      const paired = await pair(first, {}, pin);
      expect(paired.status).toBe(200);
      expect(await pair(second, {}, pin)).toEqual({ status: 410, body: { error: 'pin_used', message: expect.stringMatching(/new code/) } });
      expect(peers.has(second.fingerprint)).toBe(false);
      // The answer to the first pairing was lost: asking again gets it again.
      expect(await pair(first, { alias: 'Renamed' }, pin)).toEqual(paired);
      expect(annexPeers.addPeer).toHaveBeenCalledTimes(1);
      expect(peers.get(first.fingerprint)?.alias).toBe('Phone');
    });

    it('pairing again with a new identity adds a second entry beside the old one', async () => {
      await startServer();
      const before = device(); const after = device();
      expect((await pair(before)).status).toBe(200);
      expect((await pair(after)).status).toBe(200);
      expect([...peers.keys()].sort()).toEqual([before.fingerprint, after.fingerprint].sort());
    });

    it('replaces a pinned certificate only with the identity key binding the new one', async () => {
      await startServer();
      const phone = device();
      expect((await pair(phone)).status).toBe(200);
      const newCert = device(undefined, phone);
      const pin = annexServer.getStatus().pin;
      expect(await pair(newCert, {}, pin)).toEqual({ status: 409, body: { error: 'peer_already_paired', message: expect.stringMatching(/Remove it/) } });
      expect((await pair(newCert, { certBinding: binding(phone, phone.der) }, pin)).status).toBe(409);
      expect(peers.get(phone.fingerprint)?.tlsCertificateFingerprint).toBe(phone.certFingerprint);
      // Refused with no change, so the PIN is still unused.
      expect(annexServer.getStatus().pin).toBe(pin);
      expect((await pair(newCert, { certBinding: binding(phone, newCert.der) }, pin)).status).toBe(200);
      expect(peers.get(phone.fingerprint)?.tlsCertificateFingerprint).toBe(newCert.certFingerprint);
      expect((await call('GET', '/api/v1/identity', phone)).status).toBe(401);
      expect((await call('GET', '/api/v1/identity', newCert)).status).toBe(200);
    });

    it.each([
      ['a new certificate its identity key signed for', true],
      ['the same certificate', false],
    ] as const)('pairing again with %s ends the device\'s voice calls at once (voice contract §11)', async (_name, newPin) => {
      await startServer();
      const phone = device();
      expect((await pair(phone)).status).toBe(200);
      const ended: string[] = [];
      annexServer._testing.setVoiceDeviceEndedProbe((fingerprint) => ended.push(fingerprint));
      try {
        const again = newPin ? device(undefined, phone) : phone;
        expect((await pair(again, newPin ? { certBinding: binding(phone, again.der) } : {})).status).toBe(200);
        expect(ended).toContain(phone.fingerprint);
      } finally {
        annexServer._testing.setVoiceDeviceEndedProbe(undefined);
      }
    });

    it('a first pairing ends no voice calls', async () => {
      await startServer();
      const ended: string[] = [];
      annexServer._testing.setVoiceDeviceEndedProbe((fingerprint) => ended.push(fingerprint));
      try {
        expect((await pair(device())).status).toBe(200);
        expect(ended).toEqual([]);
      } finally {
        annexServer._testing.setVoiceDeviceEndedProbe(undefined);
      }
    });

    it('lists a paired device with an open socket as connected, until it is removed (#3057)', async () => {
      await startServer();
      const phone = device();
      expect((await pair(phone)).status).toBe(200);
      expect(annexServer.connectedPeerFingerprints().has(phone.fingerprint)).toBe(false);
      const { accepted } = await upgrade(phone);
      expect(accepted).toBeDefined();
      (accepted as unknown as { readyState: number }).readyState = 1;
      expect(annexServer.connectedPeerFingerprints().has(phone.fingerprint)).toBe(true);
      // Removed: the entry goes first, so the socket no longer counts even before it closes.
      annexServer.revokePeer(phone.fingerprint);
      expect(annexServer.connectedPeerFingerprints().has(phone.fingerprint)).toBe(false);
    });

    /** The first response line's status for an upgrade to `path`, or 0 when the server accepted without writing (stubbed ws). */
    function upgradeStatus(client: Credentials | null, path: string): Promise<{ status: number; body: string }> {
      return new Promise((resolve, reject) => {
        const socket = tlsLib.connect({ host: '127.0.0.1', port: annexServer.getStatus().port, rejectUnauthorized: false, ...(client ?? {}) });
        let data = '';
        const done = () => { socket.destroy(); const [head, body = ''] = data.split('\r\n\r\n'); resolve({ status: data ? Number(head.split(' ')[1]) : 0, body }); };
        socket.once('secureConnect', () => {
          socket.write([`GET ${path} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n'));
          setTimeout(done, 300);
        });
        socket.on('data', (chunk) => { data += chunk; });
        socket.on('error', reject);
      });
    }

    describe('the Annex Network channel (#3060)', () => {
      it('accepts a pinned peer of either role at /network, where /ws takes only a controller', async () => {
        await startServer();
        const satellite = device();
        peers.set(satellite.fingerprint, pinned(satellite, { role: 'satellite', tlsCertificatePem: satellite.cert }));
        // The suite's ws stub writes nothing for an accepted upgrade: the channel module holds the socket instead.
        expect((await upgradeStatus(satellite, '/network')).status).toBe(0);
        expect(networkChannel.hasChannel(satellite.fingerprint)).toBe(true);
        expect((await upgradeStatus(satellite, '/ws')).status).toBe(403);
        const controller = device();
        peers.set(controller.fingerprint, pinned(controller));
        expect((await upgradeStatus(controller, '/network')).status).toBe(0);
        expect(networkChannel.hasChannel(controller.fingerprint)).toBe(true);
        // Removing a device closes its channel at once.
        annexServer.revokePeer(controller.fingerprint);
        expect(networkChannel.hasChannel(controller.fingerprint)).toBe(false);
      });

      it('refuses a stranger, an old pairing, another certificate, and no certificate', async () => {
        await startServer();
        expect(await upgradeStatus(device(), '/network')).toMatchObject({ status: 401, body: JSON.stringify({ error: 'peer_not_paired' }) });
        const old = device();
        peers.set(old.fingerprint, pinned(old, { role: undefined, tlsCertificateFingerprint: undefined }));
        expect((await upgradeStatus(old, '/network')).body).toContain('needs_pairing');
        const repinned = device();
        peers.set(repinned.fingerprint, pinned(repinned, { role: 'satellite', tlsCertificatePem: 'PEM', tlsCertificateFingerprint: device().certFingerprint }));
        expect((await upgradeStatus(repinned, '/network')).body).toContain('peer_not_paired');
        expect((await upgradeStatus(null, '/network')).status).toBe(401);
      });
    });

    describe('pairing as an Annex Network member (#3061)', () => {
      it('makes a desktop that asks a member, pinning its certificate both ways, and says so', async () => {
        await startServer();
        const computer = device();
        const offered = { id: 'pairing-offer-001', joinedAt: '2026-10-01T09:00:00.000Z' };
        const res = await pair(computer, { network: 1, icon: 'computer', selfPairing: offered });
        expect(res.status).toBe(200);
        expect(res.body.network).toBe(1);
        // It keeps the pairing it offered (no removal here ends it), and hears this machine's (#3107).
        expect(res.body).toMatchObject({ pairing: offered, serverPairing: { id: expect.any(String), joinedAt: expect.any(String) } });
        expect(peers.get(computer.fingerprint)).toMatchObject({
          role: 'member', kind: 'desktop', addedBy: 'AA:BB:CC:DD', tlsCertificatePem: expect.stringContaining('BEGIN CERTIFICATE'),
          pairingId: offered.id, pairedAt: offered.joinedAt,
        });
        // The other members are told.
        const membershipMod = await import('./annex-network-membership');
        expect(membershipMod.noteLocalJoin).toHaveBeenCalledWith(computer.fingerprint);
        // A member may use /ws like a controller.
        expect((await call('GET', '/api/v1/identity', computer)).status).toBe(200);
        // ...and the phone routes, to read and drive this machine's chat agents (#2390).
        expect((await call('GET', '/api/v1/mobile/capabilities', computer)).body.controlAvailable).toBe(true);
      });

      it('takes no new member while this computer was removed, saving nothing and keeping the code; one-to-one still pairs', async () => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        vi.mocked(membershipMod.refusesNewMember).mockReturnValue(true);
        try {
          for (const [who, body] of [[device(), {}], [device(), { pairingMode: 'persistent', icon: 'iphone' }]] as const) {
            const refused = await pair(who, { network: 1, ...body });
            expect(refused).toMatchObject({ status: 409, body: {
              error: 'removed_from_network', message: 'That computer was removed from its network. On it, choose Leave network in Settings > Annex Network, then pair again.',
            } });
            expect(membershipMod.refusesNewMember).toHaveBeenLastCalledWith(who.fingerprint);
            expect(peers.has(who.fingerprint)).toBe(false);
          }
          expect(membershipMod.ensureOwnPairing).not.toHaveBeenCalled();
          expect(membershipMod.noteLocalJoin).not.toHaveBeenCalled();
          const oneToOne = device();
          expect((await pair(oneToOne, {})).status).toBe(200);
          expect(peers.get(oneToOne.fingerprint)?.role).toBe('controller');
        } finally {
          vi.mocked(membershipMod.refusesNewMember).mockReturnValue(false);
        }
      });

      it("leaves phones, and desktops that don't ask, as controllers with the same answer", async () => {
        await startServer();
        const phone = device();
        const res = await pair(phone, { pairingMode: 'persistent' });
        expect(res.body).not.toHaveProperty('network');
        expect(peers.get(phone.fingerprint)?.role).toBe('controller');
      });

      it('keeps a desktop one-to-one while Annex Network is off here', async () => {
        vi.mocked(annexSettings.getSettings).mockReturnValue({ enableServer: true, alias: 'Test Machine', deviceName: 'Test Machine', icon: 'computer', color: 'indigo', networkEnabled: false } as any);
        try {
          await startServer();
          const computer = device();
          const res = await pair(computer, { network: 1 });
          expect(res.body).not.toHaveProperty('network');
          expect(peers.get(computer.fingerprint)?.role).toBe('controller');
        } finally {
          vi.mocked(annexSettings.getSettings).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Test Machine', alias: 'Test Machine', icon: 'computer', color: 'indigo', autoReconnect: false } as any);
        }
      });
    });

    describe('the phone as a member (#3062)', () => {
      const AA_FP = Array(16).fill('aa').join(':');
      const CC_FP = Array(16).fill('cc').join(':');
      const memberRecord = (fp: string) => ({
        fingerprint: fp, publicKey: `key-${fp}`, certFingerprint: Array(32).fill('CD').join(':'), certPem: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n',
        name: 'Studio', icon: 'computer', color: 'indigo', kind: 'desktop', hosts: ['192.168.1.9'], port: 7432, joinedAt: '2026-11-08T10:00:00.000Z',
      });

      it('makes a phone that asks a member of kind phone, says so, and still locks the screen', async () => {
        await startServer();
        const phone = device();
        const res = await pair(phone, { network: 1, pairingMode: 'persistent', icon: 'iphone' });
        expect(res.body.network).toBe(1);
        expect(peers.get(phone.fingerprint)).toMatchObject({ role: 'member', kind: 'phone' });
        // It still may use the phone routes.
        expect((await call('GET', '/api/v1/mobile/capabilities', phone)).body.controlAvailable).toBe(true);
      });

      it('never joins a session-only pairing', async () => {
        await startServer();
        const phone = device();
        const res = await pair(phone, { network: 1, pairingMode: 'session' });
        expect(res.body).not.toHaveProperty('network');
      });

      it('offers the network in capabilities while Annex Network is on', async () => {
        await startServer();
        const phone = device();
        await pair(phone, { pairingMode: 'persistent' });
        expect((await call('GET', '/api/v1/mobile/capabilities', phone)).body.network).toEqual({
          version: 1, path: '/api/v1/mobile/network', membersPath: '/api/v1/mobile/network/members', event: 'network:changed', pairField: 'network',
        });
      });

      it('lists the network for a member phone, and only this desktop for a one-to-one phone', async () => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        vi.mocked(membershipMod.currentView).mockReturnValue({ members: [memberRecord(AA_FP) as never], removals: [{ fingerprint: CC_FP, removedAt: '2026-11-08T12:00:00.000Z' }] });
        const member = device();
        await pair(member, { network: 1, pairingMode: 'persistent' });
        const listed = await call('GET', '/api/v1/mobile/network', member);
        expect(listed).toMatchObject({ status: 200, body: { version: 1, joined: true, removals: [{ fingerprint: CC_FP }] } });
        expect(listed.body.members[0]).toMatchObject({ fingerprint: AA_FP, publicKey: `key-${AA_FP}`, kind: 'desktop', hosts: ['192.168.1.9'], port: 7432, certPem: expect.stringContaining('BEGIN'), online: false });
        expect(listed.body.members[0]).not.toHaveProperty('client');
        const oneToOne = device();
        await pair(oneToOne, { pairingMode: 'persistent' });
        expect((await call('GET', '/api/v1/mobile/network', oneToOne)).body).toMatchObject({ joined: false, removals: [] });
        expect((await call('GET', '/api/v1/mobile/network', null)).status).toBe(403);
      });

      it('lists a desktop reached only through a private forward with no hosts and no port, in the same shape (#3608)', async () => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        const { port: _unused, ...noPort } = memberRecord(AA_FP);
        vi.mocked(membershipMod.currentView).mockReturnValue({ members: [{ ...noPort, hosts: [] } as never], removals: [] });
        const member = device();
        await pair(member, { network: 1, pairingMode: 'persistent' });
        const listed = await call('GET', '/api/v1/mobile/network', member);
        expect(listed).toMatchObject({ status: 200, body: { version: 1, joined: true, removals: [] } });
        const desktop = listed.body.members[0];
        expect(desktop).toMatchObject({ fingerprint: AA_FP, kind: 'desktop', hosts: [], certFingerprint: expect.any(String), certPem: expect.stringContaining('BEGIN'), online: false });
        expect(desktop).not.toHaveProperty('port');
        // Every required field is still there; only the optional port is absent.
        expect(Object.keys(desktop).sort()).toEqual(['certFingerprint', 'certPem', 'color', 'fingerprint', 'hosts', 'icon', 'joinedAt', 'kind', 'name', 'online', 'publicKey']);
      });

      it.each(['current', 'older'] as const)('accepts a %s phone echoing the GET member list, ignoring reported client metadata', async (phoneVersion) => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        vi.mocked(membershipMod.currentView).mockReturnValue({ members: [memberRecord(AA_FP) as never], removals: [] });
        const member = device();
        await pair(member, { network: 1, pairingMode: 'persistent' });
        vi.mocked(annexPeers.getPeer).mockImplementation((fp) => fp === AA_FP ? ({ fingerprint: AA_FP } as any) : peers.get(fp));
        vi.mocked(annexPeers.readClientInfo).mockReturnValueOnce({ app: 'clubhouse-desktop', version: '1.0.0', protocol: 1 });
        const listed = await call('GET', '/api/v1/mobile/network', member);
        expect(listed.body.members[0].client).toEqual({ app: 'clubhouse-desktop', version: '1.0.0', protocol: 1 });
        const members = listed.body.members.map((item: Record<string, unknown>) => {
          if (phoneVersion === 'current') return item;
          const { client: _client, ...older } = item;
          return older;
        });
        const answer = await call('POST', '/api/v1/mobile/network/members', member, { members });
        expect(answer.status).toBe(200);
        expect(membershipMod.vouchFromPhone).toHaveBeenCalledWith(member.fingerprint, [memberRecord(AA_FP)]);
      });

      it('tells a removed phone on its open connections, before they are cut', async () => {
        await startServer();
        const phone = device();
        await pair(phone, { network: 1, pairingMode: 'persistent' });
        const { EventEmitter } = await import('events');
        const ws = Object.assign(new EventEmitter(), { send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn(), readyState: 1 }) as any;
        annexServer._testing.registerPeerSocket(ws, phone.fingerprint, phone.certFingerprint);
        annexServer._testing.wss!.clients.add(ws);
        annexServer.revokePeer(phone.fingerprint);
        const sent = ws.send.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])));
        expect(sent.some((f: { type: string }) => f.type === 'network:changed')).toBe(true);
        expect(ws.close).toHaveBeenCalledWith(4401, 'peer_not_paired');
        annexServer._testing.wss!.clients.delete(ws);
      });

      it('takes members a member phone vouches for, as listed, and refuses others', async () => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        vi.mocked(membershipMod.vouchFromPhone).mockReturnValue({ added: [AA_FP], skipped: [] });
        const member = device();
        await pair(member, { network: 1, pairingMode: 'persistent' });
        const listed = { ...memberRecord(AA_FP), online: true, self: true };
        expect(await call('POST', '/api/v1/mobile/network/members', member, { members: [listed] })).toEqual({ status: 200, body: { added: [AA_FP], skipped: [] } });
        expect(membershipMod.vouchFromPhone).toHaveBeenCalledWith(member.fingerprint, [memberRecord(AA_FP)]);
        expect((await call('POST', '/api/v1/mobile/network/members', member, { members: [{ ...memberRecord(AA_FP), command: 'agent:spawn' }] })).body.error).toBe('invalid_members');
        vi.mocked(membershipMod.vouchFromPhone).mockReturnValueOnce({ added: [], skipped: [], refused: true });
        expect(await call('POST', '/api/v1/mobile/network/members', member, { members: [memberRecord(AA_FP)] })).toMatchObject({ status: 409, body: { error: 'removed_from_network', message: expect.stringContaining('choose Leave network') } });
        const oneToOne = device();
        await pair(oneToOne, { pairingMode: 'persistent' });
        expect((await call('POST', '/api/v1/mobile/network/members', oneToOne, { members: [memberRecord(AA_FP)] })).body.error).toBe('not_a_member');
      });
    });

    describe('the stored name (#2442)', () => {
      it("replaces a name equal to this machine's own, ignoring case and spaces", async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone, { alias: ' test MACHINE ', pairingMode: 'persistent' })).status).toBe(200);
        expect(peers.get(phone.fingerprint)?.alias).toBe('Phone');
        const computer = device();
        expect((await pair(computer, { alias: 'Test Machine', icon: 'computer' })).status).toBe(200);
        expect(peers.get(computer.fingerprint)?.alias).toBe('Computer');
        // An older phone that sends no pairingMode still says what it is by its icon.
        const olderPhone = device();
        expect((await pair(olderPhone, { alias: 'Test Machine', icon: 'iphone' })).status).toBe(200);
        expect(peers.get(olderPhone.fingerprint)?.alias).toBe('Phone');
      });

      it('keeps any other name, and names a device that sends none', async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone, { alias: 'Pocket' })).status).toBe(200);
        expect(peers.get(phone.fingerprint)?.alias).toBe('Pocket');
        const nameless = device();
        expect((await pair(nameless, { alias: '', pairingMode: 'persistent' })).status).toBe(200);
        expect(peers.get(nameless.fingerprint)?.alias).toBe('Phone');
      });

      it('takes the new name when the same device pairs again', async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone, { alias: 'Test Machine', pairingMode: 'persistent' })).status).toBe(200);
        expect(peers.get(phone.fingerprint)?.alias).toBe('Phone');
        expect((await pair(phone, { alias: 'Pocket', pairingMode: 'persistent' })).status).toBe(200);
        expect(peers.get(phone.fingerprint)?.alias).toBe('Pocket');
      });

      it('shows the stored name, not the sent one, on the lock overlay', async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone, { alias: 'Test Machine', pairingMode: 'persistent' })).status).toBe(200);
        mockBroadcastToAllWindows.mockClear();
        const { accepted } = await upgrade(phone);
        expect(accepted).toBeDefined();
        await vi.waitFor(() => expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(
          'annex:lock-state-changed', expect.objectContaining({ locked: true, controllerAlias: 'Phone' }),
        ));
        accepted!.close();
      });
    });

    it('needs a valid Ed25519 key and a client certificate named for it', async () => {
      await startServer();
      const phone = device();
      expect(await pair(phone, { publicKey: Buffer.from('not-a-key').toString('base64') })).toEqual({ status: 400, body: { error: 'invalid_public_key' } });
      expect((await call('POST', '/pair', null, { pin: annexServer.getStatus().pin, publicKey: phone.publicKey })).body.error).toBe('client_certificate_required');
      expect((await pair(phone, { publicKey: device().publicKey })).body.error).toBe('client_certificate_required');
      expect(peers.size).toBe(0);
    });

    it('drops a pairing that never connects within the grace after pairing, and keeps one that did', async () => {
      await startServer();
      const connected = device(); const lost = device();
      expect((await pair(connected)).status).toBe(200);
      expect((await pair(lost)).status).toBe(200);
      expect((await call('GET', '/api/v1/identity', connected)).status).toBe(200);
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + annexServer._testing.PIN_TTL_MS + 1);
      const membershipMod = await import('./annex-network-membership');
      vi.mocked(membershipMod.noteLocalRemoval).mockClear();
      // Recorded while the pairing still exists: membership reads its role then.
      const stillPaired: boolean[] = [];
      vi.mocked(membershipMod.noteLocalRemoval).mockImplementation((fp: string) => { stillPaired.push(peers.has(fp)); });
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.has(connected.fingerprint)).toBe(true);
      expect(peers.has(lost.fingerprint)).toBe(false);
      // Its join may already have gone to the network: its removal goes too, so no member brings it back (#3106).
      expect(membershipMod.noteLocalRemoval).toHaveBeenCalledWith(lost.fingerprint);
      expect(membershipMod.noteLocalRemoval).not.toHaveBeenCalledWith(connected.fingerprint);
      expect(stillPaired).toEqual([true]);
      vi.mocked(membershipMod.noteLocalRemoval).mockReset();
    });

    // #4410: the first connection has FIRST_CONNECTION_GRACE_MS from pairing, however late in its PIN's life it paired.
    const FIRST_CONNECTION_GRACE_MS = 10 * 60 * 1000;

    it('keeps a pairing made late in its PIN\'s life past the PIN\'s end, and drops it the grace after pairing', async () => {
      await startServer();
      const late = device();
      const issued = Date.now();
      const clock = vi.spyOn(Date, 'now');
      const pairedAt = issued + annexServer._testing.PIN_TTL_MS - 30_000;
      clock.mockReturnValue(pairedAt);
      expect((await pair(late)).status).toBe(200);
      const membershipMod = await import('./annex-network-membership');
      vi.mocked(membershipMod.noteLocalRemoval).mockClear();
      vi.mocked(appLog).mockClear();
      // 30 s after the PIN's own end, a minute after pairing: still paired.
      clock.mockReturnValue(issued + annexServer._testing.PIN_TTL_MS + 30_000);
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.has(late.fingerprint)).toBe(true);
      clock.mockReturnValue(pairedAt + FIRST_CONNECTION_GRACE_MS - 1);
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.has(late.fingerprint)).toBe(true);
      expect(membershipMod.noteLocalRemoval).not.toHaveBeenCalled();
      // The grace after pairing, never connected: removed, with the same log and network removal as before.
      clock.mockReturnValue(pairedAt + FIRST_CONNECTION_GRACE_MS);
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.has(late.fingerprint)).toBe(false);
      expect(membershipMod.noteLocalRemoval).toHaveBeenCalledWith(late.fingerprint);
      expect(vi.mocked(appLog)).toHaveBeenCalledWith('core:annex', 'info', 'Removed a pairing that never connected', { meta: { fingerprint: late.fingerprint } });
      vi.mocked(membershipMod.noteLocalRemoval).mockReset();
    });

    it('restarts the wait when a device still waiting pairs again near the deadline (#5598)', async () => {
      await startServer();
      const retrying = device();
      const pairedAt = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(pairedAt);
      expect((await pair(retrying)).status).toBe(200);
      const againAt = pairedAt + FIRST_CONNECTION_GRACE_MS - 1000;
      clock.mockReturnValue(againAt);
      expect((await pair(retrying)).status).toBe(200);
      // The first pairing's deadline passes: the second one's holds.
      clock.mockReturnValue(pairedAt + FIRST_CONNECTION_GRACE_MS);
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.has(retrying.fingerprint)).toBe(true);
      // It still never connected: removed the full grace after pairing again.
      clock.mockReturnValue(againAt + FIRST_CONNECTION_GRACE_MS);
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.has(retrying.fingerprint)).toBe(false);
    });

    it('starts no new wait when a device that has connected pairs again', async () => {
      await startServer();
      const connected = device();
      expect((await pair(connected)).status).toBe(200);
      expect((await call('GET', '/api/v1/identity', connected)).status).toBe(200);
      expect((await pair(connected)).status).toBe(200);
      expect(annexServer._testing.awaitingFirstConnection.has(connected.fingerprint)).toBe(false);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + FIRST_CONNECTION_GRACE_MS + 60_000);
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.has(connected.fingerprint)).toBe(true);
    });

    describe('a control link as the first connection', () => {
      /** The authority the server gave the control connection, and a TLS socket presenting `identity` with `pin`. */
      async function controlAuthority() {
        const set = vi.spyOn(annexControl, 'setInboundAuthority');
        await startServer();
        return set.mock.calls.at(-1)![0];
      }
      function presenting(fingerprint: string, pin: string) {
        vi.mocked(annexTls.extractPeerFingerprint).mockReturnValueOnce(fingerprint);
        vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValueOnce(pin);
        return Object.assign(Object.create(tlsLib.TLSSocket.prototype) as tlsLib.TLSSocket, { encrypted: true });
      }
      /** A desktop member paired by PIN, which hasn't connected yet. */
      async function pairedMember() {
        const member = device();
        expect((await pair(member)).status).toBe(200);
        peers.set(member.fingerprint, { ...peers.get(member.fingerprint)!, role: 'member', kind: 'desktop' });
        expect(annexServer._testing.awaitingFirstConnection.has(member.fingerprint)).toBe(true);
        return member;
      }

      it('an accepted control link counts: the pairing is kept past the grace', async () => {
        const authority = await controlAuthority();
        const member = await pairedMember();
        // Checking a link that's already up isn't a first connection.
        expect(authority.stillAllowed(member.fingerprint, member.certFingerprint)).toBe(true);
        expect(annexServer._testing.awaitingFirstConnection.has(member.fingerprint)).toBe(true);
        expect(authority.accept(presenting(member.fingerprint, member.certFingerprint))).toMatchObject({ ok: true, fingerprint: member.fingerprint });
        expect(annexServer._testing.awaitingFirstConnection.has(member.fingerprint)).toBe(false);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + FIRST_CONNECTION_GRACE_MS + 60_000);
        annexServer._testing.dropUnconnectedPeers();
        expect(peers.has(member.fingerprint)).toBe(true);
      });

      it.each([
        ['another certificate under its name', (m: Device) => [m.fingerprint, device().certFingerprint] as const, () => {}],
        ['a role that may not hold a control link', (m: Device) => [m.fingerprint, m.certFingerprint] as const, (m: Device) => { peers.set(m.fingerprint, { ...peers.get(m.fingerprint)!, role: 'controller' }); }],
        ['a removed pairing', (m: Device) => [m.fingerprint, m.certFingerprint] as const, (m: Device) => { peers.delete(m.fingerprint); }],
      ] as const)('a refused control link (%s) never counts', async (_name, presented, change) => {
        const authority = await controlAuthority();
        const member = await pairedMember();
        change(member);
        const [fingerprint, pin] = presented(member);
        expect(authority.accept(presenting(fingerprint, pin))).toMatchObject({ ok: false });
        expect(annexServer._testing.awaitingFirstConnection.has(member.fingerprint)).toBe(true);
      });

      it('a /ws connection still counts, as before', async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone)).status).toBe(200);
        expect(annexServer._testing.awaitingFirstConnection.has(phone.fingerprint)).toBe(true);
        const { accepted } = await upgrade(phone);
        expect(accepted).toBeDefined();
        expect(annexServer._testing.awaitingFirstConnection.has(phone.fingerprint)).toBe(false);
        accepted!.close();
      });
    });

    it('never drops an entry that existed before the pairing, even if it does not connect', async () => {
      await startServer();
      const computer = device();
      peers.set(computer.fingerprint, pinned(computer, { role: undefined, tlsCertificateFingerprint: undefined }));
      expect((await pair(computer)).status).toBe(200);
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + annexServer._testing.PIN_TTL_MS + 1);
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.get(computer.fingerprint)?.tlsCertificateFingerprint).toBe(computer.certFingerprint);
    });

    it('authenticates every kind of entry the same way over REST and WebSocket', async () => {
      await startServer();
      const own = device(); const sameName = device(undefined, own);
      const unpinned = device(); const legacy = device(); const legacyPinned = device(); const satellite = device(); const unknown = device();
      peers.set(own.fingerprint, pinned(own));
      peers.set(unpinned.fingerprint, pinned(unpinned, { tlsCertificateFingerprint: undefined }));
      peers.set(legacy.fingerprint, pinned(legacy, { role: undefined, tlsCertificateFingerprint: undefined }));
      peers.set(legacyPinned.fingerprint, pinned(legacyPinned, { role: undefined }));
      peers.set(satellite.fingerprint, pinned(satellite, { role: 'satellite' }));
      const pending = device();
      peers.set(pending.fingerprint, pinned(pending, { role: 'member', networkPending: true }));
      const cases: Array<[string, Credentials | null, number, string | null]> = [
        ['pinned controller, its own certificate', own, 200, null],
        ['pinned controller, another certificate with its name', sameName, 401, 'peer_not_paired'],
        ['controller from before pinning', unpinned, 401, 'needs_pairing'],
        ['entry from before roles', legacy, 401, 'needs_pairing'],
        ['entry from before roles, with a pin', legacyPinned, 401, 'needs_pairing'],
        ['satellite', satellite, 403, 'peer_role_not_allowed'],
        ['introduced member awaiting confirmation', pending, 403, 'peer_role_not_allowed'],
        ['unknown device', unknown, 401, 'peer_not_paired'],
        ['no client certificate', null, 401, 'unauthorized'],
      ];
      for (const [name, client, status, error] of cases) {
        const rest = await call('GET', '/api/v1/projects', client);
        expect({ name, status: rest.status }).toEqual({ name, status });
        const ws = await upgrade(client);
        if (error === null) {
          expect(ws.accepted).toBeDefined();
        } else {
          expect({ name, rest: rest.body, ws: { status: ws.status, body: ws.body } })
            .toEqual({ name, rest: { error, message: expect.any(String) }, ws: { status, body: { error, message: expect.any(String) } } });
        }
      }
      // Refused entries stay, so Settings can show them as needing pairing again.
      expect(peers.size).toBe(6);
      expect(annexPeers.removePeer).not.toHaveBeenCalled();
    }, 30_000); // generates eight 2048-bit RSA client certs, then runs nine real mTLS REST calls and nine WebSocket upgrades on loopback

    it('reads a direct call disposition over pinned HTTPS without dispatching a mutation', async () => {
      await startServer();
      const member = device();
      peers.set(member.fingerprint, pinned(member, { role: 'member', kind: 'desktop' }));
      const service = await import('./annex-agent-calls');
      const isMember = vi.spyOn(service, 'isNetworkComputer').mockReturnValue(true);
      const dispatch = vi.spyOn(service, 'receiveAgentCall');
      const receipt = { callId: 'original', state: 'delivered' as const, receiptAt: new Date().toISOString() };
      const read = vi.spyOn(service, 'receiveDirectCallReceipt').mockReturnValue(receipt);
      const route = '/api/v1/network/agent-call-receipt?callId=original&callerId=a&targetId=b&sender=s&receiver=r&payloadHash=' + 'a'.repeat(64);
      try {
        expect(await call('GET', route, member)).toEqual({ status: 200, body: receipt });
        expect(read).toHaveBeenCalledWith(member.fingerprint, expect.objectContaining({ callerId: 'a', targetId: 'b', epoch: { sender: 's', receiver: 'r' } }));
        read.mockReturnValue(undefined);
        expect((await call('GET', route, member)).status).toBe(404);
        read.mockImplementation(() => { throw new service.DirectCallReceiptStoreError('private details'); });
        expect(await call('GET', route, member)).toEqual({ status: 503, body: { error: 'delivery_store_unavailable' } });
        expect((await call('GET', route + '&sender=duplicate', member)).status).toBe(400);
        expect((await call('GET', route, device())).status).toBe(401);
        expect(read).toHaveBeenCalledTimes(4); // A successful read is rechecked at final private publication.
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        read.mockRestore(); dispatch.mockRestore(); isMember.mockRestore();
      }
    });

    it.each(['send_message', 'send_file'])('refuses remote Dispatcher %s from unpaired, pending, one-to-one and revoked machines before delivery', async (tool) => {
      await startServer();
      const unknown = device(); const pending = device(); const oneToOne = device(); const revoked = device();
      peers.set(pending.fingerprint, pinned(pending, { role: 'member', kind: 'desktop', networkPending: true }));
      peers.set(oneToOne.fingerprint, pinned(oneToOne, { role: 'controller', kind: 'desktop' }));
      peers.set(revoked.fingerprint, pinned(revoked, { role: 'member', kind: 'desktop' }));
      annexServer.revokePeer(revoked.fingerprint);
      for (const [client, error] of [
        [unknown, 'peer_not_paired'], [pending, 'peer_role_not_allowed'],
        [oneToOne, 'not_a_computer'], [revoked, 'peer_not_paired'],
      ] as const) {
        const response = await call('POST', '/api/v1/network/agent-call', client, {
          v: 1, callId: 'parity-ineligible', from: { agentId: 'connected-agent', name: 'Connected agent' },
          to: 'dispatcher-controller', tool, args: tool === 'send_file' ? { content: 'news' } : { message: 'news' },
        });
        expect(response.status).toBe(error === 'peer_not_paired' ? 401 : 403);
        expect(response.body.error).toBe(error);
      }
    });

    it('a removed peer is closed and then refused on REST and WebSocket', async () => {
      await startServer();
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      const { accepted } = await upgrade(phone);
      const close = vi.spyOn(accepted!, 'close');
      expect(annexServer.revokePeer(phone.fingerprint)).toBe(true);
      expect(close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      for (const route of ['/api/v1/identity', '/api/v1/mobile/capabilities']) {
        expect(await call('GET', route, phone)).toEqual({ status: 401, body: { error: 'peer_not_paired', message: expect.any(String) } });
      }
      expect(await upgrade(phone)).toEqual({ status: 401, body: { error: 'peer_not_paired', message: expect.any(String) } });
    });

    it("acts on nothing more from a removed peer's socket, even if its client ignores the close, and cuts it", async () => {
      await startServer();
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      // A client that never completes the close: the socket stays OPEN on our side.
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(ws as never, phone.fingerprint, phone.certFingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      const kill = JSON.stringify({ type: 'agent:kill', payload: { agentId: 'missing' } });
      ws.send.mockClear();
      ws.emit('message', kill);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('agent_not_found')));

      vi.useFakeTimers();
      try {
        annexServer.revokePeer(phone.fingerprint);
        expect(ws.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
        ws.send.mockClear();
        ws.emit('message', kill);
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 'a', data: 'x' } }));
        expect(ws.send).not.toHaveBeenCalled();
        expect(ptyManagerModule.write).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1_000);
        expect(ws.terminate).toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it('cuts the sockets of a peer that is no longer a controller here, and leaves a controller alone', async () => {
      await startServer();
      const peer = device();
      peers.set(peer.fingerprint, pinned(peer));
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(ws as never, peer.fingerprint, peer.certFingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer.closeSocketsUnlessController(peer.fingerprint);
      expect(ws.close).not.toHaveBeenCalled();
      // This machine paired with it as a satellite: the same entry, a different role.
      peers.set(peer.fingerprint, pinned(peer, { role: 'satellite', tlsCertificatePem: 'PEM' }));
      annexServer.closeSocketsUnlessController(peer.fingerprint);
      expect(ws.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
    });

    it("stops acting on a socket once its peer's certificate is replaced, and on any socket that is closing", async () => {
      await startServer();
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(ws as never, phone.fingerprint, phone.certFingerprint);
      expect(annexServer._testing.socketStillPaired(ws as never)).toBe(true);
      peers.set(phone.fingerprint, pinned(phone, { tlsCertificateFingerprint: 'AB:CD' }));
      expect(annexServer._testing.socketStillPaired(ws as never)).toBe(false);
      peers.set(phone.fingerprint, pinned(phone));
      ws.readyState = 2; // CLOSING
      expect(annexServer._testing.socketStillPaired(ws as never)).toBe(false);
    });

    it('stops acting on sockets admitted under a saved pairing once the same device is paired again, and closes only those', async () => {
      await startServer();
      const peer = device();
      const first = freshSavedPairing(pinned(peer));
      peers.set(peer.fingerprint, first);
      const socket = () => Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      const old = socket();
      annexServer._testing.registerPeerSocket(old as never, peer.fingerprint, peer.certFingerprint);
      annexServer._testing.wss!.clients.add(old as never);
      expect(annexServer._testing.socketStillPaired(old as never)).toBe(true);
      // The same device and certificate, paired again: a new saved pairing.
      peers.set(peer.fingerprint, freshSavedPairing(pinned(peer)));
      expect(annexServer._testing.socketStillPaired(old as never)).toBe(false);
      const fresh = socket();
      annexServer._testing.registerPeerSocket(fresh as never, peer.fingerprint, peer.certFingerprint);
      annexServer._testing.wss!.clients.add(fresh as never);
      expect(annexServer._testing.socketStillPaired(fresh as never)).toBe(true);
      annexServer.endConnectionsOfEndedPairing(peer.fingerprint, savedPairingIncarnation(first)!);
      expect(old.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      expect(fresh.close).not.toHaveBeenCalled();
      expect(annexServer._testing.socketStillPaired(fresh as never)).toBe(true);
    });

    it('accepts a pinned client certificate past its end date: the pin is the trust decision', async () => {
      await startServer();
      const phone = device({ notBefore: new Date(Date.now() - 2 * 86_400_000), notAfter: new Date(Date.now() - 86_400_000) });
      peers.set(phone.fingerprint, pinned(phone));
      expect((await call('GET', '/api/v1/identity', phone)).status).toBe(200);
    });

    it('plain HTTP /pair answers 410, pairs nothing, and replaces a PIN sent to it in the clear', async () => {
      await startServer();
      const pin = annexServer.getStatus().pin;
      const wrong = pin === '000000' ? '111111' : '000000';
      const plain = (sent: string) => request(annexServer.getStatus().pairingPort, 'POST', '/pair', { pin: sent, publicKey: device().publicKey });
      const res = await plain(wrong);
      expect(res.status).toBe(410);
      expect(JSON.parse(res.body)).toEqual({ error: 'update_required', message: expect.stringMatching(/pairing link/) });
      expect(annexServer.getStatus().pin).toBe(pin);
      expect((await plain(pin)).status).toBe(410);
      expect(annexPeers.addPeer).not.toHaveBeenCalled();
      expect(annexServer.getStatus().pin).not.toBe(pin);
      // That PIN is now simply wrong on TLS.
      expect((await pair(device(), {}, pin)).body.error).toBe('invalid_pin');
      // The pairing port still answers identity, as a discovery hint.
      expect((await request(annexServer.getStatus().pairingPort, 'GET', '/api/v1/identity')).status).toBe(200);
    });

    it('serves nothing over plain HTTP when TLS cannot start', async () => {
      vi.mocked(annexTls.createTlsServerOptions).mockImplementation(() => { throw new Error('no TLS'); });
      await startServer();
      const status = annexServer.getStatus();
      expect(status.tlsEnabled).toBe(false);
      expect(status.pairingUrl).toBeUndefined();
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: status.port, path: '/api/v1/identity', headers: { Authorization: 'Bearer anything' } }, (r) => {
          let data = ''; r.on('data', (c) => { data += c; }); r.on('end', () => resolve({ status: r.statusCode!, body: data }));
        }).on('error', reject);
      });
      expect(res.status).toBe(503);
      expect(JSON.parse(res.body).error).toBe('tls_unavailable');
      expect(await upgrade(null, false)).toEqual({ status: 503, body: { error: 'tls_unavailable', message: expect.any(String) } });
    });

    it('pauses pairing for the whole install after repeated wrong PINs, until allowed again in Settings', async () => {
      await startServer();
      const phone = device();
      const pin = annexServer.getStatus().pin;
      const wrong = pin === '000000' ? '111111' : '000000';
      for (let i = 0; i < 10; i++) expect((await pair(phone, {}, wrong)).status).toBe(409);
      expect(annexServer.getStatus()).toMatchObject({ pairingPaused: true, pin });
      // Even the right PIN is refused while paused, and new PINs don't reopen it.
      expect(await pair(phone, {}, pin)).toEqual({ status: 429, body: { error: 'pairing_locked', message: expect.stringMatching(/Allow pairing again/) } });
      annexServer.regeneratePin();
      expect((await pair(phone)).status).toBe(429);
      expect(peers.size).toBe(0);
      annexServer.allowPairingAgain();
      expect(annexServer.getStatus().pairingPaused).toBe(false);
      expect(annexServer.getStatus().pin).not.toBe(pin);
      expect((await pair(phone)).status).toBe(200);
    });

    it('counts a pairing attempt before its body arrives, so held requests cannot all pass the check', async () => {
      await startServer();
      const phone = device();
      const socket = tlsLib.connect({ host: '127.0.0.1', port: annexServer.getStatus().port, rejectUnauthorized: false, cert: phone.cert, key: phone.key });
      await new Promise<void>((resolve) => socket.once('secureConnect', () => resolve()));
      socket.write(['POST /pair HTTP/1.1', 'Host: 127.0.0.1', 'Content-Type: application/json', 'Content-Length: 500', '', ''].join('\r\n'));
      await vi.waitFor(() => expect(annexPeers.recordFailedAttempt).toHaveBeenCalledTimes(1));
      socket.destroy();
    });

    it('requests held open together from many addresses get at most the install-wide number of wrong PINs checked', async () => {
      await startServer();
      const phone = device();
      const pin = annexServer.getStatus().pin;
      const wrong = pin === '000000' ? '111111' : '000000';
      const raw = JSON.stringify({ pin: wrong, publicKey: phone.publicKey, alias: 'Phone', icon: 'phone', color: 'blue' });
      // The per-address check is stubbed to allow every request, standing in for twelve different addresses.
      const held = Array.from({ length: 12 }, () => {
        let release!: () => void;
        const answer = new Promise<Answer>((resolve, reject) => {
          const req = https.request({ host: '127.0.0.1', port: annexServer.getStatus().port, path: '/pair', method: 'POST', cert: phone.cert, key: phone.key,
            rejectUnauthorized: false, agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(raw)) } }, (res) => {
            let data = ''; res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(data) }));
          });
          req.on('error', reject);
          req.flushHeaders();
          release = () => req.end(raw);
        });
        return { answer, release: () => release() };
      });
      // Every request has passed the check made before its body, and is waiting on it.
      await vi.waitFor(() => expect(annexPeers.recordFailedAttempt).toHaveBeenCalledTimes(12));
      for (const request of held) request.release();
      const answers = await Promise.all(held.map((request) => request.answer));
      expect(answers.filter((a) => a.status === 409 && a.body.error === 'invalid_pin')).toHaveLength(10);
      expect(answers.filter((a) => a.status === 429 && a.body.error === 'pairing_locked')).toHaveLength(2);
      expect(annexServer.getStatus().pairingPaused).toBe(true);
    });

    it('regenerating the PIN leaves paired devices connected', async () => {
      await startServer();
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      const { accepted } = await upgrade(phone);
      const close = vi.spyOn(accepted!, 'close');
      annexServer.regeneratePin();
      expect(close).not.toHaveBeenCalled();
    });

    describe("this computer's saved routes when a device pairs again (#3608)", () => {
      const routes = { typedHost: '127.0.0.1:7555', knownHosts: ['127.0.0.1'], hostPorts: { '127.0.0.1': 7555 }, privateHosts: ['10.20.0.5'] };

      it('keeps them when it pairs again with the same certificate', async () => {
        await startServer();
        const computer = device();
        peers.set(computer.fingerprint, pinned(computer, routes));
        expect((await pair(computer)).status).toBe(200);
        expect(peers.get(computer.fingerprint)).toMatchObject({ ...routes, tlsCertificateFingerprint: computer.certFingerprint });
        expect(peers.get(computer.fingerprint)?.heldRoutes).toBeUndefined();
      });

      it('keeps the legacy default needed by a bare typed host when the same certificate pairs again', async () => {
        await startServer();
        const computer = device();
        peers.set(computer.fingerprint, pinned(computer, {
          typedHost: 'studio.local', knownHosts: [], hostPorts: {}, mainPort: 7555,
        }));
        expect((await pair(computer)).status).toBe(200);
        expect(peers.get(computer.fingerprint)).toMatchObject({ typedHost: 'studio.local', mainPort: 7555 });
        expect(peers.get(computer.fingerprint)?.heldRoutes).toBeUndefined();
      });

      it('keeps them for a new certificate its identity key signed for', async () => {
        await startServer();
        const computer = device();
        peers.set(computer.fingerprint, pinned(computer, routes));
        const renewed = device(undefined, computer);
        expect((await pair(renewed, { certBinding: binding(computer, renewed.der) })).status).toBe(200);
        expect(peers.get(computer.fingerprint)).toMatchObject({ ...routes, tlsCertificateFingerprint: renewed.certFingerprint });
      });

      it('holds them, without using or dropping them, for an entry it cannot show is the same', async () => {
        await startServer();
        const computer = device();
        peers.set(computer.fingerprint, pinned(computer, { ...routes, role: undefined, tlsCertificateFingerprint: undefined }));
        expect((await pair(computer)).status).toBe(200);
        const saved = peers.get(computer.fingerprint)!;
        expect(saved.typedHost).toBeUndefined();
        expect(saved.heldRoutes).toMatchObject({ typedHost: '127.0.0.1:7555', hostPorts: { '127.0.0.1': 7555 } });
        expect(saved.privateHosts).toEqual(['10.20.0.5']);
      });
    });

    it('an entry from before pinning pairs again over TLS and is pinned', async () => {
      await startServer();
      const computer = device();
      peers.set(computer.fingerprint, pinned(computer, { role: undefined, tlsCertificateFingerprint: undefined }));
      expect((await call('GET', '/api/v1/identity', computer)).body.error).toBe('needs_pairing');
      expect((await pair(computer)).status).toBe(200);
      expect(peers.get(computer.fingerprint)).toMatchObject({ role: 'controller', tlsCertificateFingerprint: computer.certFingerprint });
      expect((await call('GET', '/api/v1/identity', computer)).status).toBe(200);
    });

    describe('reads that ask again before they answer', () => {
      const project = { id: 'p', name: 'P', path: '/test/project', icon: 'p.png' };
      const agent = { id: 'a', name: 'A', createdAt: '2026-01-01', icon: 'a.png' };
      const reads: Array<[string, string, (read: <T>(value: T) => () => Promise<T>) => void]> = [
        ['mobile agent states', '/api/v1/mobile/agents/state', (read) => { vi.spyOn(mobileDispatcherHelpers, 'runningDispatcherHelpers').mockImplementation(read([])); }],
        ['the chat session list', '/api/v1/mobile/agents/a/chat/sessions', (read) => { vi.spyOn(chatTranscript, 'listChatSessions').mockImplementation(read([])); }],
        ['create options', '/api/v1/mobile/projects/p/create-options', (read) => { vi.mocked(mobileAgents.buildCreateOptions).mockImplementationOnce(read({ projectId: 'p' }) as never); }],
        ['a project canvas', '/api/v1/mobile/canvas/p', (read) => { vi.mocked(pluginStorage.readKey).mockImplementation(read(null)); }],
        ['the app canvas', '/api/v1/mobile/canvas', (read) => { vi.mocked(pluginStorage.readKey).mockImplementation(read(null)); }],
        ['worktree status', '/api/v1/projects/p/agents/a/worktree-status', (read) => { vi.mocked(agentConfigModule.getWorktreeStatus).mockImplementationOnce(read({ isValid: true }) as never); }],
        ['a group digest', '/api/v1/group-projects/gp_1/bulletin/digest', (read) => { vi.spyOn(groupProjectHost, 'readDigest').mockImplementation(read([])); }],
        ['all group messages', '/api/v1/group-projects/gp_1/bulletin/messages', (read) => { vi.spyOn(groupProjectHost, 'readAll').mockImplementation(read([])); }],
        ['one group topic', '/api/v1/group-projects/gp_1/bulletin/topics/topic-1', (read) => { vi.spyOn(groupProjectHost, 'readTopic').mockImplementation(read([])); }],
        ['an agent icon', '/api/v1/icons/agent/a', (read) => { vi.mocked(agentConfigModule.agentIconFilePath).mockImplementation(read(iconFile)); }],
        ['a project icon', '/api/v1/icons/project/p', (read) => { vi.mocked(projectStore.iconFilePath).mockImplementation(read(iconFile)); }],
      ];
      let folder: string, iconFile: string;

      beforeEach(async () => {
        folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-read-again-'));
        iconFile = path.join(folder, 'icon.png');
        await fsp.writeFile(iconFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64'));
        vi.mocked(projectStore.list).mockResolvedValue([project]);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([agent] as never);
        vi.mocked(groupProjectRegistry.get).mockResolvedValue({ id: 'gp_1', name: 'Group' } as never);
      });
      afterEach(async () => {
        vi.mocked(projectStore.list).mockResolvedValue([]);
        vi.mocked(projectStore.iconFilePath).mockReset();
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([]);
        vi.mocked(agentConfigModule.agentIconFilePath).mockReset();
        vi.mocked(groupProjectRegistry.get).mockResolvedValue(null);
        vi.mocked(pluginStorage.readKey).mockImplementation(async () => null);
        await fsp.rm(folder, { recursive: true, force: true });
      });

      it.each(reads)('%s: answered while paired, refused when the pairing ends during the read', async (_name, route, hold) => {
        await startServer();
        const phone = device();
        expect((await pair(phone)).status).toBe(200);

        hold((value) => async () => value);
        expect((await call('GET', route, phone)).status).toBe(200);

        let reading = 0;
        hold((value) => async () => { reading++; peers.delete(phone.fingerprint); return value; });
        expect(await call('GET', route, phone)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
        expect(reading).toBeGreaterThan(0);
      });

      it.each([
        ['paired for this session only', { pairingMode: 'session' }, undefined],
        ['that joined the network', { pairingMode: 'persistent', network: 1, icon: 'iphone' }, { role: 'member', kind: 'phone' }],
      ] as const)('answers each of them for a phone %s', async (_name, how, saved) => {
        await startServer();
        const phone = device();
        expect((await pair(phone, how)).status).toBe(200);
        if (saved) expect(peers.get(phone.fingerprint)).toMatchObject(saved);
        else expect(peers.has(phone.fingerprint)).toBe(false);
        for (const [name, route, hold] of reads) {
          hold((value) => async () => value);
          expect((await call('GET', route, phone)).status, name).toBe(200);
        }
      });
    });

    it('the harness switch keeps one PIN usable for many devices', async () => {
      await startServer();
      annexServer._testing.setPinReusable(true);
      const pin = annexServer.getStatus().pin;
      expect((await pair(device(), {}, pin)).status).toBe(200);
      expect((await pair(device(), {}, pin)).status).toBe(200);
      expect(annexServer.getStatus().pin).toBe(pin);
    });
  });
});
