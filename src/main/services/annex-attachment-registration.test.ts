import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as https from 'https';
import { generateKeyPairSync, createHash } from 'crypto';
import forge from 'node-forge';
import { MINIMAL_CHAT_CAPABILITIES, type AgentRuntime } from '../../shared/chat';
import type { AnnexPeer, DurableAgentConfig, Project } from '../../shared/types';

const fixture = vi.hoisted(() => ({
  root: '', attachments: '', bodyEntered: undefined as (() => void) | undefined,
  stage: undefined as 'readdir' | 'realpath' | undefined,
  stageEntered: undefined as (() => void) | undefined,
  stageRelease: undefined as Promise<void> | undefined,
}));
vi.mock('electron', async (original) => {
  const electron = await original<typeof import('electron')>();
  const fs = await import('fs');
  const os = await import('os');
  const path = await import('path');
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-upload-registration-'));
  return { ...electron, app: { ...electron.app, getPath: (name: string) => path.join(fixture.root, name) } };
});
vi.mock('bonjour-service', () => ({
  default: class {
    publish() { return { stop() {}, on() {} }; }
    destroy() {}
  },
}));
vi.mock('./annex-network-profile', async (original) => ({
  ...await original<typeof import('./annex-network-profile')>(),
  annexNetworkProfile: () => ({ host: '127.0.0.1', advertise: false }),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({
  resolveOrchestrator: vi.fn(),
  getAvailableOrchestrators: vi.fn(() => []),
  isHeadlessAgent: vi.fn(() => false),
  isAgentRunning: vi.fn(() => false),
  spawnAgent: vi.fn(),
  killAgent: vi.fn(),
  waitForAgentStopped: vi.fn(async () => true),
}));
vi.mock('fs', async (original) => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, promises: await import('fs/promises'), statSync: vi.fn(actual.statSync), fstatSync: vi.fn(actual.fstatSync), openSync: vi.fn(actual.openSync) };
});
vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      const result = await actual.readdir(...args);
      if (fixture.stage === 'readdir' && String(args[0]) === fixture.attachments) {
        fixture.stageEntered?.();
        await fixture.stageRelease;
      }
      return result;
    }) as typeof actual.readdir,
    realpath: (async (...args: Parameters<typeof actual.realpath>) => {
      const result = await actual.realpath(...args);
      if (fixture.stage === 'realpath' && String(args[0]).startsWith(`${fixture.attachments}${path.sep}`)) {
        fixture.stageEntered?.();
        await fixture.stageRelease;
      }
      return result;
    }) as typeof actual.realpath,
  };
});
vi.mock('./mobile-attachments', async (original) => {
  const actual = await original<typeof import('./mobile-attachments')>();
  return {
    ...actual,
    readCappedBody: (...args: Parameters<typeof actual.readCappedBody>) => {
      fixture.bodyEntered?.();
      return actual.readCappedBody(...args);
    },
  };
});

import { app } from 'electron';
import { appLog } from './log-service';
import * as agentConfig from './agent-config';
import * as annexServer from './annex-server';
import * as annexIdentity from './annex-identity';
import * as annexPeers from './annex-peers';
import * as annexTls from './annex-tls';
import * as projectStore from './project-store';
import { getBaseDirPath } from './base-dir';
import { registerChatRuntime, clearChatRuntimes } from './agent-runtime';
import { clearStagedAttachments, resolveAttachments } from './agent-runtime/chat-attachments';

const agent: DurableAgentConfig = {
  id: 'durable_upload_registration', name: 'upload target', color: 'indigo',
  createdAt: '2026-11-20T00:00:00.000Z', sandbox: 'read-only', approvalPolicy: 'untrusted',
};
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]);
const route = `/api/v1/mobile/agents/${agent.id}/attachments`;
let project: Project;
let primary: string;
let credentials: { cert: string; key: string };
let peer: AnnexPeer;
let running: boolean;
let runtime: AgentRuntime;

function clientCredentials() {
  const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const fingerprint = annexIdentity.computeFingerprint(publicKey);
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = annexTls.randomCertificateSerial();
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 86_400_000);
  certificate.setSubject([{ name: 'commonName', value: fingerprint }]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  const cert = forge.pki.certificateToPem(certificate);
  return { credentials: { cert, key: forge.pki.privateKeyToPem(keys.privateKey) }, publicKey, fingerprint };
}

// Real pinned TLS plus authoritative primary-file reads can exceed Vitest's 1s
// default on loaded Windows runners. The fixture holds the next stage explicitly;
// this is a failure budget, not a product latency requirement. Keep real fsync.
const UPLOAD_STAGE_BUDGET_MS = 10_000;

function upload(holdBody?: (finish: () => void, abort: () => void) => void) {
  const certificate = annexTls.getOrCreateCert(annexIdentity.getOrCreateIdentity());
  const pending = new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const request = https.request({
      host: '127.0.0.1', port: annexServer.getStatus().port, path: route, method: 'POST',
      ...credentials, ca: certificate.certPem, rejectUnauthorized: true, agent: false,
      checkServerIdentity: (_hostname, actual) => annexTls.sameCertificateFingerprint(
        actual.fingerprint256, annexTls.certificateFingerprint(certificate.certPem),
      ) ? undefined : new Error('Fixture server certificate changed'),
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length) },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(text) }));
    });
    request.on('error', reject);
    if (holdBody) {
      request.flushHeaders();
      holdBody(() => request.end(png), () => request.destroy(new Error('Fixture body aborted')));
    }
    else request.end(png);
  });
  // A held request can fail before the stage waiter runs. Observe it immediately;
  // callers still await the original rejecting promise, including during cleanup.
  void pending.catch(() => {});
  return pending;
}

async function waitForUploadStage(entered: () => boolean, pending: ReturnType<typeof upload>) {
  await Promise.race([
    vi.waitFor(() => expect(entered()).toBe(true), { timeout: UPLOAD_STAGE_BUDGET_MS }),
    pending.then((answer) => { throw new Error(`Upload finished before the held stage: ${JSON.stringify(answer)}`); }),
  ]);
}

async function savedFiles() {
  try { return (await fsp.readdir(fixture.attachments)).sort(); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

async function expectUploaded(answer?: Awaited<ReturnType<typeof upload>>) {
  const result = answer ?? await upload();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result).toMatchObject({ status: 200, body: { version: 1, bytes: png.length, mimeType: 'image/png', width: 3, height: 2 } });
  expect(typeof result.body.attachmentId).toBe('string');
  const content = await resolveAttachments(agent.id, [String(result.body.attachmentId)], { ...MINIMAL_CHAT_CAPABILITIES, images: true });
  expect(content[0].type).toBe('image');
  if (content[0].type !== 'image') throw new Error('Expected the staged PNG');
  expect(createHash('sha256').update(await fsp.readFile(content[0].path)).digest('hex'))
    .toBe(createHash('sha256').update(png).digest('hex'));
}

beforeAll(async () => {
  const client = clientCredentials();
  credentials = client.credentials;
  peer = {
    fingerprint: client.fingerprint, publicKey: client.publicKey,
    tlsCertificateFingerprint: annexTls.certificateFingerprint(credentials.cert),
    alias: 'fixture controller', icon: 'computer', color: 'indigo', role: 'controller',
    pairedAt: '2026-11-20T00:00:00.000Z', lastSeen: '2026-11-20T00:00:00.000Z',
  };
  project = { id: 'upload-project', name: 'upload project', path: path.join(fixture.root, 'project') };
  primary = path.join(project.path, '.clubhouse', 'agents.json');
  fixture.attachments = path.join(app.getPath('userData'), 'chat-attachments', agent.id);
  await fsp.mkdir(path.dirname(primary), { recursive: true });
  await fsp.mkdir(app.getPath('userData'), { recursive: true });
  await fsp.mkdir(getBaseDirPath(), { recursive: true });
});

beforeEach(async () => {
  fixture.bodyEntered = undefined;
  fixture.stage = undefined;
  fixture.stageEntered = undefined;
  fixture.stageRelease = undefined;
  agentConfig.clearAgentConfigCache();
  await agentConfig.settleAgentsFileChecksForTests();
  await fsp.writeFile(primary, JSON.stringify([agent]));
  await fsp.writeFile(path.join(getBaseDirPath(), 'projects.json'), JSON.stringify({ version: 1, projects: [project] }));
  annexPeers.addPeer(peer);
  await agentConfig.initializeDurableProject(project.path);
  await agentConfig.flushAgentConfig(project.path);
  await agentConfig.settleAgentsFileChecksForTests();
  running = true;
  runtime = {
    kind: 'chat', agentId: agent.id, isRunning: () => running, getState: () => 'idle',
    getSessionId: () => 'fixture-session', getNativeSessionId: () => undefined,
    getCapabilities: () => ({ ...MINIMAL_CHAT_CAPABILITIES, images: true }),
    sendMessage: vi.fn(async () => ({ delivery: 'prompt' as const })),
    interrupt: async () => {}, stop: async () => {}, clearContext: async () => {}, compact: async () => {},
    respondPermission: async () => {}, answerQuestion: async () => {},
    readTranscript: async () => ({ kind: 'chat', events: [] }),
    onStateChange: () => () => {}, onExit: () => () => {},
  };
  registerChatRuntime(runtime);
  annexServer.start();
  await vi.waitFor(() => expect(annexServer.getStatus().port).toBeGreaterThan(0));
  expect(await projectStore.list()).toEqual([project]);
});

afterEach(async () => {
  annexServer.stop();
  clearChatRuntimes();
  clearStagedAttachments();
  agentConfig.clearAgentConfigCache();
  await agentConfig.settleAgentsFileChecksForTests();
  vi.restoreAllMocks();
});

afterAll(async () => {
  annexIdentity.resetForTests();
  annexTls.resetForTests();
  annexPeers.resetForTests();
  await fsp.rm(fixture.root, { recursive: true, force: true });
});

/**
 * How long the eviction below may take to show. An fs.watch event can be late
 * under load (measured 0.8s to over 3s on macOS, and sometimes it never comes), so the
 * product also re-checks agents.json every AGENTS_FILE_CHECK_INTERVAL_MS and evicts then.
 * Either is a real eviction; the default 1s wait took neither reliably (#3849).
 */
const EVICTION_BUDGET_MS = agentConfig.AGENTS_FILE_CHECK_INTERVAL_MS * 2;

describe('authoritative attachment registration (#3715), direct pinned HTTPS only', { timeout: UPLOAD_STAGE_BUDGET_MS + 10_000 }, () => {
  it('uploads exact bytes from an initialized but cold durable cache without warming it', async () => {
    agentConfig.clearAgentConfigCache(project.path);
    expect(agentConfig.peekCachedDurableConfig(project.path, agent.id)).toBeNull();
    await expectUploaded();
    expect(agentConfig.peekCachedDurableConfig(project.path, agent.id)).toBeNull();
  });

  it('keeps an unchanged registration usable after a real benign watcher eviction', async () => {
    // Explicit initialization is a control, not a request-side cache warm.
    await agentConfig.initializeDurableProject(project.path);
    expect(agentConfig.peekCachedDurableConfig(project.path, agent.id)).not.toBeNull();
    await expectUploaded();
    const before = JSON.parse(await fsp.readFile(primary, 'utf8'));
    await fsp.appendFile(primary, '\n');
    await vi.waitFor(() => expect(agentConfig.peekCachedDurableConfig(project.path, agent.id)).toBeNull(), { timeout: EVICTION_BUDGET_MS });
    expect(JSON.parse(await fsp.readFile(primary, 'utf8'))).toEqual(before);
    await expectUploaded();
    expect(agentConfig.peekCachedDurableConfig(project.path, agent.id)).toBeNull();
  }, EVICTION_BUDGET_MS + 10_000);

  it('uploads unchanged image bytes from a large, cold primary registration file', async () => {
    const others = Array.from({ length: 400 }, (_, index) => ({ ...agent, id: `durable_other_${index}`, name: `other ${index}` }));
    await fsp.writeFile(primary, JSON.stringify([agent, ...others]));
    agentConfig.clearAgentConfigCache(project.path);
    await expectUploaded();
    expect(agentConfig.peekCachedDurableConfig(project.path, agent.id)).toBeNull();
  });

  it.each(['unchanged', 'removed', 'new epoch', 'corrupt', 'duplicate ids'] as const)(
    'checks the current primary when an atomic %s rewrite overlaps registration acquisition',
    async (change) => {
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      let installed = false;
      let replaced = false;
      const replace = async () => {
        const records = change === 'removed' ? [] : [{ ...agent, name: 'renamed',
          createdAt: change === 'new epoch' ? '2026-11-21T00:00:00.000Z' : agent.createdAt }];
        await actual.writeFile(`${primary}.rewrite`, change === 'corrupt' ? '{corrupt primary'
          : JSON.stringify(change === 'duplicate ids' ? [agent, agent] : records));
        await actual.rename(`${primary}.rewrite`, primary);
        replaced = true;
      };
      vi.mocked(fsp.open).mockImplementation(async (...args) => {
        const handle = await actual.open(...args);
        if (args[0] === primary && !installed) {
          installed = true;
          if (process.platform === 'win32') {
            // Windows refuses replacement while this descriptor is open. Replace
            // at its actual close boundary, before the final authority check.
            const close = handle.close.bind(handle);
            vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); await replace(); });
          } else {
            const read = handle.readFile.bind(handle);
            vi.spyOn(handle, 'readFile').mockImplementation(async () => {
              const bytes = await read();
              await replace();
              return bytes;
            });
          }
        }
        return handle;
      });
      const actualSync = await vi.importActual<typeof import('fs')>('fs');
      const checks: unknown[] = [];
      const record = (source: string, snapshot: fs.Stats | fs.BigIntStats) => {
        checks.push({ source, dev: String(snapshot.dev), ino: String(snapshot.ino),
          size: String(snapshot.size), mode: String(snapshot.mode),
          mtime: String(snapshot.mtimeMs), ctime: String(snapshot.ctimeMs),
          ...('mtimeNs' in snapshot && { mtimeNs: String(snapshot.mtimeNs), ctimeNs: String(snapshot.ctimeNs) }) });
      };
      vi.mocked(fs.statSync).mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
        const snapshot = actualSync.statSync(...args);
        record('stat', snapshot);
        return snapshot;
      }) as typeof fs.statSync);
      vi.mocked(fs.fstatSync).mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
        const snapshot = actualSync.fstatSync(...args);
        record('fstat', snapshot);
        return snapshot;
      }) as typeof fs.fstatSync);
      const before = await savedFiles();
      const answer = await upload();
      expect(replaced).toBe(true);
      const refusals = vi.mocked(appLog).mock.calls
        .filter(([scope, , message]) => scope === 'core:agent-config' && message === 'Cannot verify durable registration for an effect')
        .map(([, , , details]) => details?.meta?.reason).filter((reason) => typeof reason === 'string');
      expect(answer.status, JSON.stringify({ checks, refusals }))
        .toBe(change === 'unchanged' ? 200 : 404);
      if (change === 'unchanged') await expectUploaded(answer);
      else {
        expect(answer).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
        expect(await savedFiles()).toEqual(before);
      }
    },
  );

  it.runIf(process.platform !== 'win32').each(['unchanged', 'removed', 'new epoch', 'corrupt', 'duplicate ids'] as const)(
    'checks a stable current registration when an atomic %s replacement overlaps the synchronous snapshot',
    async (change) => {
      const actual = await vi.importActual<typeof import('fs')>('fs');
      const before = await savedFiles();
      let replaced = false;
      vi.mocked(fs.fstatSync).mockImplementation(((...args: Parameters<typeof actual.fstatSync>) => {
        const snapshot = actual.fstatSync(...args);
        if (!replaced) {
          const records = change === 'removed' ? [] : [{ ...agent, name: 'renamed',
            createdAt: change === 'new epoch' ? '2026-11-21T00:00:00.000Z' : agent.createdAt }];
          actual.writeFileSync(`${primary}.rewrite`, change === 'corrupt' ? '{corrupt primary'
            : JSON.stringify(change === 'duplicate ids' ? [agent, agent] : records));
          // Reproduce a libuv rename completing while the JS guard holds the old
          // descriptor. Windows's held-file refusal is exercised separately.
          actual.renameSync(`${primary}.rewrite`, primary);
          replaced = true;
        }
        return snapshot;
      }) as typeof actual.fstatSync);
      const answer = await upload();
      expect(replaced).toBe(true);
      if (change === 'unchanged') await expectUploaded(answer);
      else {
        expect(answer).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
        expect(await savedFiles()).toEqual(before);
      }
    },
  );

  it.runIf(process.platform !== 'win32')('refuses an unprovable primary after two moving snapshots without staging an image', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs');
    const before = await savedFiles();
    let replaceNext = false;
    let replacements = 0;
    vi.mocked(fs.openSync).mockImplementation(((...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      if (args[0] === primary) replaceNext = true;
      return fd;
    }) as typeof actual.openSync);
    vi.mocked(fs.fstatSync).mockImplementation(((...args: Parameters<typeof actual.fstatSync>) => {
      const snapshot = actual.fstatSync(...args);
      if (replaceNext) {
        replaceNext = false;
        actual.writeFileSync(`${primary}.rewrite`, JSON.stringify([{ ...agent, name: `moving-${++replacements}` }]));
        actual.renameSync(`${primary}.rewrite`, primary);
      }
      return snapshot;
    }) as typeof actual.fstatSync);
    expect(await upload()).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
    expect(replacements).toBe(2);
    expect(await savedFiles()).toEqual(before);
  });

  it.runIf(process.platform === 'win32').each(['primary', 'backup'] as const)(
    'persists a real save after a reader releases the held %s file on Windows',
    async (which) => {
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      const original = await actual.readFile(primary);
      const destination = which === 'primary' ? primary : `${primary}.bak`;
      const heldBefore = which === 'backup' ? Buffer.from(JSON.stringify([{ ...agent, name: 'older backup' }])) : original;
      if (which === 'backup') await actual.writeFile(destination, heldBefore);
      const held = await actual.open(destination, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      let blocked!: () => void;
      const sharingRefusal = new Promise<void>((resolve) => { blocked = resolve; });
      const attempts: Array<[string, string]> = [];
      let committed = 0;
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (to === destination) attempts.push([String(from), String(to)]);
        try {
          await actual.rename(from, to);
          if (to === destination) committed++;
        }
        catch (error) {
          if (to === destination && ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) blocked();
          throw error;
        }
      });
      await agentConfig.updateDurable(project.path, agent.id, { name: 'saved while a registration reader was active' });
      const saving = agentConfig.flushAgentConfig(project.path);
      void saving.catch(() => {});
      try {
        await Promise.race([
          sharingRefusal,
          saving.then(() => { throw new Error('Expected the real held handle to block the first rename'); }),
        ]);
        expect(fs.readFileSync(destination)).toEqual(heldBefore);
        await held.close();
        await saving;
        expect(attempts.length).toBeGreaterThanOrEqual(2);
        expect(committed).toBe(1);
        expect(attempts.every(([from, to]) => from === attempts[0][0] && to === destination)).toBe(true);
        expect(JSON.parse(await actual.readFile(primary, 'utf8'))).toEqual(JSON.parse(original.toString('utf8')).map((record: DurableAgentConfig) => ({ ...record, name: 'saved while a registration reader was active' })));
        expect(await actual.readFile(`${primary}.bak`)).toEqual(original);
      } finally { await held.close(); await saving.catch(() => {}); }
    },
  );

  it.runIf(process.platform === 'win32').each(['EPERM', 'EACCES', 'EBUSY'])(
    'retries transient %s using the same primary bytes and rename destination',
    async (code) => {
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      const original: DurableAgentConfig[] = JSON.parse(await actual.readFile(primary, 'utf8'));
      const sources: string[] = [];
      const failure = Object.assign(new Error('Fixture sharing refusal'), { code });
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (to === primary) {
          sources.push(String(from));
          if (sources.length < 3) throw failure;
        }
        await actual.rename(from, to);
      });
      await agentConfig.updateDurable(project.path, agent.id, { name: 'saved after sharing refusals' });
      await agentConfig.flushAgentConfig(project.path);
      expect(sources).toHaveLength(3);
      expect(new Set(sources).size).toBe(1);
      expect(JSON.parse(await actual.readFile(primary, 'utf8'))).toEqual(original.map((record) => ({ ...record, name: 'saved after sharing refusals' })));
    },
  );

  it.runIf(process.platform === 'win32')('bounds a permanently refused primary rename and preserves the existing file', async () => {
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const original = await actual.readFile(primary);
    const failure = Object.assign(new Error('Fixture permanent sharing refusal'), { code: 'EPERM' });
    let attempts = 0;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (to === primary) { attempts++; throw failure; }
      await actual.rename(from, to);
    });
    await agentConfig.updateDurable(project.path, agent.id, { name: 'cannot yet be saved' });
    await expect(agentConfig.flushAgentConfig(project.path)).rejects.toBe(failure);
    expect(attempts).toBe(7);
    agentConfig.clearAgentConfigCache(project.path);
    expect(await actual.readFile(primary)).toEqual(original);
  });

  it.runIf(process.platform === 'win32').each(['primary', 'backup'] as const)(
    'rechecks creation storage authority before retrying the %s rename',
    async (which) => {
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      const original = await actual.readFile(primary);
      const destination = which === 'primary' ? primary : `${primary}.bak`;
      if (which === 'backup') await actual.writeFile(destination, original);
      let refused = false;
      let attempts = 0;
      const revoked = new Error('Fixture storage authority changed');
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (to === destination) {
          attempts++;
          refused = true;
          throw Object.assign(new Error('Fixture sharing refusal'), { code: 'EPERM' });
        }
        await actual.rename(from, to);
      });
      await agentConfig.updateDurable(project.path, agent.id, { name: 'guarded edit' });
      const saving = agentConfig.withDurableCreationGit({
        assertCurrent: async () => { if (refused && which === 'primary') throw revoked; },
        assertConsent: () => {},
        assertFilesystem: () => { if (refused) throw revoked; },
        operation: { importId: 'fixture-import', requestId: 'fixture-request', key: 'fixture-creation', state: 'completed' },
        run: async () => '', preserveOnFailure: true,
      }, () => agentConfig.flushAgentConfig(project.path));
      if (which === 'primary') await expect(saving).rejects.toBe(revoked);
      else await expect(saving).rejects.toThrow('backup storage changed');
      expect(attempts).toBe(1);
      expect(await actual.readFile(destination)).toEqual(original);
    },
  );

  it('retries a failed deferred flush without another mutation and persists the edit', async () => {
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const original = await actual.readFile(primary);
    let attempts = 0;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (to === primary && ++attempts === 1) throw Object.assign(new Error('Fixture transient write failure'), { code: 'EIO' });
      await actual.rename(from, to);
    });
    await agentConfig.updateDurable(project.path, agent.id, { name: 'saved by the scheduled retry' });
    await vi.waitFor(() => {
      expect(JSON.parse(fs.readFileSync(primary, 'utf8'))).toEqual(JSON.parse(original.toString('utf8')).map((record: DurableAgentConfig) => ({ ...record, name: 'saved by the scheduled retry' })));
    }, { timeout: UPLOAD_STAGE_BUDGET_MS });
    // The observed disk change proves the automatic retry ran. Drain its backup
    // work before the fixture is reset; don't let a successful poll race teardown.
    await agentConfig.flushAgentConfig(project.path);
    expect(attempts).toBe(2);
    expect(await actual.readFile(`${primary}.bak`)).toEqual(original);
  });

  it('shutdown flush bypasses a failed write backoff and drains the dirty edit', async () => {
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const original: DurableAgentConfig[] = JSON.parse(await actual.readFile(primary, 'utf8'));
    let attempts = 0;
    const failure = Object.assign(new Error('Fixture transient write failure'), { code: 'EIO' });
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (to === primary && ++attempts === 1) throw failure;
      await actual.rename(from, to);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await agentConfig.updateDurable(project.path, agent.id, { name: 'saved by shutdown' });
      await expect(agentConfig.flushAgentConfig(project.path)).rejects.toBe(failure);
      expect(attempts).toBe(1);
      await agentConfig.flushAllAgentConfigs();
      expect(attempts).toBe(2);
      expect(JSON.parse(await actual.readFile(primary, 'utf8'))).toEqual(original.map((record) => ({ ...record, name: 'saved by shutdown' })));
    } finally { vi.useRealTimers(); }
  });

  it.each(['io', 'policy', 'creation', 'exhausted'] as const)(
    'shutdown drains a joined pending %s flush with its own bounded retry policy',
    async (kind) => {
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      const original = await actual.readFile(primary);
      const failure = Object.assign(new Error('Fixture held flush refusal'), { code: kind === 'policy' ? 'POLICY_REFUSED' : 'EIO' });
      let entered!: () => void;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      let attempts = 0;
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (to === primary) {
          attempts++;
          if (attempts === 1) { entered(); await held; throw failure; }
          if (kind === 'exhausted') throw failure;
        }
        await actual.rename(from, to);
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let pending: Promise<void> | undefined;
      let shutdown: Promise<void> | undefined;
      try {
        await agentConfig.updateDurable(project.path, agent.id, { name: 'joined by shutdown' });
        pending = kind === 'creation' ? agentConfig.withDurableCreationGit({
          assertCurrent: async () => {}, assertConsent: () => {}, assertFilesystem: () => {},
          operation: { importId: 'fixture-import', requestId: 'fixture-request', key: 'fixture-creation', state: 'completed' },
          run: async () => '', preserveOnFailure: true,
        }, () => agentConfig.flushAgentConfig(project.path)) : agentConfig.flushAgentConfig(project.path);
        void pending.catch(() => {});
        await started;
        shutdown = agentConfig.flushAllAgentConfigs();
        void shutdown.catch(() => {});
        release();
        await expect(pending).rejects.toBe(failure);
        if (kind === 'io') {
          // No fake time advances: the shutdown drain must not wait for backoff.
          await shutdown;
          expect(attempts).toBe(2);
          expect(JSON.parse(await actual.readFile(primary, 'utf8'))).toEqual(
            JSON.parse(original.toString('utf8')).map((record: DurableAgentConfig) => ({ ...record, name: 'joined by shutdown' })),
          );
        } else {
          const expectedKind = kind === 'exhausted' ? 'io' : kind;
          await expect(shutdown).rejects.toMatchObject({
            name: 'AgentConfigFlushError', errors: [failure],
            failures: [{ projectPath: project.path, kind: expectedKind, error: failure, attempts: kind === 'exhausted' ? 5 : 1 }],
          });
          expect(attempts).toBe(kind === 'exhausted' ? 5 : 1);
          expect(await actual.readFile(primary)).toEqual(original);
        }
      } finally {
        release();
        await Promise.allSettled([pending, shutdown]);
        vi.useRealTimers();
      }
    },
  );

  it('shutdown waits for a second dirty project before surfacing the first project refusal', async () => {
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const otherRoot = path.join(fixture.root, 'other-shutdown-project');
    const otherPrimary = path.join(otherRoot, '.clubhouse', 'agents.json');
    const otherAgent = { ...agent, id: 'durable_other_shutdown' };
    await actual.mkdir(path.dirname(otherPrimary), { recursive: true });
    await actual.writeFile(otherPrimary, JSON.stringify([otherAgent]));
    await agentConfig.initializeDurableProject(otherRoot);
    await agentConfig.flushAgentConfig(otherRoot);
    const failure = Object.assign(new Error('Fixture policy refusal'), { code: 'POLICY_REFUSED' });
    let releaseFirst!: () => void, releaseSecond!: () => void;
    let enterFirst!: () => void, enterSecond!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondHeld = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const firstEntered = new Promise<void>((resolve) => { enterFirst = resolve; });
    const secondEntered = new Promise<void>((resolve) => { enterSecond = resolve; });
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (to === primary) { enterFirst(); await firstHeld; throw failure; }
      if (to === otherPrimary) { enterSecond(); await secondHeld; }
      await actual.rename(from, to);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let pending: Promise<void> | undefined, shutdown: Promise<void> | undefined;
    try {
      await agentConfig.updateDurable(project.path, agent.id, { name: 'refused first' });
      await agentConfig.updateDurable(otherRoot, otherAgent.id, { name: 'persisted second' });
      pending = agentConfig.flushAgentConfig(project.path);
      void pending.catch(() => {});
      await firstEntered;
      shutdown = agentConfig.flushAllAgentConfigs();
      let settled = false;
      void shutdown.then(() => { settled = true; }, () => { settled = true; });
      await secondEntered;
      releaseFirst();
      await expect(pending).rejects.toBe(failure);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      releaseSecond();
      await expect(shutdown).rejects.toMatchObject({
        name: 'AgentConfigFlushError', errors: [failure],
        failures: [expect.objectContaining({ projectPath: project.path, kind: 'policy', attempts: 1 })],
      });
      expect(JSON.parse(await actual.readFile(otherPrimary, 'utf8'))).toEqual([{ ...otherAgent, name: 'persisted second' }]);
    } finally {
      releaseFirst(); releaseSecond();
      await Promise.allSettled([pending, shutdown]);
      vi.useRealTimers();
    }
  });

  it('shutdown aggregates distinct creation and policy refusals after draining both projects', async () => {
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const otherRoot = path.join(fixture.root, 'other-shutdown-project');
    const otherPrimary = path.join(otherRoot, '.clubhouse', 'agents.json');
    const otherAgent = { ...agent, id: 'durable_other_shutdown' };
    await actual.mkdir(path.dirname(otherPrimary), { recursive: true });
    await actual.writeFile(otherPrimary, JSON.stringify([otherAgent]));
    await agentConfig.initializeDurableProject(otherRoot);
    await agentConfig.flushAgentConfig(otherRoot);
    const creationFailure = Object.assign(new Error('Fixture creation refusal'), { code: 'EIO' });
    const policyFailure = Object.assign(new Error('Fixture policy refusal'), { code: 'POLICY_REFUSED' });
    let entered!: () => void, release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const attempts = { first: 0, second: 0 };
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (to === primary) { attempts.first++; entered(); await held; throw creationFailure; }
      if (to === otherPrimary) { attempts.second++; throw policyFailure; }
      await actual.rename(from, to);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let pending: Promise<void> | undefined, shutdown: Promise<void> | undefined;
    try {
      await agentConfig.updateDurable(project.path, agent.id, { name: 'creation must not replay' });
      await agentConfig.updateDurable(otherRoot, otherAgent.id, { name: 'policy must not replay' });
      pending = agentConfig.withDurableCreationGit({
        assertCurrent: async () => {}, assertConsent: () => {}, assertFilesystem: () => {},
        operation: { importId: 'fixture-import', requestId: 'fixture-request', key: 'fixture-creation', state: 'completed' },
        run: async () => '', preserveOnFailure: true,
      }, () => agentConfig.flushAgentConfig(project.path));
      void pending.catch(() => {});
      await started;
      shutdown = agentConfig.flushAllAgentConfigs();
      void shutdown.catch(() => {});
      release();
      await expect(pending).rejects.toBe(creationFailure);
      // Both projects drain concurrently, so failures arrive in completion order.
      const aggregated = await shutdown.then(() => undefined, (error: unknown) => error) as { name?: string; errors?: unknown[]; failures?: unknown[] } | undefined;
      expect(aggregated?.name).toBe('AgentConfigFlushError');
      expect(aggregated?.errors).toHaveLength(2);
      expect(aggregated?.errors).toEqual(expect.arrayContaining([creationFailure, policyFailure]));
      expect(aggregated?.failures).toHaveLength(2);
      expect(aggregated?.failures).toEqual(expect.arrayContaining([
        expect.objectContaining({ projectPath: project.path, kind: 'creation', error: creationFailure, attempts: 1 }),
        expect.objectContaining({ projectPath: otherRoot, kind: 'policy', error: policyFailure, attempts: 1 }),
      ]));
      expect(attempts).toEqual({ first: 1, second: 1 });
    } finally {
      release();
      await Promise.allSettled([pending, shutdown]);
      vi.useRealTimers();
    }
  });

  it.each(['body', 'staging'] as const)('keeps its registration through a benign atomic rewrite during %s', async (phase) => {
    let entered = false;
    let release = () => {};
    let pending: ReturnType<typeof upload>;
    if (phase === 'body') {
      fixture.bodyEntered = () => { entered = true; };
      pending = upload((finish) => { release = finish; });
    } else {
      fixture.stage = 'readdir';
      fixture.stageEntered = () => { entered = true; };
      fixture.stageRelease = new Promise<void>((resolve) => { release = resolve; });
      pending = upload();
    }
    try {
      await waitForUploadStage(() => entered, pending);
      fs.writeFileSync(`${primary}.rewrite`, JSON.stringify([{ ...agent, name: 'updated name' }]));
      fs.renameSync(`${primary}.rewrite`, primary);
      release();
      await expectUploaded(await pending);
    } finally { release(); fixture.stage = undefined; await pending.catch(() => {}); }
  });

  it('refuses project removal while the real registration lookup is awaiting', async () => {
    const read = agentConfig.peekDurableConfigs;
    const before = await savedFiles();
    let entered = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(agentConfig, 'peekDurableConfigs').mockImplementation(async (projectPath) => {
      const records = await read(projectPath);
      if (projectPath === project.path) { entered = true; await held; }
      return records;
    });
    const pending = upload();
    try {
      await waitForUploadStage(() => entered, pending);
      await projectStore.remove(project.id);
      release();
      expect(await pending).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
      expect(await savedFiles()).toEqual(before);
    } finally { release(); await pending.catch(() => {}); }
  });

  it('closes its registration lease after an actual body abort, without stranding later uploads', async () => {
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const acquired = vi.spyOn(agentConfig, 'readDurableRegistrationLease');
    let opened: fsp.FileHandle | undefined;
    vi.mocked(fsp.open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args);
      if (args[0] === primary) opened = handle;
      return handle;
    });
    let entered = false;
    let abort = () => {};
    fixture.bodyEntered = () => { entered = true; };
    const pending = upload((_finish, stop) => { abort = stop; });
    const failed = expect(pending).rejects.toThrow('Fixture body aborted');
    try {
      await waitForUploadStage(() => entered, pending);
      expect(opened).toBeDefined();
      expect(opened?.fd).toBe(-1);
      const result = acquired.mock.results[0];
      if (result?.type !== 'return') throw new Error('Expected a completed registration read');
      const lease = await result.value;
      if (!lease) throw new Error('Expected an acquired registration lease');
      abort();
      await failed;
      await vi.waitFor(() => expect(lease.isCurrent()).toBe(false));
      await expectUploaded();
    } finally { abort(); await pending.catch(() => {}); }
  });

  const changes = [
    { name: 'removed', status: 404, code: 'agent_not_found', change: () => fs.writeFileSync(primary, '[]') },
    { name: 'disposed', status: 404, code: 'agent_not_found', change: () => fs.writeFileSync(primary, JSON.stringify([{ ...agent, disposedAt: '2026-11-21' }])) },
    { name: 'primary-corrupt', status: 404, code: 'agent_not_found', change: () => fs.writeFileSync(primary, '{corrupt primary') },
    {
      name: 'primary-unreadable', status: 404, code: 'agent_not_found',
      change: () => { vi.mocked(fs.openSync).mockImplementationOnce(() => { throw Object.assign(new Error('Fixture primary unreadable'), { code: 'EACCES' }); }); },
    },
    {
      name: 'delete-recreate with a new registration epoch', status: 404, code: 'agent_not_found',
      change: () => { fs.unlinkSync(primary); fs.writeFileSync(primary, JSON.stringify([{ ...agent, createdAt: '2026-11-21T00:00:00.000Z' }])); },
    },
    {
      name: 'project-pending', status: 404, code: 'agent_not_found',
      change: () => { vi.spyOn(projectStore, 'projectRegistryMutationState').mockReturnValue({ ...projectStore.projectRegistryMutationState(), pending: true }); },
    },
    { name: 'project-removed', status: 404, code: 'agent_not_found', change: () => projectStore.remove(project.id) },
    { name: 'authorization-revoked', status: 403, code: 'authorization_revoked', change: () => { annexPeers.removePeer(peer.fingerprint); } },
    { name: 'runtime-replaced', status: 409, code: 'not_chat', change: () => { registerChatRuntime({ ...runtime }); } },
    { name: 'runtime-stopped', status: 409, code: 'not_chat', change: () => { running = false; } },
    { name: 'images-disabled', status: 409, code: 'images_not_supported', change: () => { runtime.getCapabilities = () => ({ ...MINIMAL_CHAT_CAPABILITIES, images: false }); } },
  ];

  describe.each(['body', 'staging'] as const)('registration changes during real %s awaits', (phase) => {
    it.each(changes)('refuses $name and leaves no staged image', async ({ status, code, change }) => {
      const before = await savedFiles();
      let entered = false;
      let release = () => {};
      let pending: ReturnType<typeof upload>;
      if (phase === 'body') {
        fixture.bodyEntered = () => { entered = true; };
        pending = upload((finish) => { release = finish; });
      } else {
        fixture.stage = 'readdir';
        fixture.stageEntered = () => { entered = true; };
        fixture.stageRelease = new Promise<void>((resolve) => { release = resolve; });
        pending = upload();
      }
      try {
        await waitForUploadStage(() => entered, pending);
        await change();
        const primaryAfterChange = fs.readFileSync(primary);
        release();
        expect(await pending).toMatchObject({ status, body: { version: 1, error: code } });
        expect(fs.readFileSync(primary)).toEqual(primaryAfterChange);
        fixture.stage = undefined;
        expect(await savedFiles()).toEqual(before);
      } finally { release(); fixture.stage = undefined; await pending.catch(() => {}); }
    });
  });

  it.each(changes.filter((change) => ['disposed', 'authorization-revoked', 'runtime-replaced'].includes(change.name)))(
    'discards a written image when $name wins before staging publication',
    async ({ status, code, change }) => {
      const before = await savedFiles();
      let entered = false;
      let release = () => {};
      fixture.stage = 'realpath';
      fixture.stageEntered = () => { entered = true; };
      fixture.stageRelease = new Promise<void>((resolve) => { release = resolve; });
      const pending = upload();
      try {
        await waitForUploadStage(() => entered, pending);
        expect(fs.readdirSync(fixture.attachments)).toHaveLength(before.length + 1);
        await change();
        release();
        expect(await pending).toMatchObject({ status, body: { error: code } });
        fixture.stage = undefined;
        expect(await savedFiles()).toEqual(before);
      } finally { release(); fixture.stage = undefined; await pending.catch(() => {}); }
    },
  );

  it.each(['corrupt', 'duplicate ids', 'unreadable'] as const)(
    'refuses a %s primary despite a healthy backup, without recovery writes',
    async (failure) => {
      const backup = `${primary}.bak`;
      fs.writeFileSync(backup, JSON.stringify([agent]));
      if (failure === 'corrupt') fs.writeFileSync(primary, '{corrupt primary');
      else if (failure === 'duplicate ids') fs.writeFileSync(primary, JSON.stringify([agent, agent]));
      else vi.mocked(fsp.open).mockRejectedValueOnce(Object.assign(new Error('Fixture primary unreadable'), { code: 'EACCES' }));
      const primaryBefore = fs.readFileSync(primary);
      const backupBefore = fs.readFileSync(backup);
      const imagesBefore = await savedFiles();
      expect(await upload()).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
      expect(fs.readFileSync(primary)).toEqual(primaryBefore);
      expect(fs.readFileSync(backup)).toEqual(backupBefore);
      expect(await savedFiles()).toEqual(imagesBefore);
    },
  );

  it('an unflushed local removal revokes its still-unchanged primary-file lease', async () => {
    const lease = await agentConfig.readDurableRegistrationLease(project.path, agent.id, agent.createdAt);
    expect(lease).not.toBeNull();
    if (!lease) throw new Error('Expected a verified registration lease');
    const before = fs.readFileSync(primary);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(lease.isCurrent()).toBe(true);
      expect(await agentConfig.deleteUnregister(project.path, agent.id)).toMatchObject({ ok: true });
      expect(fs.readFileSync(primary)).toEqual(before);
      expect(lease.isCurrent()).toBe(false);
      agentConfig.clearAgentConfigCache(project.path);
      await agentConfig.initializeDurableProject(project.path);
      expect(agentConfig.peekCachedDurableConfig(project.path, agent.id)).not.toBeNull();
      expect(lease.isCurrent()).toBe(false);
    } finally {
      await lease.close();
      await agentConfig.flushAgentConfig(project.path);
      vi.useRealTimers();
    }
  });

  it.each(['changed registration', 'benign appended byte'] as const)(
    'checks primary bytes for %s even with indistinguishable metadata',
    async (change) => {
      const lease = await agentConfig.readDurableRegistrationLease(project.path, agent.id, agent.createdAt);
      expect(lease).not.toBeNull();
      if (!lease) throw new Error('Expected a verified registration lease');
      const actual = await vi.importActual<typeof import('fs')>('fs');
      const before = actual.statSync(primary, { bigint: true });
      vi.mocked(fs.statSync).mockImplementation(((...args: Parameters<typeof actual.statSync>) =>
        args[0] === primary ? before : actual.statSync(...args)) as typeof actual.statSync);
      vi.mocked(fs.fstatSync).mockReturnValue(before);
      try {
        expect(lease.isCurrent()).toBe(true);
        const text = actual.readFileSync(primary, 'utf8');
        if (change === 'changed registration') {
          actual.writeFileSync(primary, text.replace(agent.createdAt, '2026-11-21T00:00:00.000Z'));
          expect(actual.statSync(primary, { bigint: true }).size).toBe(before.size);
        } else {
          actual.appendFileSync(primary, ' ');
          expect(actual.statSync(primary, { bigint: true }).size).toBe(before.size + BigInt(1));
        }
        expect(lease.isCurrent()).toBe(change !== 'changed registration');
      } finally {
        vi.mocked(fs.statSync).mockImplementation(actual.statSync);
        vi.mocked(fs.fstatSync).mockImplementation(actual.fstatSync);
        await lease.close();
      }
    },
  );
});
