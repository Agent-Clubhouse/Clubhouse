/**
 * Annex server file system routes: authenticated project file operations,
 * file tree listings and file reads. Split from annex-server.test.ts (#4519),
 * whose mocks it shares.
 *
 * The shared fixture's projectStore.list and listDurable answer synchronously,
 * unlike the app's: cached lookups call .find and .some on listDurable's answer.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { app } from 'electron';
import * as nodeCrypto from 'crypto';
import fs from 'fs';
import * as fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Project } from '../../shared/types';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import * as annexIdentity from './annex-identity';
import * as projectStore from './project-store';
import * as agentConfigModule from './agent-config';
import * as permissionQueue from './annex-permission-queue';
import * as fileServiceModule from './file-service';
import { projectFileOperation } from './annex-project-files';
import { TEST_CONTROLLER, authHeaders, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

const { suiteCredentials, request, startAndPair } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});
suiteTls.credentials = suiteCredentials;

/** Checked rows for the shared fixture's synchronous projectStore.list. */
const projectRows = (rows: Project[]) => rows as unknown as ReturnType<typeof projectStore.list>;
/** The shared fixture's synchronous listDurable answer for a project with no agents. */
const noDurableAgents = [] as unknown as ReturnType<typeof agentConfigModule.listDurable>;

describe('annex-server', () => {
  // The app always has userData. The electron mock's folder is never created: in
  // annex-server.test.ts, these cases ran after ones that made it.
  beforeAll(() => { fs.mkdirSync(app.getPath('userData'), { recursive: true }); });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  describe('file system endpoints', () => {
    const PROJECT = { id: 'proj_1', name: 'test', path: '/tmp/test-project' };

    beforeEach(() => {
      vi.mocked(projectStore.list).mockReturnValue(projectRows([PROJECT]));
    });

    describe('POST /api/v1/projects/:id/files/operation', () => {
      it('uses the project root for authenticated file operations', async () => {
        vi.mocked(projectFileOperation).mockImplementation(async (root, req, current) => { await current(); return { root, op: req.op }; });
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'stat', path: 'a' }, authHeaders(token));
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body)).toEqual({ root: PROJECT.path, op: 'stat' });
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one HTTPS request; the file's first case also pays the lazy 2048-bit node-forge suite certificate
      it('rejects stale roots and unregistered agent worktrees before the file adapter', async () => {
        const { port, token } = await startAndPair();
        for (const target of [{ root: '/old-root' }, { agentId: 'missing-agent' }]) {
          const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'write', path: 'a', content: 'x', ...target }, authHeaders(token));
          expect(res.status).toBe(409);
        }
        expect(projectFileOperation).not.toHaveBeenCalled();
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes two fresh-handshake HTTPS requests
      it.each([null, 1, 'text', [], true])('answers valid nonobject JSON with structured 400: %j', async value => {
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', value, authHeaders(token));
        expect(res.status).toBe(400); expect(JSON.parse(res.body).error).toBe('invalid_request');
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS request
      it('refuses a pairing replaced during the final target lookup', async () => {
        let lookups = 0;
        vi.mocked(agentConfigModule.listDurable).mockImplementation(() => {
          if (++lookups === 2) vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'new-pairing' } as never);
          return [{ id: 'a1', worktreePath: '/tmp/worktree' }] as never;
        });
        vi.mocked(projectFileOperation).mockImplementation(async (_root, _req, current) => { await current(); throw new Error('must not reach effect'); });
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'delete', path: 'a', agentId: 'a1' }, authHeaders(token));
        expect(res.status).toBe(403); expect(JSON.parse(res.body).error).toBe('authorization_revoked');
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS request through two target lookups
      it('fences the effective session-only pairing even when a saved peer with the same fingerprint exists', async () => {
        const { port, token } = await startAndPair();
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('file-session-certificate'));
        expect((await request(port, 'POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' })).status).toBe(200);
        const sessionPeer = annexServer.sessionOnlyPeers()[0];
        expect(sessionPeer).toBeDefined();
        const originalPairing = sessionPeer.pairingId;
        let lookups = 0;
        vi.mocked(agentConfigModule.listDurable).mockImplementation(() => {
          if (++lookups === 2) sessionPeer.pairingId = 'replacement-session-pairing';
          return [{ id: 'a1', worktreePath: '/tmp/worktree' }] as never;
        });
        vi.mocked(projectFileOperation).mockImplementation(async (_root, _req, current, owner) => {
          expect(JSON.parse(JSON.parse(owner!)[1])[0]).toBe(originalPairing ?? null);
          await current();
          throw new Error('must not reach effect');
        });
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'saveCommit', path: 'a', agentId: 'a1' }, authHeaders(token));
        expect(res.status).toBe(403); expect(JSON.parse(res.body).error).toBe('authorization_revoked');
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners), pairs over HTTPS, then makes one fresh-handshake HTTPS request

      it.each(['persistent', 'session'] as const)('retires the original %s save authority on same-PIN renewal without changed trust scalars', async pairingMode => {
        const { port, token } = await startAndPair();
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('file-renew-certificate'));
        const pair = () => request(port, 'POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode });
        expect((await pair()).status).toBe(200);
        vi.mocked(projectFileOperation).mockImplementation(async (_root, _req, current) => {
          await current();
          expect((await pair()).status).toBe(200);
          current.check!();
          throw new Error('must not reach publication');
        });
        const response = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'saveCommit', path: 'a' }, authHeaders(token));
        expect(response.status).toBe(403); expect(JSON.parse(response.body).error).toBe('authorization_revoked');
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners), pairs over HTTPS, then re-pairs mid-request inside an HTTPS save

      it('keeps the same save owner across display-only peer updates', async () => {
        const { port, token } = await startAndPair();
        const owners: string[] = [];
        vi.mocked(projectFileOperation).mockImplementation(async (_root, _req, current, owner) => {
          owners.push(owner!);
          vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, alias: 'Renamed computer', lastSeen: 'later' } as never);
          await current(); current.check!(); return { state: 'unknown' };
        });
        for (let i = 0; i < 2; i++) expect((await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'saveStatus', path: 'a' }, authHeaders(token))).status).toBe(200);
        expect(owners).toHaveLength(2); expect(owners[0]).toBe(owners[1]);
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes two fresh-handshake HTTPS save-status requests

      it.skipIf(process.platform === 'win32').each([
        { pairingMode: 'persistent', change: 'renew' }, { pairingMode: 'session', change: 'renew' },
        { pairingMode: 'persistent', change: 'cosmetic' }, { pairingMode: 'session', change: 'cosmetic' },
      ] as const)('carries original $pairingMode authority to actual staged publication ($change)', async ({ pairingMode, change }) => {
        const { StagedFileSaves } = await import('./annex-staged-file-saves');
        const { fileVersion } = await import('./annex-file-identity');
        const folder = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'file-route-publication-')));
        const target = path.join(folder, 'draft.txt');
        const original = Buffer.from('original text\n'.repeat(50000));
        const draft = Buffer.from('approved update\n'.repeat(45000));
        const saves = new StagedFileSaves({ journalRoot: () => path.join(folder, 'journal'), inspect: async () => {} });
        try {
          await fsp.writeFile(target, original);
          const before = await fsp.stat(target);
          vi.mocked(projectStore.list).mockReturnValue(projectRows([{ ...PROJECT, path: folder }]));
          const { port, token } = await startAndPair();
          const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
          vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
          vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('file-route-publication-certificate'));
          const pair = () => request(port, 'POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode });
          expect((await pair()).status).toBe(200);
          let finalLookups = 0;
          vi.mocked(projectFileOperation).mockImplementation(async (_root, req, current, owner) => {
            if (req.op === 'saveBegin') saves.rememberRead(owner!, target, req.version!, req.readToken!);
            const fence = Object.assign(async () => {
              await current();
              if (req.op === 'saveCommit' && ++finalLookups === 3) {
                // The real service's last async boundary has finished. Its synchronous publication fence must still reject retirement.
                if (change === 'renew') expect((await pair()).status).toBe(200);
                else if (pairingMode === 'session') Object.assign(annexServer.sessionOnlyPeers()[0], { alias: 'Cosmetic rename', lastSeen: 'later' });
                else vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, alias: 'Cosmetic rename', lastSeen: 'later' } as never);
              }
            }, { check: current.check });
            const outcome = await saves.operation(target, req, owner!, fence);
            await current(); return outcome;
          });
          const session = nodeCrypto.randomUUID();
          const send = (op: Record<string, unknown>) => request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { path: 'draft.txt', session, ...op }, authHeaders(token));
          expect((await send({ op: 'saveBegin', total: draft.length, digest: nodeCrypto.createHash('sha256').update(draft).digest('hex'), version: fileVersion(before), readToken: nodeCrypto.randomUUID() })).status).toBe(200);
          for (let offset = 0; offset < draft.length; offset += 262144) expect((await send({ op: 'saveChunk', offset, data: draft.subarray(offset, offset + 262144).toString('base64') })).status).toBe(200);
          const response = await send({ op: 'saveCommit' });
          expect(finalLookups).toBe(3);
          if (change === 'renew') {
            expect(response.status).toBe(403);
            expect(await fsp.readFile(target)).toEqual(original);
            expect((await fsp.stat(target)).ino).toBe(before.ino);
          } else {
            expect(response.status).toBe(200); expect(JSON.parse(response.body).state).toBe('committed');
            expect(await fsp.readFile(target)).toEqual(draft);
            expect((await fsp.stat(target)).ino).not.toBe(before.ino);
          }
        } finally { await fsp.rm(folder, { recursive: true, force: true }); }
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners), writes ~700 KB to a real tempdir and uploads ~720 KB in 256 KiB HTTPS chunks to a real staged publication

      it('uses a registered selected worktree and fences changes during the operation', async () => {
        vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a1', worktreePath: '/tmp/worktree' }] as never);
        vi.mocked(projectFileOperation).mockImplementation(async (root, _req, current) => {
          expect(root).toBe('/tmp/worktree');
          vi.mocked(agentConfigModule.listDurable).mockReturnValue(noDurableAgents);
          await current();
          throw new Error('must not reach mutation');
        });
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'write', path: 'a', content: 'x', agentId: 'a1' }, authHeaders(token));
        expect(res.status).toBe(409); expect(JSON.parse(res.body).error).toBe('stale_target');
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS request
    });

    describe('GET /api/v1/projects/:id/files/tree', () => {
      it('returns file tree for existing project', async () => {
        const mockTree = [
          { name: 'src', type: 'directory', children: [{ name: 'index.ts', type: 'file' }] },
          { name: 'package.json', type: 'file' },
        ];
        vi.mocked(fileServiceModule.readTree).mockResolvedValue(mockTree as any);
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/tree', undefined, authHeaders(token));
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body).toEqual(mockTree);
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS tree request

      it('calls fileService.readTree with project path and default options', async () => {
        const { port, token } = await startAndPair();

        await request(port, 'GET', '/api/v1/projects/proj_1/files/tree', undefined, authHeaders(token));
        expect(fileServiceModule.readTree).toHaveBeenCalledWith(path.resolve('/tmp/test-project'), { depth: 2, includeHidden: false });
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS tree request

      it('passes query parameters (path, depth, includeHidden)', async () => {
        const { port, token } = await startAndPair();

        await request(port, 'GET', '/api/v1/projects/proj_1/files/tree?path=src&depth=5&includeHidden=true', undefined, authHeaders(token));
        expect(fileServiceModule.readTree).toHaveBeenCalledWith(path.resolve('/tmp/test-project', 'src'), { depth: 5, includeHidden: true });
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS tree request

      it('returns 404 for unknown project', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/unknown/files/tree', undefined, authHeaders(token));
        expect(res.status).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: 'project_not_found' });
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS tree request

      it('returns 403 for path traversal via ../ sequences', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/tree?path=../../etc', undefined, authHeaders(token));
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_traversal' });
        expect(fileServiceModule.readTree).not.toHaveBeenCalled();
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS tree request

      it('returns 403 for path traversal via sibling directory prefix', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/tree?path=../test-project-evil', undefined, authHeaders(token));
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_traversal' });
        expect(fileServiceModule.readTree).not.toHaveBeenCalled();
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS tree request

      it('returns 500 when fileService.readTree fails', async () => {
        vi.mocked(fileServiceModule.readTree).mockRejectedValue(new Error('EACCES: permission denied'));
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/tree', undefined, authHeaders(token));
        expect(res.status).toBe(500);
        expect(JSON.parse(res.body).error).toContain('permission denied');
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS tree request
    });

    describe('GET /api/v1/projects/:id/files/read', () => {
      it('returns file content for existing file', async () => {
        vi.mocked(fileServiceModule.readFile).mockResolvedValue('console.log("hello");');
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=src/index.ts', undefined, authHeaders(token));
        expect(res.status).toBe(200);
        expect(res.body).toBe('console.log("hello");');
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS read request

      it('calls fileService.readFile with resolved path', async () => {
        const { port, token } = await startAndPair();

        await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=src/index.ts', undefined, authHeaders(token));
        expect(fileServiceModule.readFile).toHaveBeenCalledWith(path.resolve('/tmp/test-project', 'src/index.ts'));
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS read request

      it('returns 400 when path parameter is missing', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read', undefined, authHeaders(token));
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_required' });
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS read request

      it('returns 404 for unknown project', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/unknown/files/read?path=x.ts', undefined, authHeaders(token));
        expect(res.status).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: 'project_not_found' });
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS read request

      it('returns 403 for path traversal via ../ sequences', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=../../etc/passwd', undefined, authHeaders(token));
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_traversal' });
        expect(fileServiceModule.readFile).not.toHaveBeenCalled();
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS read request

      it('returns 403 for path traversal via absolute path', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=/etc/passwd', undefined, authHeaders(token));
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_traversal' });
        expect(fileServiceModule.readFile).not.toHaveBeenCalled();
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS read request

      it('returns 404 when file does not exist (ENOENT)', async () => {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        vi.mocked(fileServiceModule.readFile).mockRejectedValue(err);
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=missing.ts', undefined, authHeaders(token));
        expect(res.status).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: 'file_not_found' });
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS read request

      it('returns 500 for non-ENOENT errors', async () => {
        vi.mocked(fileServiceModule.readFile).mockRejectedValue(new Error('EACCES: permission denied'));
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=secret.key', undefined, authHeaders(token));
        expect(res.status).toBe(500);
        expect(JSON.parse(res.body).error).toContain('permission denied');
      }, 10_000); // starts the real annex server (loopback TLS + pairing listeners) and makes one fresh-handshake HTTPS read request
    });
  });
});
