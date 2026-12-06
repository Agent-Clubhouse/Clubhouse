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
  parseImportLocalImageBody,
  parseRetryHandshakeBody,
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

  it('enforces strict body keys and UTF-8 / 6x-escape sizing for import-local-image', () => {
    expect(parseImportLocalImageBody(Buffer.from(JSON.stringify({ src: './plot.png' })))).toEqual({ ok: true, src: './plot.png' });
    // 1024-char src encoded with worst-case 6x JSON \uXXXX escapes fits within the 8 KiB body cap.
    const escaped1024 = `{"src":"${'\\u0061'.repeat(1024)}"}`;
    expect(Buffer.byteLength(escaped1024, 'utf8')).toBeLessThanOrEqual(ANNEX_CHAT_PARITY_LIMITS.importLocalImageMaxBodyBytes);
    expect(parseImportLocalImageBody(Buffer.from(escaped1024))).toEqual({ ok: true, src: 'a'.repeat(1024) });

    for (const bad of ['', '[]', '{}', '{"src":""}', `{"src":"${'a'.repeat(1025)}"}`, '{"src":"a.png","extra":1}', '{"src":"a.png","principal":"spoof"}', 'not-json']) {
      expect(parseImportLocalImageBody(Buffer.from(bad)), bad).toEqual({ ok: false, error: 'invalid_body' });
    }
  });

  it('enforces empty-object-only body for retry-handshake (rejects remote projectPath/identity)', () => {
    expect(parseRetryHandshakeBody(Buffer.from(''))).toEqual({ ok: true });
    expect(parseRetryHandshakeBody(Buffer.from('  {}  '))).toEqual({ ok: true });
    for (const bad of ['[]', '{"projectPath":"/etc"}', '{"agentId":"a"}', '{"principal":"x"}', 'invalid']) {
      expect(parseRetryHandshakeBody(Buffer.from(bad)), bad).toEqual({ ok: false, error: 'invalid_body' });
    }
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
    expect(typeof reply.body.mediaRef).toBe('string');
    expect(fs.existsSync(path.join(agentMediaDir(agentId), String(reply.body.mediaRef)))).toBe(true);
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
