import * as fs from 'node:fs';
import fsp from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const paths = vi.hoisted(() => ({ userData: '' }));
const pruneScheduled = vi.hoisted(() => vi.fn());
const fsHooks = vi.hoisted(() => ({
  afterWriteFile: null as null | (() => void),
  afterRename: null as null | (() => void),
}));
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return {
    ...real,
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      const res = await real.writeFile(...args);
      fsHooks.afterWriteFile?.();
      return res;
    },
    rename: async (...args: Parameters<typeof real.rename>) => {
      const res = await real.rename(...args);
      fsHooks.afterRename?.();
      return res;
    },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => paths.userData },
}));
vi.mock('./agent-runtime/chat-media-retention', () => ({
  scheduleChatMediaPrune: pruneScheduled,
  touchChatMedia: vi.fn(async (file: string) => fs.existsSync(file)),
}));

import {
  ANNEX_CHAT_PARITY_LIMITS,
  createAnnexChatParityHost,
  createDefaultAnnexChatParityHost,
  redactChatParityText,
  validateChatParityAgentId,
} from './annex-chat-parity';
import { clearAgentFoldersCache } from './agent-runtime/chat-files';
import { agentMediaDir } from './agent-runtime/chat-transcript';
import * as experimentalSettings from './experimental-settings';

// Minimal valid 1x1 PNG
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

type ChatDeps = Parameters<typeof createAnnexChatParityHost>[0];
function fakeHost(overrides: Partial<ChatDeps> = {}) {
  const importChatImage = vi.fn<ChatDeps['importChatImage']>(async () => ({ ok: true, mediaRef: 'm.png', mimeType: 'image/png' }));
  const retryAgentHandshake = vi.fn<ChatDeps['retryAgentHandshake']>(async () => ({ status: 'passed', message: 'Passed.' }));
  const findAgent = vi.fn<ChatDeps['findAgent']>(async () => ({ projectPath: '/host/proj' }));
  const host = createAnnexChatParityHost({ findAgent, isTrackedQuickAgent: () => false, isRichContentEnabled: () => true, importChatImage, retryAgentHandshake, ...overrides });
  return { host, findAgent, importChatImage, retryAgentHandshake };
}

describe('annex-chat-parity validators and redaction (#4668)', () => {
  it('validates agent IDs strictly and rejects traversal, slashes and control characters', () => {
    expect(validateChatParityAgentId('durable_123')).toBe('durable_123');
    expect(validateChatParityAgentId('agent%2D1')).toBe('agent-1');
    expect(validateChatParityAgentId('')).toBeNull();
    expect(validateChatParityAgentId('%ZZ')).toBeNull();
    expect(validateChatParityAgentId('..')).toBeNull();
    expect(validateChatParityAgentId('a%2Fb')).toBeNull();
    expect(validateChatParityAgentId('a%5Cb')).toBeNull();
    expect(validateChatParityAgentId('a%00b')).toBeNull();
    expect(validateChatParityAgentId('x'.repeat(ANNEX_CHAT_PARITY_LIMITS.maxAgentIdLength + 1))).toBeNull();
  });

  it('enforces strict body keys and UTF-8 / 6x-escape sizing for import-local-image', async () => {
    const { host, importChatImage } = fakeHost();
    const send = (body: string) => host.importLocalImage('a1', Buffer.from(body), () => true);
    expect((await send(JSON.stringify({ src: './plot.png' }))).status).toBe(200);
    // 1024-char src encoded with worst-case 6x JSON \uXXXX escapes fits within the 8 KiB body cap.
    const escaped1024 = `{"src":"${'\\u0061'.repeat(1024)}"}`;
    expect(Buffer.byteLength(escaped1024, 'utf8')).toBeLessThanOrEqual(ANNEX_CHAT_PARITY_LIMITS.importLocalImageMaxBodyBytes);
    expect((await send(escaped1024)).status).toBe(200);
    expect(importChatImage.mock.calls.map(([agentId, src]) => [agentId, src])).toEqual([['a1', './plot.png'], ['a1', 'a'.repeat(1024)]]);

    for (const bad of ['', '[]', '{}', 'null', '{"src":""}', '{"src":5}', `{"src":"${'a'.repeat(1025)}"}`, '{"src":"a.png","extra":1}', '{"src":"a.png","principal":"spoof"}', 'not-json']) {
      expect(await send(bad), bad).toEqual({ status: 400, body: { error: 'invalid_body' } });
    }
    expect(importChatImage).toHaveBeenCalledTimes(2);
  });

  it('enforces empty-object-only body for retry-handshake (rejects remote projectPath/identity)', async () => {
    const { host, retryAgentHandshake } = fakeHost();
    const send = (body: string) => host.retryHandshake('a1', Buffer.from(body), () => true);
    for (const good of ['', '  {}  ']) expect((await send(good)).status, good).toBe(200);
    for (const bad of ['[]', 'null', '{"projectPath":"/etc"}', '{"agentId":"a"}', '{"principal":"x"}', 'invalid']) {
      expect(await send(bad), bad).toEqual({ status: 400, body: { error: 'invalid_body' } });
    }
    expect(retryAgentHandshake).toHaveBeenCalledTimes(2);
  });

  it('redacts home paths, non-home absolute Unix/Windows paths and keeps normal prose intact', () => {
    const sample = `Failed at /etc/clubhouse/config.json and /opt/tools/cli and C:\\Secret\\cli.exe for Chat/terminal`;
    const redacted = redactChatParityText(sample);
    expect(redacted).not.toContain('/etc/clubhouse/config.json');
    expect(redacted).not.toContain('/opt/tools/cli');
    expect(redacted).not.toContain('C:\\Secret\\cli.exe');
    expect(redacted).toContain('Chat/terminal');
  });
});

describe('annex-chat-parity importLocalImage real-fs commit fence (#4668)', () => {
  let root: string;
  let outsideDir: string;
  let agentId: string;

  beforeEach(() => {
    vi.clearAllMocks();
    fsHooks.afterWriteFile = null;
    fsHooks.afterRename = null;
    clearAgentFoldersCache();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-chat-parity-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-chat-outside-'));
    paths.userData = path.join(root, 'userData');
    agentId = 'durable_img';
    // Create transcript directory so storeMedia can store into <agent transcript dir>/media
    fs.mkdirSync(path.dirname(agentMediaDir(agentId)), { recursive: true });
    vi.spyOn(experimentalSettings, 'isGraduatedFeatureOn').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearAgentFoldersCache();
    removeTestTempDirSync(root);
    removeTestTempDirSync(outsideDir);
  });

  it('imports an image outside the project root (no remote-only root confinement)', async () => {
    const outsidePng = path.join(outsideDir, 'diagram.png');
    fs.writeFileSync(outsidePng, PNG);
    const host = createDefaultAnnexChatParityHost({
      findAgent: async (id) => (id === agentId ? { projectPath: path.join(root, 'project') } : null),
      isTrackedQuickAgent: () => false,
    });
    const reply = await host.importLocalImage(agentId, Buffer.from(JSON.stringify({ src: outsidePng })), () => true);
    expect(reply.status).toBe(200);
    expect(reply.committed).toBe(true);
    expect(reply.body).toMatchObject({ version: 1, ok: true, mimeType: 'image/png', width: 1, height: 1 });
    const { mediaRef } = reply.body as { mediaRef?: unknown };
    expect(typeof mediaRef).toBe('string');
    expect(fs.existsSync(path.join(agentMediaDir(agentId), String(mediaRef)))).toBe(true);
    expect(pruneScheduled).toHaveBeenCalledOnce();
  });

  it('returns 403 and writes nothing when revoked before write', async () => {
    const outsidePng = path.join(outsideDir, 'before.png');
    fs.writeFileSync(outsidePng, PNG);
    let auth = true;
    const host = createDefaultAnnexChatParityHost({
      findAgent: async () => { auth = false; return { projectPath: path.join(root, 'project') }; },
      isTrackedQuickAgent: () => false,
    });
    const reply = await host.importLocalImage(agentId, Buffer.from(JSON.stringify({ src: outsidePng })), () => auth);
    expect(reply).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(fs.existsSync(agentMediaDir(agentId))).toBe(false);
    expect(pruneScheduled).not.toHaveBeenCalled();
  });

  it('aborts right before fsp.rename and cleans temp file when revoked mid-await', async () => {
    const outsidePng = path.join(outsideDir, 'mid.png');
    fs.writeFileSync(outsidePng, PNG);
    let auth = true;
    fsHooks.afterWriteFile = () => { auth = false; };
    const host = createDefaultAnnexChatParityHost({
      findAgent: async () => ({ projectPath: path.join(root, 'project') }),
      isTrackedQuickAgent: () => false,
    });
    const reply = await host.importLocalImage(agentId, Buffer.from(JSON.stringify({ src: outsidePng })), () => auth);
    expect(reply).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    const files = fs.existsSync(agentMediaDir(agentId)) ? await fsp.readdir(agentMediaDir(agentId)) : [];
    expect(files).toEqual([]);
    expect(pruneScheduled).not.toHaveBeenCalled();
  });

  it('finishes prune follow-through and returns 409 committed without leaking mediaRef when revoked after rename', async () => {
    const outsidePng = path.join(outsideDir, 'post.png');
    fs.writeFileSync(outsidePng, PNG);
    let auth = true;
    fsHooks.afterRename = () => { auth = false; };
    const host = createDefaultAnnexChatParityHost({
      findAgent: async () => ({ projectPath: path.join(root, 'project') }),
      isTrackedQuickAgent: () => false,
    });
    const reply = await host.importLocalImage(agentId, Buffer.from(JSON.stringify({ src: outsidePng })), () => auth);
    expect(reply).toEqual({ status: 409, body: { error: 'authorization_revoked', committed: true }, committed: true });
    expect(reply.body).not.toHaveProperty('mediaRef');
    // Disk commit persisted and in-memory/background follow-through still completed.
    const files = await fsp.readdir(agentMediaDir(agentId));
    expect(files.some((name) => name.endsWith('.png'))).toBe(true);
    expect(pruneScheduled).toHaveBeenCalledOnce();
  });

  it('refuses when rich content is disabled before or mid-write, and returns 409 committed if disabled after rename', async () => {
    const outsidePng = path.join(outsideDir, 'flag.png');
    fs.writeFileSync(outsidePng, PNG);
    const host = createDefaultAnnexChatParityHost({
      findAgent: async () => ({ projectPath: path.join(root, 'project') }),
      isTrackedQuickAgent: () => false,
    });

    vi.mocked(experimentalSettings.isGraduatedFeatureOn).mockReturnValue(false);
    expect(await host.importLocalImage(agentId, Buffer.from(JSON.stringify({ src: outsidePng })), () => true))
      .toEqual({ status: 404, body: { error: 'content_unavailable' } });

    vi.mocked(experimentalSettings.isGraduatedFeatureOn).mockReturnValue(true);
    fsHooks.afterRename = () => {
      vi.mocked(experimentalSettings.isGraduatedFeatureOn).mockReturnValue(false);
    };
    expect(await host.importLocalImage(agentId, Buffer.from(JSON.stringify({ src: outsidePng })), () => true))
      .toEqual({ status: 409, body: { error: 'content_unavailable', committed: true }, committed: true });
  });
});

describe('annex-chat-parity retryHandshake revocation and redaction (#4668)', () => {
  it('ignores remote paths, runs host retryAgentHandshake and redacts non-home absolute paths in message', async () => {
    const retry = vi.fn(async (_projectPath: string, _agentId: string, fence: { beforeDispatch?: () => void; beforeCommit?: () => void; onCommitted?: () => void }) => {
      fence.beforeDispatch?.();
      fence.beforeCommit?.();
      fence.onCommitted?.();
      return {
        status: 'policy_blocked' as const,
        driver: 'codex_app_server' as const,
        cliVersion: '0.1.0',
        contextId: 'abcdef1234',
        message: 'Blocked binary at /opt/local/bin/codex',
      };
    });
    const host = createAnnexChatParityHost({
      findAgent: async (id) => (id === 'a1' ? { projectPath: '/host/registered/project' } : null),
      isTrackedQuickAgent: () => false,
      isRichContentEnabled: () => true,
      importChatImage: vi.fn(),
      retryAgentHandshake: retry,
    });
    const reply = await host.retryHandshake('a1', Buffer.from('{}'), () => true);
    expect(retry).toHaveBeenCalledWith('/host/registered/project', 'a1', expect.any(Object));
    expect(reply.status).toBe(200);
    expect(reply.committed).toBe(true);
    expect(reply.body).toEqual({
      version: 1,
      status: 'policy_blocked',
      driver: 'codex_app_server',
      cliVersion: '0.1.0',
      contextId: 'abcdef1234',
      message: 'Blocked binary at [path]',
    });
  });

  it('refuses before dispatch, mid-probe before commit, and reports 409 committed after commit', async () => {
    let auth = true;
    const probeCalled = vi.fn();
    const committedCall = vi.fn();
    const host = createAnnexChatParityHost({
      findAgent: async () => ({ projectPath: '/host/proj' }),
      isTrackedQuickAgent: () => false,
      isRichContentEnabled: () => true,
      importChatImage: vi.fn(),
      retryAgentHandshake: async (_p, _a, fence) => {
        fence.beforeDispatch?.();
        probeCalled();
        fence.beforeCommit?.();
        committedCall();
        fence.onCommitted?.();
        return { status: 'passed', message: 'Handshake passed.' };
      },
    });

    // 1. Revoked before dispatch -> probe never runs, 403
    auth = false;
    expect(await host.retryHandshake('a1', Buffer.from('{}'), () => auth))
      .toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(probeCalled).not.toHaveBeenCalled();

    // 2. Revoked mid-probe (before commit) -> recordDriverSuccess never runs, 403
    auth = true;
    probeCalled.mockImplementationOnce(() => { auth = false; });
    expect(await host.retryHandshake('a1', Buffer.from('{}'), () => auth))
      .toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(probeCalled).toHaveBeenCalledOnce();
    expect(committedCall).not.toHaveBeenCalled();

    // 3. Revoked after commit -> 409 committed, no details leaked
    auth = true;
    committedCall.mockImplementationOnce(() => { auth = false; });
    const post = await host.retryHandshake('a1', Buffer.from('{}'), () => auth);
    expect(post).toEqual({ status: 409, body: { error: 'authorization_revoked', committed: true }, committed: true });
    expect(post.body).not.toHaveProperty('driver');
    expect(committedCall).toHaveBeenCalledOnce();

    // 4. Failed probe invokes onCommitted (driver failure recorded); revocation after returns 409 committed
    let failAuth = true;
    const failedHost = createAnnexChatParityHost({
      findAgent: async () => ({ projectPath: '/host/proj' }),
      isTrackedQuickAgent: () => false,
      isRichContentEnabled: () => true,
      importChatImage: vi.fn(),
      retryAgentHandshake: async (_p, _a, fence) => {
        fence.beforeDispatch?.();
        fence.onCommitted?.();
        failAuth = false;
        return { status: 'failed', message: 'Handshake failed.' };
      },
    });
    expect(await failedHost.retryHandshake('a1', Buffer.from('{}'), () => failAuth))
      .toEqual({ status: 409, body: { error: 'authorization_revoked', committed: true }, committed: true });
  });

  it('caps oversized responses cleanly', async () => {
    const host = createAnnexChatParityHost({
      findAgent: async () => ({ projectPath: '/host/proj' }),
      isTrackedQuickAgent: () => false,
      isRichContentEnabled: () => true,
      importChatImage: vi.fn(),
      retryAgentHandshake: async () => ({
        status: 'failed',
        contextId: 'a'.repeat(ANNEX_CHAT_PARITY_LIMITS.maxResponseBytes + 100),
        message: 'Handshake failed.',
      }),
    });
    expect(await host.retryHandshake('a1', Buffer.from('{}'), () => true))
      .toEqual({ status: 500, body: { error: 'response_too_large' } });
  });
});

describe('annex-chat-parity answers', () => {
  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
  const REVOKED_MADE = { status: 409, body: { error: 'authorization_revoked', committed: true }, committed: true };
  const CONTENT_OFF = { status: 404, body: { error: 'content_unavailable' } };
  const CONTENT_OFF_MADE = { status: 409, body: { error: 'content_unavailable', committed: true }, committed: true };
  const image = Buffer.from('{"src":"a.png"}');
  const none = Buffer.from('');
  type Fence = { check: () => void; made: () => void };
  /** Both changes, with one service each that does `work`. */
  const ROUTES = [
    ['importLocalImage', 'import_local_image_failed', (work: (fence: Fence) => void, authorized: () => boolean, more: Partial<ChatDeps> = {}) => fakeHost({
      importChatImage: async (_agent, _src, commit) => { work({ check: commit.beforeCommit, made: () => commit.onCommitted?.() }); return { ok: false, reason: 'missing' }; }, ...more,
    }).host.importLocalImage('a1', image, authorized), { version: 1, ok: false, reason: 'missing' }],
    ['retryHandshake', 'retry_handshake_failed', (work: (fence: Fence) => void, authorized: () => boolean, more: Partial<ChatDeps> = {}) => fakeHost({
      retryAgentHandshake: async (_path, _agent, fence) => {
        work({ check: () => { fence.beforeDispatch?.(); fence.beforeCommit?.(); }, made: () => fence.onCommitted?.() });
        return { status: 'stale', message: 'Check again.' };
      }, ...more,
    }).host.retryHandshake('a1', none, authorized), { version: 1, status: 'stale', message: 'Check again.' }],
  ] as const;

  it.each(ROUTES)('%s names a failure alone, and says whether anything was saved by then', async (_name, error, run, body) => {
    const fails = (made: boolean) => ({ check, made: save }: Fence) => { check(); if (made) save(); throw new Error('EIO /Users/someone/secret'); };
    expect(await run(fails(false), () => true)).toEqual({ status: 500, body: { error } });
    expect(await run(fails(true), () => true)).toEqual({ status: 500, body: { error }, committed: true });
    expect(await run(() => {}, () => true)).toEqual({ status: 200, body });
    expect(await run(({ made }) => made(), () => true)).toEqual({ status: 200, body, committed: true });
  });

  it.each(ROUTES)('%s stops at each check once access ended, and says so with a 409 once it saved', async (_name, _error, run) => {
    for (const saves of [false, true]) {
      for (const last of ['check', 'fail', 'finish']) {
        let still = true;
        const went = vi.fn();
        const reply = await run(({ check, made }) => {
          if (saves) made();
          still = false;
          if (last === 'fail') throw new Error('EIO');
          if (last === 'check') check();
          went();
        }, () => still);
        expect(reply).toEqual(saves ? REVOKED_MADE : REVOKED);
        expect(went).toHaveBeenCalledTimes(last === 'finish' ? 1 : 0);
      }
    }
    const work = vi.fn();
    expect(await run(work, () => false)).toEqual(REVOKED);
    let still = true;
    expect(await run(work, () => still, { findAgent: async () => { still = false; return null; } })).toEqual(REVOKED);
    expect(work).not.toHaveBeenCalled();
  });

  it('stops an import the same way once rich content is off', async () => {
    const [, , run] = ROUTES[0];
    for (const saves of [false, true]) {
      for (const last of ['check', 'fail', 'finish']) {
        let on = true;
        const went = vi.fn();
        const reply = await run(({ check, made }) => {
          if (saves) made();
          on = false;
          if (last === 'fail') throw new Error('EIO');
          if (last === 'check') check();
          went();
        }, () => true, { isRichContentEnabled: () => on });
        expect(reply).toEqual(saves ? CONTENT_OFF_MADE : CONTENT_OFF);
        expect(went).toHaveBeenCalledTimes(last === 'finish' ? 1 : 0);
      }
    }
    for (const saves of [false, true]) {
      for (const fails of [false, true]) {
        let on = true;
        const both = await run(({ made }) => {
          if (saves) made();
          on = false;
          if (fails) throw new Error('EIO');
        }, () => on, { isRichContentEnabled: () => on });
        expect(both).toEqual(saves ? REVOKED_MADE : REVOKED);
      }
    }
    const { host, findAgent } = fakeHost({ isRichContentEnabled: () => false });
    expect(await host.importLocalImage('a1', image, () => true)).toEqual(CONTENT_OFF);
    expect(findAgent).not.toHaveBeenCalled();
    let on = true;
    expect(await run(() => {}, () => true, { findAgent: async () => { on = false; return null; }, isRichContentEnabled: () => on })).toEqual(CONTENT_OFF);
  });

  it('knows a quick agent by its images, but has no handshake to retry for one', async () => {
    const quick = { findAgent: async (): Promise<null> => null, isTrackedQuickAgent: (id: string) => id === 'a1' };
    const unknown = { status: 404, body: { error: 'agent_not_found' } };
    const { host } = fakeHost(quick);
    expect((await host.importLocalImage('a1', image, () => true)).status).toBe(200);
    expect(await host.importLocalImage('a2', image, () => true)).toEqual(unknown);
    expect(await host.retryHandshake('a1', none, () => true)).toEqual(unknown);
    for (const reply of [host.importLocalImage('..', image, () => true), host.retryHandshake('a%2Fb', none, () => true)]) {
      expect(await reply).toEqual({ status: 400, body: { error: 'invalid_id' } });
    }
  });
});
