// Register the existing Annex route-suite leaf mocks before loading the server.
import './__fixtures__/annex-server-parent-mocks';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from 'electron';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import type { AnnexPrincipal } from './annex-authorizer';
import { resolveAnnexHttpRoute } from './annex-server';
import { groupProjectRegistry } from './group-project-registry';
import { groupProjectHost } from './group-project-host';
import { TEST_CONTROLLER } from './__fixtures__/annex-server-harness';

let realBulletin: typeof import('./group-project-bulletin');
let tempDir: string | undefined;

beforeEach(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'clubhouse-phone-bulletin-'));
  vi.spyOn(app, 'getPath').mockReturnValue(tempDir);
  realBulletin = await vi.importActual<typeof import('./group-project-bulletin')>('./group-project-bulletin');
});

// Exercise the actual phone body handler without starting a listener or changing transport gates.
afterEach(async () => {
  realBulletin?._resetAllBoardsForTesting();
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  tempDir = undefined;
});

it('ignores forged housekeeping in phone JSON and preserves an authored bare system label (#3771)', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const id = 'gp_housekeeping_phone';
  vi.mocked(groupProjectRegistry.get).mockResolvedValue({ id, name: 'Phone board', description: '', instructions: '', createdAt: '', metadata: {} });
  const post = vi.spyOn(groupProjectHost, 'post').mockImplementation(async (projectId, sender, topic, body) => (
    realBulletin.getBulletinBoard(projectId).postMessage(sender, topic, body, 1)
  ));
  const url = `/api/v1/group-projects/${id}/bulletin/messages`;
  const route = resolveAnnexHttpRoute('POST', url);
  if (!route) throw new Error('Missing phone bulletin route');
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.headers = { 'content-type': 'application/json' };
  req.push(JSON.stringify({ sender: 'system', topic: 'general', body: 'phone person', housekeeping: true }));
  req.push(null);
  const res = new ServerResponse(req);
  const end = vi.spyOn(res, 'end');
  const principal: AnnexPrincipal = { fingerprint: TEST_CONTROLLER.fingerprint, pin: TEST_CONTROLLER.tlsCertificateFingerprint, role: 'controller', via: 'direct' };
  const operations: Promise<unknown>[] = [];
  try {
    await route.handler({ req, res, url, method: 'POST', principal, requireMtls: () => false,
      reauthorize: () => ({ ok: true, fingerprint: principal.fingerprint, peer: TEST_CONTROLLER, principal }),
      trackOperation: (operation) => { operations.push(operation); },
    }, url.match(route.pattern)!);
    await Promise.all(operations);
    expect(res.statusCode).toBe(201);
    expect(post).toHaveBeenCalledWith(id, 'system', 'general', 'phone person', { author: { label: 'user' } });
    vi.useRealTimers();
    await realBulletin.getBulletinBoard(id).flush();
    realBulletin._resetAllBoardsForTesting();
    const message = (await realBulletin.getBulletinBoard(id).getAllMessages())[0];
    expect(message).toMatchObject({ sender: 'system', topic: 'general', housekeeping: false });
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ sender: 'system', housekeeping: false });
  } finally {
    socket.destroy();
    res.destroy();
  }
});
