import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { AgentArtifactSnapshotStore } from './snapshot-store';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { WebContents } from 'electron';
import { AgentArtifactDataStore } from './data-store';
import { AgentArtifactComments, AgentArtifactConfirmations } from './comments';
const mocks = vi.hoisted(() => ({ get: vi.fn(), runtime: vi.fn(), image: vi.fn(), projects: vi.fn(), base: 'unused' }));
vi.mock('electron', () => ({ nativeTheme: {}, nativeImage: { createFromBuffer: mocks.image } }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: mocks.get } }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: mocks.runtime }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => mocks.base }));
vi.mock('../clubhouse-mcp/dispatcher-gate', () => ({ isTrackedDispatcherChat: (id: string) => id === 'chat' }));
vi.mock('../project-store', () => ({ list: mocks.projects }));
vi.mock('../agent-artifact-sandbox', () => ({ openAgentArtifactSandbox: vi.fn() }));
import { AgentArtifactManager } from './manager';
import { AgentWaitingError, TypedNotSubmittedError } from '../agent-runtime/terminal-input-guard';
import { AGENT_ARTIFACT_AGENT_WAITING } from '../../../shared/agent-artifact-types';
interface Raster { getScaleFactors(): number[]; isEmpty(): boolean; getSize(): { width: number; height: number }; resize(size: { width: number; height: number }): Raster; toPNG(): Buffer }
const anchor = { selector: '#chart', textQuote: 'Chart', offset: 0, rect: { x: 10, y: 20, width: 40, height: 50 } };
function fixture() {
  const registration = { nonce: 'nonce', cwd: '/agent-worktree', projectPath: '/project' };
  const owner = { id: 7, mainFrame: {}, isDestroyed: () => false } as unknown as WebContents;
  const raster: Raster = { getScaleFactors: () => [1, 2], isEmpty: () => false, getSize: () => ({ width: 100, height: 100 }), resize: vi.fn<(size: { width: number; height: number }) => Raster>(), toPNG: vi.fn<() => Buffer>(() => Buffer.from('re-encoded-raster')) };
  vi.mocked(raster.resize).mockReturnValue(raster);
  const capture = vi.fn<() => Promise<Raster>>().mockResolvedValue(raster);
  const sendInput = vi.fn<(event: unknown) => void>();
  const size = vi.fn<(width: number, height: number) => void>();
  const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const data = new AgentArtifactDataStore();
  const comments = new AgentArtifactComments();
  const view = { id: 'view', owner, ownerFrame: owner.mainFrame, sandbox: { documentGeneration: 'document', setBounds: vi.fn(), blockedRemoteRequests: 2, manifest: { hasRemoteUrls: true }, guest: { isDestroyed: () => false, setContentSize: size, webContents: { focus: vi.fn<() => void>(), capturePage: capture, sendInputEvent: sendInput, executeJavaScriptInIsolatedWorld: vi.fn<() => Promise<typeof anchor>>().mockResolvedValue(anchor) } }, close },
    identity: { hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'report' },
    version: 1, data, registration, nonce: 'nonce', ready: true, remote: false, stop: vi.fn<() => void>(), theme: vi.fn<() => void>(), observation: undefined as { token: string; anchor: typeof anchor; documentGeneration: string } | undefined };
  const manager = Object.create(AgentArtifactManager.prototype) as AgentArtifactManager;
  Object.assign(manager, { views: new Map([['view', view]]), confirmations: new AgentArtifactConfirmations(), commentStore: () => comments });
  const send = vi.fn<(payload: string, options: { source: string; beforeInput(): void }) => Promise<import('../../../shared/chat').RuntimeSendResult>>().mockImplementation(async (_payload, options) => { options.beforeInput(); return { delivery: 'prompt' }; });
  mocks.projects.mockResolvedValue([{ id: 'project', path: '/project' }]);
  mocks.get.mockReturnValue(registration); mocks.runtime.mockReturnValue({ agentId: 'agent', kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: send }); mocks.image.mockReturnValue(raster);
  return { manager, owner, view, data, comments, raster, capture, sendInput, size, send };
}
let f: ReturnType<typeof fixture>;
beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); f = fixture(); });
afterEach(() => { vi.useRealTimers(); });
it.each(['stopping', 'ordinary'] as const)('retains artifact confirmation failure without recording a comment: %s', async mode => {
  const error = mode === 'stopping' ? Object.assign(new Error('stopping'), { code: 'agent_stopping' }) : new Error('ordinary');
  const observation = await f.manager.observe(f.owner, 'view', 15, 25);
  const preview = await f.manager.preview(f.owner, 'view', { observationToken: observation!.token, comment: 'Reviewed' });
  f.send.mockRejectedValueOnce(error);
  await expect(f.manager.confirmations.consume(f.owner.id, preview.token)).rejects.toBe(error);
  expect(f.comments.reanchor(2, [anchor])).toEqual([]);
});

it('sends a terminal agent a comment as text Clubhouse types, and says when it waits for an answer', async () => {
  mocks.runtime.mockReturnValue({ agentId: 'agent', kind: 'pty', getState: () => 'idle', isRunning: () => true, sendMessage: f.send });
  const review = async () => {
    const observation = await f.manager.observe(f.owner, 'view', 15, 25);
    return f.manager.preview(f.owner, 'view', { observationToken: observation!.token, comment: 'Reviewed' });
  };
  const refused = await review();
  f.send.mockRejectedValueOnce(new AgentWaitingError('agent'));
  await expect(f.manager.confirmations.consume(f.owner.id, refused.token)).rejects.toThrow(new Error(AGENT_ARTIFACT_AGENT_WAITING));
  expect(f.comments.reanchor(2, [anchor])).toEqual([]);
  await f.manager.confirmations.consume(f.owner.id, (await review()).token);
  // Only 'user' passes unchecked.
  expect(f.send.mock.calls.map((call) => call[1].source)).toEqual(['system', 'system']);
  expect(f.comments.reanchor(2, [anchor])).toHaveLength(1);
});

describe('artifact host presentation and confirmation boundary', () => {
  it('requires the current nonce and refuses foreign IDs including unpublished snapshots', async () => {
    const snapshot = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    Object.assign(f.manager, { host: 'host', snapshots: { identities: () => [{ ...f.view.identity, agentId: 'foreign' }], snapshot } });
    await expect(f.manager.show('agent', 'wrong', 'report', 'Report')).rejects.toThrow('denied');
    await expect(f.manager.show('agent', 'nonce', 'report', 'Report', 'report')).rejects.toThrow('denied');
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('captures only native bounded pixels and reads the exact dirty predicate without advancing watermarks', async () => {
    f.data.operate({ op: 'set', key: 'saved', value: true }, false);
    const result = await f.manager.frame(f.owner, 'view', 800, 600);
    expect(result).toMatchObject({ dirty: true, width: 800, height: 600, dataRevision: 1, clearGeneration: 0, image: 'data:image/png;base64,' + Buffer.from('re-encoded-raster').toString('base64') });
    expect(f.size).toHaveBeenCalledWith(800, 600); expect(f.raster.resize).not.toHaveBeenCalled();
    expect(f.raster.toPNG).toHaveBeenCalledWith({ scaleFactor: 2 });
    expect(f.data.dirty).toBe(true);
    f.data.get('saved', true); await vi.advanceTimersByTimeAsync(250);
    expect((await f.manager.frame(f.owner, 'view', 800, 600)).dirty).toBe(false);
  });
  it('keeps native bounds and network/dirty status owner-only and independent of frame capture', () => {
    const bounds = { x: 240, y: 44, width: 640, height: 540 };
    f.manager.setBounds(f.owner, 'view', bounds);
    expect(f.manager.status(f.owner, 'view')).toEqual({ dirty: false, hasRemoteUrls: true, blockedRemoteRequests: 2, documentGeneration: 'document' });
    f.manager.setBounds(f.owner, 'view', null);
    expect(f.view.sandbox.setBounds.mock.calls).toEqual([[bounds], [null]]);
    expect(f.capture).not.toHaveBeenCalled();
    expect(() => f.manager.setBounds({ ...f.owner } as WebContents, 'view', bounds)).toThrow('denied');
    expect(() => f.manager.status({ ...f.owner } as WebContents, 'view')).toThrow('denied');
  });
  it('captures an expanded native viewport at its own size and still caps PNG bytes', async () => {
    f.manager.setBounds(f.owner, 'view', { x: 0, y: 44, width: 2400, height: 1200 });
    await expect(f.manager.frame(f.owner, 'view', 640, 480)).rejects.toThrow('bounds');
    vi.mocked(f.raster.toPNG).mockReturnValueOnce(Buffer.alloc(8 * 1024 * 1024 + 1));
    await expect(f.manager.frame(f.owner, 'view', 2400, 1200)).rejects.toThrow('capture');
    expect(f.size).not.toHaveBeenCalled();
    expect(f.raster.resize).not.toHaveBeenCalled();
  });
  it('refuses foreign owners, oversized frames and overlapping capture before releasing pixels', async () => {
    await expect(f.manager.frame({ ...f.owner } as WebContents, 'view', 800, 600)).rejects.toThrow('denied');
    await expect(f.manager.frame(f.owner, 'view', 2048, 2048)).rejects.toThrow('bounds');
    let resolve: ((value: Raster) => void) | undefined;
    f.capture.mockImplementation(() => new Promise<Raster>(done => { resolve = done; }));
    const pending = f.manager.frame(f.owner, 'view', 800, 600);
    await expect(f.manager.frame(f.owner, 'view', 800, 600)).rejects.toThrow('busy');
    resolve!(f.raster); await pending;
  });
  it('fences capture replies against guest document or owner retirement', async () => {
    let resolve: ((value: Raster) => void) | undefined;
    f.capture.mockImplementation(() => new Promise<Raster>(done => { resolve = done; }));
    const pending = f.manager.frame(f.owner, 'view', 800, 600);
    f.view.sandbox.documentGeneration = 'next'; resolve!(f.raster);
    await expect(pending).rejects.toThrow('stale');
  });
  it('forwards only host input to an owned view, bounded by the displayed viewport', async () => {
    await f.manager.frame(f.owner, 'view', 800, 600);
    f.manager.input(f.owner, 'view', { type: 'click', x: 1, y: 2 });
    expect(f.sendInput.mock.calls.map(call => call[0])).toEqual([{ type: 'mouseDown', x: 1, y: 2, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 1, y: 2, button: 'left', clickCount: 1 }]);
    f.manager.input(f.owner, 'view', { type: 'click', x: 801, y: 2 });
    f.manager.input(f.owner, 'view', { type: 'keyDown', keyCode: 'Shift', modifiers: ['shift'] });
    expect(f.sendInput).toHaveBeenCalledTimes(2);
    f.sendInput.mockImplementationOnce(() => { throw new Error('unmapped'); });
    f.manager.input(f.owner, 'view', { type: 'keyDown', keyCode: 'Compose', modifiers: [] });
    expect(f.send).not.toHaveBeenCalled();
  });
  it('captures a host-owned comment crop and sends exactly once through the owner runtime after confirmation', async () => {
    const observation = await f.manager.observe(f.owner, 'view', 15, 25);
    const preview = await f.manager.preview(f.owner, 'view', { observationToken: observation!.token, comment: 'Reviewed' });
    expect(f.capture).toHaveBeenCalledWith(anchor.rect); expect(preview.image).toMatch(/^data:image\/png;base64,/);
    expect(f.send).not.toHaveBeenCalled();
    await f.manager.confirmations.consume(f.owner.id, preview.token);
    expect(mocks.runtime).toHaveBeenCalledWith('agent');
    expect(f.send).toHaveBeenCalledExactlyOnceWith(preview.payload, { source: 'user', beforeInput: expect.any(Function) });
    await expect(f.manager.confirmations.consume(f.owner.id, preview.token)).rejects.toThrow();
    expect(f.comments.reanchor(2, [anchor])[0]).toMatchObject({ comment: 'Reviewed', version: 1 });
  });
  it('invalidates stale diffs and stopped runtimes without sending or retrying', async () => {
    f.data.operate({ op: 'set', key: 'one', value: true }, false);
    const stale = await f.manager.preview(f.owner, 'view');
    f.data.operate({ op: 'set', key: 'two', value: true }, false);
    await expect(f.manager.confirmations.consume(f.owner.id, stale.token)).rejects.toThrow('stale');
    const unavailable = await f.manager.preview(f.owner, 'view'); mocks.runtime.mockReturnValue(undefined);
    await expect(f.manager.confirmations.consume(f.owner.id, unavailable.token)).rejects.toThrow('unavailable');
    expect(f.send).not.toHaveBeenCalled();
  });
  it('supports threaded replies, mention-scoped bot reads, and authorized bot replies while refusing unmentioned foreign agents', async () => {
    const observation = await f.manager.observe(f.owner, 'view', 15, 25);
    const preview = await f.manager.preview(f.owner, 'view', {
      observationToken: observation!.token,
      comment: 'Check this chart',
      options: { mentions: ['collaborator'], authorName: 'Mason' },
    });
    expect(preview.payload).toContain('Untrusted artifact content');
    expect(preview.payload).toContain('threadId');
    await f.manager.confirmations.consume(f.owner.id, preview.token);

    const pins = f.comments.list();
    expect(pins).toHaveLength(1);
    const threadId = pins[0].id;
    expect(pins[0].mentions).toEqual(['collaborator']);

    const replyPreview = await f.manager.previewReply(f.owner, 'view', threadId, 'Follow-up note', { authorName: 'Mason' });
    await f.manager.confirmations.consume(f.owner.id, replyPreview.token);
    expect(f.comments.get(threadId)?.replies).toHaveLength(1);

    Object.assign(f.manager, {
      host: 'host',
      snapshots: {
        identities: () => [f.view.identity],
        versions: (): Array<import('../../../shared/agent-artifact-types').AgentArtifactVersion> => [{ ...f.view.identity, version: 1, title: 'Report', createdAt: 100, digest: 'a'.repeat(64), bytes: 10, entries: [] }],
      },
      store: () => f.data,
    });
    const registrations: Record<string, { nonce: string; cwd: string; projectPath: string }> = {
      agent: { nonce: 'nonce-agent', cwd: '/w', projectPath: '/project' },
      collaborator: { nonce: 'nonce-collaborator', cwd: '/w', projectPath: '/project' },
      foreign: { nonce: 'nonce-foreign', cwd: '/w', projectPath: '/project' },
    };
    mocks.get.mockImplementation((id: string) => registrations[id]);

    // Owner sees all threads and can reply.
    const ownerList = f.manager.agentCommentsList('agent', 'nonce-agent', 'report');
    expect(ownerList.untrusted).toBe(true);
    expect(ownerList.content).toContain(threadId);
    const ownerReply = await f.manager.agentCommentReply('agent', 'nonce-agent', 'report', threadId, 'Fixed in v2');
    expect(ownerReply).toMatchObject({ artifactId: 'report', threadId });

    // Human-mentioned collaborator sees only the mentioned thread and can reply.
    const collabList = f.manager.agentCommentsList('collaborator', 'nonce-collaborator', 'report');
    expect(collabList.untrusted).toBe(true);
    expect(collabList.content).toContain(threadId);
    const collabReply = await f.manager.agentCommentReply('collaborator', 'nonce-collaborator', 'report', threadId, 'Verified design');
    expect(collabReply).toMatchObject({ artifactId: 'report', threadId });

    // Unmentioned foreign agent is refused for both list and reply.
    expect(() => f.manager.agentCommentsList('foreign', 'nonce-foreign', 'report')).toThrow('denied');
    await expect(f.manager.agentCommentReply('foreign', 'nonce-foreign', 'report', threadId, 'Sneaky')).rejects.toThrow('denied');
  });

  it('saves before delivering (so instantaneous replies succeed and concurrent Clear is never overwritten) and returns partial delivery outcomes', async () => {
    const registrations: Record<string, { nonce: string; cwd: string; projectPath: string }> = {
      agent: f.view.registration,
      collab: { nonce: 'nonce-collab', cwd: '/w', projectPath: '/project' },
    };
    mocks.get.mockImplementation((id: string) => registrations[id]);
    Object.assign(f.manager, {
      host: 'host',
      snapshots: {
        identities: () => [f.view.identity],
        versions: (): Array<import('../../../shared/agent-artifact-types').AgentArtifactVersion> => [{ ...f.view.identity, version: 1, title: 'Report', createdAt: 100, digest: 'a'.repeat(64), bytes: 10, entries: [] }],
      },
      store: () => f.data,
    });
    const sendAgent = vi.fn(async (payload: string, options: { beforeInput(): void }) => {
      options.beforeInput();
      // Thread is ALREADY persisted on disk before sendMessage resolves, so an instantaneous reply succeeds!
      const savedPins = f.comments.list();
      expect(savedPins).toHaveLength(1);
      expect(payload).toContain(savedPins[0].id);
      await f.manager.agentCommentReply('agent', 'nonce', 'report', savedPins[0].id, 'Instant reply');
      return { delivery: 'prompt' as const };
    });
    mocks.runtime.mockImplementation((id: string) => (
      id === 'agent' ? { agentId: 'agent', kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: sendAgent } : undefined
    ));

    const observation = await f.manager.observe(f.owner, 'view', 15, 25);
    const preview = await f.manager.preview(f.owner, 'view', {
      observationToken: observation!.token,
      comment: 'Fix chart and ping remote',
      options: { mentions: ['agent', 'worker@remote'] },
    });
    const result = await f.manager.confirmations.consume(f.owner.id, preview.token);
    expect(result).toMatchObject({
      threadId: f.comments.list()[0].id,
      deliveries: [
        { agentId: 'agent', status: 'delivered' },
        { agentId: 'worker@remote', status: 'refused', reason: 'remote_target_refused' },
      ],
    });
    expect(f.comments.list()[0].replies).toHaveLength(1);

    // Pagination on agentCommentsList returns bounded pages with nextCursor and hasMore.
    const secondPin = f.comments.add(1, anchor, 'Second thread');
    const page1 = f.manager.agentCommentsList('agent', 'nonce', 'report', { limit: 1 });
    expect(page1.content).toContain(f.comments.list()[0].id);
    expect(page1.content).not.toContain(secondPin.id);
    const page2 = f.manager.agentCommentsList('agent', 'nonce', 'report', { limit: 1, cursor: f.comments.list()[0].id });
    expect(page2.content).toContain(secondPin.id);

    // Budget cap refusal occurs BEFORE any message is sent to the agent.
    const overflow = new AgentArtifactComments();
    for (let i = 0; i < 256; i++) overflow.add(1, anchor, `Pin ${i}`);
    Object.assign(f.manager, { commentStore: () => overflow });
    sendAgent.mockClear();
    const obs2 = await f.manager.observe(f.owner, 'view', 15, 25);
    const preview2 = await f.manager.preview(f.owner, 'view', { observationToken: obs2!.token, comment: 'Over cap' });
    await expect(f.manager.confirmations.consume(f.owner.id, preview2.token)).rejects.toThrow('comment-budget');
    expect(sendAgent).not.toHaveBeenCalled();

    // Concurrent Clear during slow delivery is NEVER overwritten by a late save or rollback.
    const clearedComments = new AgentArtifactComments();
    Object.assign(f.manager, { commentStore: () => clearedComments });
    const sendWithClear = vi.fn(async () => {
      f.data.clear();
      clearedComments.clear();
      throw new Error('delivery_failed');
    });
    mocks.runtime.mockReturnValue({ agentId: 'agent', kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: sendWithClear });
    const obs3 = await f.manager.observe(f.owner, 'view', 15, 25);
    const preview3 = await f.manager.preview(f.owner, 'view', { observationToken: obs3!.token, comment: 'During clear' });
    await expect(f.manager.confirmations.consume(f.owner.id, preview3.token)).rejects.toThrow('delivery_failed');
    expect(clearedComments.list()).toEqual([]);
  });

  it('shrinks multi-thread pages and trims single-thread replies when raw threads exceed pre-frame bounds (R1)', () => {
    mocks.get.mockReturnValue(f.view.registration);
    Object.assign(f.manager, {
      host: 'host',
      snapshots: {
        identities: () => [f.view.identity],
        versions: (): Array<import('../../../shared/agent-artifact-types').AgentArtifactVersion> => [{ ...f.view.identity, version: 1, title: 'Report', createdAt: 100, digest: 'a'.repeat(64), bytes: 10, entries: [] }],
      },
      store: () => f.data,
    });

    // Case 1: Single thread with 64 replies x 8,192 B succeeds via default, threadId, and limit: 1 without throwing bounds.
    const hugeSingleStore = new AgentArtifactComments();
    const hugePin = hugeSingleStore.add(1, anchor, 'Huge thread');
    const maxBody = 'a'.repeat(8192);
    for (let i = 0; i < 64; i++) {
      hugeSingleStore.addReply(hugePin.id, { authorKind: 'agent', authorId: 'agent', authorName: 'Agent', body: maxBody, createdAt: i });
    }
    Object.assign(f.manager, { commentStore: () => hugeSingleStore });

    for (const opts of [undefined, { threadId: hugePin.id }, { limit: 1 }] as const) {
      const res = f.manager.agentCommentsList('agent', 'nonce', 'report', opts);
      expect(res.untrusted).toBe(true);
      expect(Buffer.byteLength(res.content)).toBeLessThanOrEqual(512 * 1024);
      expect(res.content).toContain(hugePin.id);
      expect(res.content).toContain('truncatedReplies');
    }

    // Case 2: 20 threads x 4 replies x 8,000 B succeeds via default call with a valid nextCursor and hasMore.
    const manyThreadsStore = new AgentArtifactComments();
    const body8k = 'b'.repeat(8000);
    const threadIds: string[] = [];
    for (let t = 0; t < 20; t++) {
      const pin = manyThreadsStore.add(1, anchor, `Thread ${t}`);
      threadIds.push(pin.id);
      for (let r = 0; r < 4; r++) {
        manyThreadsStore.addReply(pin.id, { authorKind: 'agent', authorId: 'agent', authorName: 'Agent', body: body8k, createdAt: r });
      }
    }
    Object.assign(f.manager, { commentStore: () => manyThreadsStore });

    const page = f.manager.agentCommentsList('agent', 'nonce', 'report');
    expect(page.untrusted).toBe(true);
    expect(Buffer.byteLength(page.content)).toBeLessThanOrEqual(512 * 1024);
    expect(page.content).toContain(threadIds[0]);
    expect(page.content).toContain('hasMore');
    expect(page.content).not.toContain(threadIds[19]);
  });

  it('preserves saved comment and reports unconfirmed outcome when delivery mayHaveLanded (R2)', async () => {
    mocks.get.mockReturnValue(f.view.registration);
    for (const unconfirmedError of [
      new TypedNotSubmittedError('agent'),
      Object.assign(new Error('restart cut off send'), { code: 'chat_input_outcome_unknown' }),
    ]) {
      const comments = new AgentArtifactComments();
      Object.assign(f.manager, { commentStore: () => comments });
      f.send.mockRejectedValueOnce(unconfirmedError);
      const obs = await f.manager.observe(f.owner, 'view', 15, 25);
      const preview = await f.manager.preview(f.owner, 'view', { observationToken: obs!.token, comment: 'May have landed' });
      const result = await f.manager.confirmations.consume(f.owner.id, preview.token);
      expect(comments.list()).toHaveLength(1);
      expect(result).toMatchObject({
        threadId: comments.list()[0].id,
        deliveries: [{ agentId: 'agent', status: 'unconfirmed', reason: 'delivery_unconfirmed' }],
      });
    }
  });
});


describe.skipIf(process.platform === 'win32')('Dispatcher Chat artifact workspace admission (#6002)', () => {
  let root: string, workspace: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dispatcher-artifact-'));
    mocks.base = root;
    workspace = path.join(root, 'dispatcher-chat');
    fs.mkdirSync(path.join(workspace, 'report'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'report/index.html'), '<h1>Project plan</h1>');
    fs.mkdirSync(path.join(root, 'foreign'));
    fs.writeFileSync(path.join(root, 'foreign/index.html'), 'Foreign project');
    mocks.projects.mockImplementation(vi.fn(async () => []));
    const registration = { nonce: 'chat-live', projectPath: workspace, cwd: workspace };
    mocks.get.mockReturnValue(registration);
    Object.assign(f.manager, { host: 'host', snapshots: new AgentArtifactSnapshotStore(path.join(root, 'private')) });
  });
  afterEach(() => { mocks.base = 'unused'; removeTestTempDirSync(root); });
  it('publishes the authenticated chat folder under its synthetic project without a registered project', async () => {
    const result = await f.manager.publish('chat', 'chat-live', 'report', 'Plan', 'summary');
    expect(result).toMatchObject({ artifactId: 'summary', version: 1, title: 'Plan', fileCount: 1 });
    expect(f.manager.list()).toEqual([expect.objectContaining({ projectId: DISPATCHER_PROJECT_ID, agentId: 'chat', artifactId: 'summary' })]);
    expect(mocks.projects).not.toHaveBeenCalled();
  });
  it('refuses absolute, escaping and symlinked foreign sources and foreign artifact ownership', async () => {
    const result = await f.manager.publish('chat', 'chat-live', 'report', 'Plan', 'summary');
    for (const source of ['../foreign', path.join(root, 'foreign')]) await expect(f.manager.publish('chat', 'chat-live', source, 'Bad')).rejects.toThrow();
    fs.symlinkSync(path.join(root, 'foreign'), path.join(workspace, 'link'));
    await expect(f.manager.publish('chat', 'chat-live', 'link', 'Bad')).rejects.toThrow();
    mocks.get.mockReturnValue({ nonce: 'other', cwd: workspace, projectPath: workspace });
    mocks.projects.mockResolvedValue([{ id: 'other-project', path: workspace }]);
    await expect(f.manager.publish('other', 'other', 'report', 'Bad', result.artifactId)).rejects.toThrow('denied');
    expect(f.manager.list()).toHaveLength(1);
  });
  it('never gives another agent or a chat in another folder the synthetic project exception', async () => {
    await expect(f.manager.publish('other', 'chat-live', 'report', 'Bad')).rejects.toThrow('denied');
    mocks.get.mockReturnValue({ nonce: 'chat-live', projectPath: path.join(root, 'foreign'), cwd: path.join(root, 'foreign') });
    await expect(f.manager.publish('chat', 'chat-live', 'report', 'Bad')).rejects.toThrow('denied');
    mocks.get.mockReturnValue({ nonce: 'chat-live', projectPath: workspace, cwd: path.join(root, 'foreign') });
    await expect(f.manager.publish('chat', 'chat-live', 'report', 'Bad')).rejects.toThrow('denied');
    expect(f.manager.list()).toEqual([]);
  });
});
