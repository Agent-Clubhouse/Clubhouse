import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createContext, runInContext } from 'node:vm';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { AgentArtifactSnapshotStore } from './snapshot-store';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { WebContents } from 'electron';
import { AgentArtifactDataStore } from './data-store';
import { AGENT_ARTIFACT_ANCHOR_SCRIPT, AgentArtifactComments, AgentArtifactConfirmations } from './comments';
const mocks = vi.hoisted(() => ({ get: vi.fn(), runtime: vi.fn(), image: vi.fn(), projects: vi.fn(), stage: vi.fn(), attachments: vi.fn(), base: 'unused' }));
vi.mock('electron', () => ({ nativeTheme: { on: () => {}, off: () => {} }, nativeImage: { createFromBuffer: mocks.image } }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: mocks.get } }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: mocks.runtime }));
vi.mock('../agent-runtime/chat-attachments', () => ({
  stageAttachmentData: mocks.stage, resolveAttachments: mocks.attachments, discardStagedAttachment: vi.fn(),
}));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => mocks.base }));
vi.mock('../clubhouse-mcp/dispatcher-gate', () => ({ isTrackedDispatcherChat: (id: string) => id === 'chat' }));
vi.mock('../project-store', () => ({ list: mocks.projects }));
vi.mock('../agent-artifact-sandbox', () => ({ openAgentArtifactSandbox: vi.fn() }));
import { AgentArtifactManager } from './manager';
import { AgentWaitingError, TypedNotSubmittedError } from '../agent-runtime/terminal-input-guard';
import { AGENT_ARTIFACT_AGENT_WAITING, type AgentArtifactConfirmResult, type AgentArtifactDraft, type AgentArtifactDraftBody, type AgentArtifactMentionTarget } from '../../../shared/agent-artifact-types';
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
  const view = { id: 'view', owner, ownerFrame: owner.mainFrame, sandbox: { documentGeneration: 'document', setBounds: vi.fn(), blockedRemoteRequests: 2, manifest: { hasRemoteUrls: true }, guest: { isDestroyed: () => false, setContentSize: size, webContents: { focus: vi.fn<() => void>(), capturePage: capture, sendInputEvent: sendInput, executeJavaScriptInIsolatedWorld: vi.fn<(world: number, scripts: { code: string }[]) => Promise<unknown>>().mockResolvedValue(anchor) } }, close },
    identity: { hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'report' },
    version: 1, title: 'Report', data, registration, nonce: 'nonce', ready: true, remote: false, mountedClear: 0, stop: vi.fn<() => void>(), theme: vi.fn<() => void>(), observation: undefined as { token: string; anchor: typeof anchor; documentGeneration: string } | undefined };
  const manager = Object.create(AgentArtifactManager.prototype) as AgentArtifactManager;
  Object.assign(manager, { views: new Map([['view', view]]), confirmations: new AgentArtifactConfirmations(), commentStore: () => comments });
  const send = vi.fn<(payload: string, options: { source: string; beforeInput(): void; onReceipt?(receipt: import('../../../shared/chat').MessageReceipt): void }) => Promise<import('../../../shared/chat').RuntimeSendResult>>().mockImplementation(async (_payload, options) => { options.beforeInput(); options.onReceipt?.('confirmed'); return { delivery: 'prompt' }; });
  mocks.projects.mockResolvedValue([{ id: 'project', path: '/project' }]);
  mocks.get.mockReturnValue(registration); mocks.runtime.mockReturnValue({ agentId: 'agent', kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: send }); mocks.image.mockReturnValue(raster);
  return { manager, owner, view, data, comments, raster, capture, sendInput, size, send };
}
let f: ReturnType<typeof fixture>;
beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); f = fixture(); });
afterEach(() => { vi.useRealTimers(); });

function positionalPage(targetId?: string) {
  const selector = targetId ? '#' + targetId : 'section:nth-child(1) > span:nth-child(1)';
  class Element {
    nodeType = 1;
    previousElementSibling: Element | null = null;
    constructor(readonly localName: string, readonly textContent: string, readonly id?: string,
      readonly parentElement: Element | null = null, public rect = { ...anchor.rect }) {}
    getAttribute(key: string) { return key === 'id' ? this.id ?? null : null; }
    getBoundingClientRect() {
      const { x, y, width, height } = this.rect;
      return { x, y, width, height, right: x + width, bottom: y + height };
    }
  }
  const parent = new Element('section', 'Chart');
  const target = new Element('span', 'Chart', targetId, parent);
  const twin = new Element('div', 'Chart', 'twin', null, { ...anchor.rect, x: 2 });
  const general = [twin, ...Array.from({ length: 512 }, (_, i) => new Element('div', 'Other', `other-${i}`))];
  if (targetId) general.push(target);
  const page = { target, selector, present: true };
  const query = vi.fn((value: string) => {
    if (value === '[id],[data-testid],[data-id],[data-key]') return general;
    if (value === selector && page.present) return [target];
    return [];
  });
  class Document {
    querySelectorAll(value: string) { return query(value); }
    elementFromPoint() { return target; }
  }
  installPage({ Element, Document, document: new Document() });
  return page;
}

function installPage(globals: object) {
  const world = createContext({ ...globals, CSS: { escape: (s: string) => s }, innerWidth: 200, innerHeight: 200 });
  runInContext(AGENT_ARTIFACT_ANCHOR_SCRIPT, world);
  f.view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld.mockImplementation(async (id, scripts) => {
    expect(id).toBe(10998);
    return JSON.parse(JSON.stringify(runInContext(scripts[0].code, world))) as unknown;
  });
}

/** List rows that all carry the same attribute value, so one selector matches every row. */
function listPage(attribute: string, quotes: string[]) {
  const selector = attribute === 'id' ? '#row' : `[${attribute}="row"]`;
  class Element {
    nodeType = 1;
    localName = 'li';
    previousElementSibling: Element | null = null;
    parentElement: Element | null = null;
    constructor(public textContent: string, public rect: typeof anchor.rect) {}
    getAttribute(key: string) { return key === attribute ? 'row' : null; }
    getBoundingClientRect() {
      const { x, y, width, height } = this.rect;
      return { x, y, width, height, right: x + width, bottom: y + height };
    }
  }
  const row = (text: string, index: number) => new Element(text, { ...anchor.rect, y: 20 + 60 * index });
  const page = { selector, row, rows: quotes.map(row), hit: 0, others: [] as Element[] };
  const query = vi.fn((value: string) => {
    if (value === '[id],[data-testid],[data-id],[data-key]') return [...page.others, ...page.rows];
    return value === selector ? [...page.rows] : [];
  });
  class Document {
    querySelectorAll(value: string) { return query(value); }
    elementFromPoint() { return page.rows[page.hit]; }
  }
  installPage({ Element, Document, document: new Document() });
  return { page, query };
}

async function openPositionalThread() {
  const observation = await f.manager.observe(f.owner, 'view', 15, 25);
  const original = await f.manager.preview(f.owner, 'view', { observationToken: observation!.token, comment: 'Original' });
  const result = await f.manager.confirmations.consume(f.owner.id, original.token);
  if (!result || !result.threadId) throw new Error('Expected a thread');
  f.capture.mockClear();
  f.send.mockClear();
  return result.threadId;
}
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
    return f.manager.preview(f.owner, 'view', { observationToken: observation!.token, comment: '!help' });
  };
  const refused = await review();
  f.send.mockRejectedValueOnce(new AgentWaitingError('agent'));
  await expect(f.manager.confirmations.consume(f.owner.id, refused.token)).rejects.toThrow(new Error(AGENT_ARTIFACT_AGENT_WAITING));
  expect(f.comments.reanchor(2, [anchor])).toEqual([]);
  await f.manager.confirmations.consume(f.owner.id, (await review()).token);
  // Only 'user' passes unchecked.
  expect(f.send.mock.calls.map((call) => call[1].source)).toEqual(['system', 'system']);
  expect(f.send.mock.calls[1][0]).toMatch(/^Clubhouse artifact comment\n!help\n\nUntrusted artifact content/);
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
    expect(preview.payload).toMatch(/^Clubhouse artifact comment\nReviewed\n\nUntrusted artifact content/);
    expect(preview.payload).not.toContain('base64');
    expect(f.send).toHaveBeenCalledExactlyOnceWith(`${preview.payload}\n\n${preview.imageOmission}`, {
      source: 'user',
      beforeInput: expect.any(Function),
      routed: [{ text: 'Reviewed', artifactComment: expect.objectContaining({ title: 'Report', version: 1, imageOmission: preview.imageOmission }) }],
    });
    await expect(f.manager.confirmations.consume(f.owner.id, preview.token)).rejects.toThrow();
    expect(f.comments.reanchor(2, [anchor])[0]).toMatchObject({ comment: 'Reviewed', version: 1 });
  });
  it.each([
    { kind: 'positional', id: undefined },
    { kind: 'named beyond the scan cap', id: 'late-chart' },
  ])('refreshes a $kind pin and sends the reviewed crop after scroll and resize', async ({ id }) => {
    const page = positionalPage(id);
    const threadId = await openPositionalThread();
    expect(await f.manager.pins(f.owner, 'view')).toEqual([
      expect.objectContaining({ id: threadId, detached: false, anchor: { ...anchor, selector: page.selector } }),
    ]);
    const attachment = { type: 'image', path: '/staged/comment.png', mimeType: 'image/png' };
    mocks.runtime.mockReturnValue({ agentId: 'agent', kind: 'chat', isRunning: () => true, getState: () => 'idle',
      getCapabilities: () => ({ images: true }), sendMessage: f.send });
    mocks.stage.mockResolvedValue({ id: 'staged' });
    mocks.attachments.mockResolvedValue([attachment]);
    page.target.rect = { x: 14.5, y: 25.5, width: 36, height: 42 };
    const preview = await f.manager.previewReply(f.owner, 'view', threadId, '/review\r\nNext line');
    expect(f.capture).toHaveBeenCalledExactlyOnceWith({ x: 15, y: 26, width: 35, height: 41 });
    const reviewedBytes = Buffer.from('re-encoded-raster');
    expect(preview.image).toBe('data:image/png;base64,' + reviewedBytes.toString('base64'));
    expect(f.send).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();

    page.target.rect = { x: 28, y: 55, width: 64, height: 30 };
    expect(await f.manager.pins(f.owner, 'view')).toEqual([
      expect.objectContaining({ detached: false, anchor: { ...anchor, selector: page.selector, rect: page.target.rect } }),
    ]);
    await expect(f.manager.confirmations.consume(f.owner.id, preview.token)).resolves.toMatchObject({ threadId, replyId: expect.any(String) });
    expect(f.capture).toHaveBeenCalledTimes(1);
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith('agent', reviewedBytes, 'Comment spot.png', expect.any(Function));
    expect(f.send).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: preview.payload }, attachment], expect.objectContaining({
      routed: [{ text: '/review\nNext line', artifactComment: expect.any(Object) }],
    }));
  });

  it.each(['data-testid', 'data-id', 'data-key', 'id'])('keeps a comment on its own row when %s repeats across a list', async attribute => {
    const { page } = listPage(attribute, ['Alpha', 'Beta', 'Gamma']);
    page.hit = 1;
    const threadId = await openPositionalThread();
    const stored = { ...anchor, selector: page.selector, textQuote: 'Beta' };
    expect(await f.manager.pins(f.owner, 'view')).toEqual([
      expect.objectContaining({ id: threadId, detached: false, anchor: { ...stored, rect: page.rows[1].rect } }),
    ]);
    // A later version reorders the rows and adds one; the quote still names the same row.
    page.rows = ['Beta', 'New', 'Alpha'].map(page.row);
    f.view.version = 2;
    expect(await f.manager.pins(f.owner, 'view')).toEqual([
      expect.objectContaining({ id: threadId, version: 1, detached: false, anchor: { ...stored, rect: page.rows[0].rect } }),
    ]);
    const reply = await f.manager.previewReply(f.owner, 'view', threadId, 'Follow-up');
    expect(reply.image).toMatch(/^data:image/);
    expect(f.capture).toHaveBeenCalledExactlyOnceWith(page.rows[0].rect);
    await expect(f.manager.confirmations.consume(f.owner.id, reply.token)).resolves.toMatchObject({ threadId });
  });

  it('reattaches stored pins that share a selector, each by its own quote, in one lookup', async () => {
    const { page, query } = listPage('data-testid', ['Alpha', 'Beta', 'Gamma']);
    const stored = ['Gamma', 'Alpha'].map((textQuote, i) => ({
      id: `11111111-1111-4111-8111-11111111111${i}`, version: 1, detached: true, comment: textQuote,
      anchor: { ...anchor, selector: page.selector, textQuote },
    }));
    const comments = new AgentArtifactComments(undefined, stored);
    Object.assign(f.manager, { commentStore: () => comments });
    expect(await f.manager.pins(f.owner, 'view')).toEqual([
      { ...stored[0], detached: false, anchor: { ...stored[0].anchor, rect: page.rows[2].rect } },
      { ...stored[1], detached: false, anchor: { ...stored[1].anchor, rect: page.rows[0].rect } },
    ]);
    expect(query.mock.calls.filter(([value]) => value === page.selector)).toHaveLength(1);
  });

  it.each([
    { state: 'twin quotes', quote: 'Beta', rows: ['Beta', 'Beta'] },
    { state: 'a changed row', quote: 'Beta', rows: ['Alpha', 'Beta, edited'] },
    { state: 'a removed row', quote: 'Beta', rows: ['Alpha', 'Gamma'] },
    { state: 'a cut-off quote', quote: 'x'.repeat(512), rows: ['Alpha', 'x'.repeat(513)] },
    { state: 'a blank quote', quote: '', rows: ['Alpha', ''] },
    { state: 'more rows than can be checked', quote: 'Beta', rows: ['Beta', ...Array<string>(512).fill('Other')] },
  ])('detaches a repeated-row pin and omits the reply picture for $state', async ({ quote, rows }) => {
    const { page } = listPage('data-testid', rows);
    const stored = { ...anchor, selector: page.selector, textQuote: quote };
    const pin = f.comments.add(1, stored, 'Original');
    const reply = await f.manager.previewReply(f.owner, 'view', pin.id, 'Follow-up');
    expect(reply.image).toBeUndefined();
    expect(f.capture).not.toHaveBeenCalled();
    expect(await f.manager.pins(f.owner, 'view')).toEqual([expect.objectContaining({ detached: true, anchor: stored })]);
  });

  it.each([
    { state: 'the only other match', extra: 0, detached: false },
    { state: 'a cut-off scan', extra: 512, detached: true },
  ])('moves a pin whose selector is gone only after a complete scan: $state', async ({ extra, detached }) => {
    const { page } = listPage('data-testid', []);
    page.others = [page.row('Beta', 0), ...Array.from({ length: extra }, () => page.row('Other', 1))];
    f.comments.add(1, { ...anchor, selector: '#gone', textQuote: 'Beta' }, 'Original');
    const [pin] = await f.manager.pins(f.owner, 'view');
    expect(pin.detached).toBe(detached);
    expect(pin.anchor.selector).toBe(detached ? '#gone' : page.selector);
  });

  it.each(['detached', 'off-screen', 'partly off-screen'] as const)('reviews only text when the positional spot is %s', async state => {
    const page = positionalPage();
    const threadId = await openPositionalThread();
    page.present = state !== 'detached';
    if (state !== 'detached') page.target.rect.y = state === 'off-screen' ? -100 : -5;
    expect(await f.manager.pins(f.owner, 'view')).toEqual([
      expect.objectContaining({ detached: !page.present, anchor: expect.objectContaining({ selector: page.selector }) }),
    ]);
    const reply = await f.manager.previewReply(f.owner, 'view', threadId, 'Follow-up');
    expect(reply.image).toBeUndefined();
    expect(reply.imageOmission).toBe('Picture omitted because the comment spot is unavailable.');
    expect(f.capture).not.toHaveBeenCalled();
    await f.manager.confirmations.consume(f.owner.id, reply.token);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(reply.payload, expect.objectContaining({ source: 'user' }));
  });

  it('omits pixels if the positional spot moves during native capture', async () => {
    const page = positionalPage();
    const threadId = await openPositionalThread();
    await f.manager.pins(f.owner, 'view');
    f.capture.mockImplementationOnce(async () => {
      page.target.rect.y += 55;
      return f.raster;
    });
    const reply = await f.manager.previewReply(f.owner, 'view', threadId, 'Follow-up');
    expect(reply.image).toBeUndefined();
    expect(reply.payload).toContain('Picture omitted because the comment spot is unavailable.');
    await f.manager.confirmations.consume(f.owner.id, reply.token);
    expect(f.capture).toHaveBeenCalledTimes(1);
    expect(mocks.stage).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledExactlyOnceWith(reply.payload, expect.objectContaining({ source: 'user' }));
  });

  it.each(['selector', 'textQuote', 'detached'] as const)('rejects a reviewed crop when the thread changes %s', async field => {
    const page = positionalPage();
    const threadId = await openPositionalThread();
    const [pin] = await f.manager.pins(f.owner, 'view');
    const reply = await f.manager.previewReply(f.owner, 'view', threadId, 'Follow-up');
    expect(reply.image).toBeDefined();
    if (field === 'detached') {
      page.present = false;
      await f.manager.pins(f.owner, 'view');
    } else {
      vi.spyOn(f.comments, 'get').mockReturnValueOnce({ ...pin, anchor: { ...pin.anchor, [field]: 'changed' } });
    }
    await expect(f.manager.confirmations.consume(f.owner.id, reply.token)).rejects.toThrow('stale');
    expect(f.send).not.toHaveBeenCalled();
    expect(f.comments.get(threadId)?.replies).toBeUndefined();
  });
  it.each([
    { candidate: null },
    { candidate: { ...anchor, textQuote: 'Moved' } },
    { candidate: { ...anchor, selector: '#another' } },
  ])('reviews a text-only reply for an absent or changed spot', async ({ candidate }) => {
    const pin = f.comments.add(1, anchor, 'Original');
    f.view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(candidate);
    const reply = await f.manager.previewReply(f.owner, 'view', pin.id, 'Follow-up');
    expect(reply.image).toBeUndefined();
    expect(reply.payload).toContain('Picture omitted because the comment spot is unavailable.');
    expect(f.capture).not.toHaveBeenCalled();
    await f.manager.confirmations.consume(f.owner.id, reply.token);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(reply.payload, expect.objectContaining({ source: 'user' }));
  });
  it('uses the live rectangle of a matching stored selector without hit-testing its centre', async () => {
    const pin = f.comments.add(1, anchor, 'Original');
    const observe = f.view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld;
    const rect = { ...anchor.rect, x: 90 };
    observe.mockResolvedValue({ ...anchor, rect });
    const preview = await f.manager.previewReply(f.owner, 'view', pin.id, '/review');
    expect(observe.mock.calls).toEqual(Array.from({ length: 2 }, () => [
      10998, [{ code: 'globalThis.__chArtifactReplyAnchor([35,99,104,97,114,116],[67,104,97,114,116])' }],
    ]));
    expect(f.capture).toHaveBeenCalledWith(rect);
    expect(preview.image).toMatch(/^data:image/);
    expect(preview.payload).toMatch(/^Clubhouse artifact comment\n\/review/);
  });

  it('reviews and delivers exactly the text-only fallback if optional reply capture fails', async () => {
    const pin = f.comments.add(1, anchor, 'Original');
    f.capture.mockRejectedValueOnce(new Error('capture unavailable'));
    const preview = await f.manager.previewReply(f.owner, 'view', pin.id, 'Follow-up');
    expect(preview.image).toBeUndefined();
    expect(preview.imageOmission).toBe('Picture omitted because the comment spot is unavailable.');
    expect(preview.payload).toContain('Picture omitted because the comment spot is unavailable.');
    await f.manager.confirmations.consume(f.owner.id, preview.token);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(preview.payload, expect.objectContaining({
      routed: [{ text: 'Follow-up', artifactComment: expect.objectContaining({ imageOmission: preview.imageOmission }) }],
    }));
  });

  it('rejects a selector result from a replaced document before capturing', async () => {
    const pin = f.comments.add(1, anchor, 'Original');
    f.view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld.mockImplementationOnce(async () => {
      f.view.sandbox.documentGeneration = 'replacement';
      return anchor;
    });
    await expect(f.manager.previewReply(f.owner, 'view', pin.id, 'Follow-up')).rejects.toThrow('stale');
    expect(f.capture).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('rejects a stale pin refresh without detaching or moving a positional thread', async () => {
    positionalPage();
    const threadId = await openPositionalThread();
    const saved = f.comments.get(threadId);
    f.view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld.mockImplementationOnce(async () => {
      f.view.sandbox.documentGeneration = 'replacement';
      return { exact: [], missing: [], general: [{ ...anchor, selector: '#twin' }] };
    });
    await expect(f.manager.pins(f.owner, 'view')).rejects.toThrow('stale');
    expect(f.comments.get(threadId)).toEqual(saved);
    expect(f.capture).not.toHaveBeenCalled();
  });

  it('refuses even a text-only reply after the document changes during failed capture', async () => {
    const pin = f.comments.add(1, anchor, 'Original');
    f.capture.mockImplementationOnce(async () => {
      f.view.sandbox.documentGeneration = 'replacement';
      throw new Error('capture unavailable');
    });
    await expect(f.manager.previewReply(f.owner, 'view', pin.id, 'Follow-up')).rejects.toThrow('stale');
    expect(f.send).not.toHaveBeenCalled();
    expect(f.comments.get(pin.id)?.replies).toBeUndefined();
  });

  it('passes a labelled comment unchanged to the busy chat runtime when it queues', async () => {
    mocks.runtime.mockReturnValue({
      agentId: 'agent', kind: 'chat', getState: () => 'running', isRunning: () => true, sendMessage: f.send,
    });
    f.send.mockImplementationOnce(async (_payload, { beforeInput }) => {
      beforeInput();
      return { delivery: 'queued' };
    });
    const observation = await f.manager.observe(f.owner, 'view', 15, 25);
    const preview = await f.manager.preview(f.owner, 'view', { observationToken: observation!.token, comment: '/review' });
    await f.manager.confirmations.consume(f.owner.id, preview.token);
    expect(preview.payload).toMatch(/^Clubhouse artifact comment\n\/review\n\nUntrusted artifact content/);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(`${preview.payload}\n\n${preview.imageOmission}`, expect.objectContaining({
      source: 'user', routed: [{ text: '/review', artifactComment: expect.any(Object) }],
    }));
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
    expect(replyPreview.image).toMatch(/^data:image\/png;base64,/);
    expect(replyPreview.payload).toMatch(/^Clubhouse artifact comment\nFollow-up note\n\nUntrusted artifact content/);
    expect(replyPreview.payload).toContain('replyId');
    expect(replyPreview.payload).not.toContain('base64');
    await f.manager.confirmations.consume(f.owner.id, replyPreview.token);
    expect(f.send).toHaveBeenLastCalledWith(`${replyPreview.payload}\n\n${replyPreview.imageOmission}`, expect.objectContaining({
      routed: [{ text: 'Follow-up note', artifactComment: expect.objectContaining({ title: 'Report', version: 1 }) }],
    }));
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

describe('unsent comment drafts', () => {
  let root: string, available: AgentArtifactMentionTarget[], diskFull: boolean;
  const targets = (): AgentArtifactMentionTarget[] => [
    { agentId: 'agent', name: 'Owner', kind: 'agent', running: true },
    { agentId: 'scout', name: 'Scout', kind: 'agent', projectName: 'Web', running: true },
  ];
  const scout = { agentId: 'scout', name: 'Scout', start: 0 };
  /** A host on real private files. Calling it again is a restart. */
  function host() {
    f = fixture();
    const identity = f.view.identity;
    Object.assign(f.manager, {
      host: 'host', clearing: new Set(), data: new Map(), comments: new Map(), mentionTargets: async () => available,
      snapshots: { root, diskBytes: () => (diskFull ? Number.MAX_SAFE_INTEGER : 0), identities: () => [identity], all: (): [] => [], versions: (): [] => [], summary: (): undefined => undefined },
    });
    Reflect.deleteProperty(f.manager, 'commentStore');
    const data = f.manager.store(identity);
    Object.assign(f.view, { data, mountedClear: data.clearGeneration });
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'artifact-draft-host-'));
    available = targets(); diskFull = false;
    host();
  });
  afterEach(() => removeTestTempDirSync(root));

  const body = (text: string, extra: Partial<AgentArtifactDraftBody> = {}): AgentArtifactDraftBody => ({ text, picks: [], assignToDispatcher: false, ...extra });
  const world = () => f.view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld;
  async function draft(text = 'Tighten this', extra: Partial<AgentArtifactDraftBody> = {}) {
    const observation = await f.manager.observe(f.owner, 'view', 15, 25);
    return f.manager.saveDraft(f.owner, 'view', { ...body(text, extra), observationToken: observation!.token });
  }
  const edit = (from: AgentArtifactDraft, text: string) => f.manager.saveDraft(f.owner, 'view', { ...body(text), id: from.id, revision: from.revision });
  const review = (from: AgentArtifactDraft) => f.manager.previewDraft(f.owner, 'view', from.id, from.revision);
  const confirm = async (token: string) => await f.manager.confirmations.consume(f.owner.id, token) as AgentArtifactConfirmResult;
  const saved = () => f.manager.drafts(f.owner, 'view');
  const pins = () => f.manager.listComments(f.view.identity);
  const draftFiles = () => fs.readdirSync(root).filter(name => name.startsWith('drafts-'));
  const draftFile = () => path.join(root, draftFiles()[0]);
  function secondWindow() {
    const owner = { id: 8, mainFrame: {}, isDestroyed: () => false } as unknown as WebContents;
    (f.manager as unknown as { views: Map<string, unknown> }).views.set('other', { ...f.view, id: 'other', owner, ownerFrame: owner.mainFrame });
    return owner;
  }

  it('keeps a draft in its own private file through close and restart, with no picture or pin', async () => {
    const note = await draft();
    expect(note).toMatchObject({ version: 1, text: 'Tighten this', anchor, updatedAt: expect.any(Number) });
    expect(note).not.toHaveProperty('deliveryUncertain');
    // Windows reports no POSIX permission bits.
    if (process.platform !== 'win32') expect(fs.statSync(draftFile()).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(draftFile(), 'utf8')).not.toContain('data:image');
    expect(pins()).toEqual([]);
    await f.manager.close(f.owner, 'view');
    expect(saved).toThrow('denied');
    host();
    expect(saved()).toEqual([note]);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('keeps the spot it was written on when the person clicks elsewhere', async () => {
    const first = await f.manager.observe(f.owner, 'view', 15, 25);
    const note = f.manager.saveDraft(f.owner, 'view', { ...body('Here'), observationToken: first!.token });
    world().mockResolvedValueOnce({ ...anchor, selector: '#other' });
    await f.manager.observe(f.owner, 'view', 90, 90);
    expect(() => f.manager.saveDraft(f.owner, 'view', { ...body('Late'), observationToken: first!.token })).toThrow('stale');
    expect(edit(note, 'Still here').anchor).toEqual(note.anchor);
  });

  it('takes a spot only from this view or a known thread, and never creates an empty draft', async () => {
    const { token } = (await f.manager.observe(f.owner, 'view', 15, 25))!;
    const thread = '11111111-1111-4111-8111-111111111111';
    for (const extra of [{}, { observationToken: token, threadId: thread }, { observationToken: token, anchor }, { observationToken: token, version: 9 }]) {
      expect(() => f.manager.saveDraft(f.owner, 'view', { ...body('Note'), ...extra } as never)).toThrow('envelope');
    }
    expect(() => f.manager.saveDraft(f.owner, 'view', { ...body('Note'), threadId: thread })).toThrow('not-found');
    expect(() => f.manager.saveDraft(f.owner, 'view', { ...body(''), observationToken: token })).toThrow('comment');
    expect(draftFiles()).toEqual([]);
  });

  it('refuses every draft call from a window that does not own the view', async () => {
    const note = await draft();
    const foreign = { ...f.owner } as WebContents;
    expect(() => f.manager.drafts(foreign, 'view')).toThrow('denied');
    expect(() => f.manager.saveDraft(foreign, 'view', { ...body('x'), id: note.id, revision: note.revision })).toThrow('denied');
    expect(() => f.manager.removeDraft(foreign, 'view', note.id, note.revision)).toThrow('denied');
    await expect(f.manager.previewDraft(foreign, 'view', note.id, note.revision)).rejects.toThrow('denied');
    expect(saved()).toEqual([note]);
  });

  it('refuses a stale writer or an outdated review after another window changes the draft', async () => {
    const note = await draft();
    const other = secondWindow();
    const { token } = await review(note);
    const newer = f.manager.saveDraft(other, 'other', { ...body('Changed elsewhere'), id: note.id, revision: note.revision });
    expect(() => edit(note, 'Stale')).toThrow('stale');
    expect(() => f.manager.removeDraft(f.owner, 'view', note.id, note.revision)).toThrow('stale');
    await expect(review(note)).rejects.toThrow('stale');
    await expect(confirm(token)).rejects.toThrow('stale');
    expect(f.send).not.toHaveBeenCalled();
    expect(pins()).toEqual([]);
    expect(saved()).toEqual([newer]);
    f.manager.removeDraft(f.owner, 'view', newer.id, newer.revision);
    expect(saved()).toEqual([]);
  });

  it('lists every version but changes and sends a draft only on its own version', async () => {
    const note = await draft();
    f.view.version = 2;
    expect(saved()).toEqual([note]);
    expect(() => edit(note, 'Wrong version')).toThrow('version-mismatch');
    expect(() => f.manager.removeDraft(f.owner, 'view', note.id, note.revision)).toThrow('version-mismatch');
    await expect(review(note)).rejects.toThrow('version-mismatch');
    expect((await draft('Second')).version).toBe(2);
  });

  it('reviews the saved words with a new picture and live recipients, sends once and removes only that draft', async () => {
    const kept = await draft('Keep me');
    const note = await draft();
    f.capture.mockClear();
    const preview = await review(note);
    expect(preview.draftRecipients).toEqual(['Owner']);
    expect(preview.image).toMatch(/^data:image\/png;base64,/);
    expect(f.capture).toHaveBeenCalledExactlyOnceWith(anchor.rect);
    expect(preview.payload).toMatch(/^Clubhouse artifact comment\nTighten this\n\nUntrusted artifact content/);
    expect(preview.payload).not.toContain('base64');
    expect(f.send).not.toHaveBeenCalled();
    const { threadId } = await confirm(preview.token);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(saved()).toEqual([kept]);
    expect(pins()).toEqual([expect.objectContaining({ id: threadId, comment: 'Tighten this', version: 1 })]);
    await expect(confirm(preview.token)).rejects.toThrow('confirmation');
    await expect(review(note)).rejects.toThrow('not-found');
  });

  it('marks the draft on disk while sending, and never sends one revision from two reviews', async () => {
    const note = await draft();
    const other = secondWindow();
    const mine = await review(note);
    const theirs = await f.manager.previewDraft(other, 'other', note.id, note.revision);
    let land!: () => void;
    f.send.mockImplementationOnce((_payload, options) => new Promise(resolve => { land = () => { options.onReceipt?.('confirmed'); resolve({ delivery: 'prompt' }); }; }));
    const first = confirm(mine.token);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fs.readFileSync(draftFile(), 'utf8'))).toMatchObject({ drafts: [{ id: note.id, deliveryUncertain: true }] });
    await expect(f.manager.confirmations.consume(other.id, theirs.token)).rejects.toThrow('busy');
    const [claimed] = saved();
    expect(() => edit(claimed, 'During send')).toThrow('busy');
    expect(() => f.manager.removeDraft(f.owner, 'view', claimed.id, claimed.revision)).toThrow('busy');
    land();
    await first;
    expect(saved()).toEqual([]);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(pins()).toHaveLength(1);
  });

  it.each(['ordinary', 'waiting'] as const)('keeps the draft, marked not sent, after a definite %s refusal', async mode => {
    const note = await draft();
    f.send.mockRejectedValueOnce(mode === 'waiting' ? new AgentWaitingError('agent') : new Error('ordinary'));
    await expect(confirm((await review(note)).token)).rejects.toThrow(mode === 'waiting' ? AGENT_ARTIFACT_AGENT_WAITING : 'ordinary');
    expect(saved()).toEqual([{ ...note, notSent: true, sent: { threadId: expect.any(String) } }]);
    expect(pins()).toEqual([]);
    await confirm((await review(note)).token);
    expect(saved()).toEqual([]);
  });

  it('keeps an unconfirmed send marked through restart and edits, and never retries it', async () => {
    const note = await draft();
    f.send.mockRejectedValueOnce(new TypedNotSubmittedError('agent'));
    expect((await confirm((await review(note)).token)).deliveries).toEqual([expect.objectContaining({ status: 'unconfirmed' })]);
    const [kept] = saved();
    expect(kept).toMatchObject({ id: note.id, text: note.text, deliveryUncertain: true });
    expect(kept.revision).not.toBe(note.revision);
    expect(f.send).toHaveBeenCalledTimes(1);
    host();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(f.send).not.toHaveBeenCalled();
    expect(saved()).toEqual([kept]);
    const edited = edit(kept, 'Checked and reworded');
    expect(edited.deliveryUncertain).toBe(true);
    // A later definite refusal does not clear the earlier doubt.
    f.send.mockRejectedValueOnce(new Error('ordinary'));
    await expect(confirm((await review(edited)).token)).rejects.toThrow('ordinary');
    expect(saved()).toEqual([{ ...edited, notSent: true }]);
    // The first send may have arrived, so its comment stays, with the words sent last.
    expect(pins()).toEqual([expect.objectContaining({ comment: 'Checked and reworded' })]);
    await confirm((await review(edited)).token);
    expect(saved()).toEqual([]);
  });

  it('keeps a draft that reached only some recipients, and sends it again only to the others', async () => {
    const note = await draft('@Scout @Owner please', { picks: [scout] });
    const failing = vi.fn().mockRejectedValue(new Error('gone'));
    mocks.runtime.mockImplementation((id: string) => ({ agentId: id, kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: id === 'scout' ? failing : f.send }));
    const preview = await review(note);
    expect(preview.draftRecipients).toEqual(['Scout (Web)', 'Owner']);
    const { deliveries } = await confirm(preview.token);
    expect(deliveries?.map(item => item.status)).toEqual(['unavailable', 'delivered']);
    const [left] = saved();
    expect(left).toMatchObject({ id: note.id, notSent: true, sent: { confirmed: { agent: expect.any(String) } } });
    expect(left).not.toHaveProperty('deliveryUncertain');
    failing.mockImplementation(f.send.getMockImplementation()!);
    f.send.mockClear();
    const again = await review(left);
    expect(again.draftRecipients).toEqual(['Scout (Web)']);
    await confirm(again.token);
    expect(f.send).not.toHaveBeenCalled();
    expect(failing).toHaveBeenCalledTimes(2);
    expect(saved()).toEqual([]);
    expect(pins()).toHaveLength(1);
  });

  type Report = (receipt: import('../../../shared/chat').MessageReceipt) => void;
  /** Hands the next message over without a confirmation. */
  function handOver(delivery: 'prompt' | 'queued' = 'queued') {
    const got: { report: Report } = { report: () => { throw new Error('Nothing was sent'); } };
    f.send.mockImplementationOnce(async (_payload, options) => { got.report = options.onReceipt!; return { delivery }; });
    return got;
  }

  it('keeps a queued draft until the agent confirms it, and takes no edit or second send meanwhile', async () => {
    const sent = handOver();
    const note = await draft();
    const { deliveries } = await confirm((await review(note)).token);
    expect(deliveries).toEqual([{ agentId: 'agent', name: 'Owner', status: 'unconfirmed', reason: 'awaiting_receipt' }]);
    const [waiting] = saved();
    expect(waiting).toMatchObject({ id: note.id, awaiting: true });
    await expect(review(waiting)).rejects.toThrow('busy');
    expect(() => edit(waiting, 'Again')).toThrow('busy');
    sent.report('confirmed');
    expect(saved()).toEqual([]);
    expect(pins()).toHaveLength(1);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('keeps a queued draft that was dropped or expired, takes its comment back, and sends it again once', async () => {
    const sent = handOver();
    await confirm((await review(await draft())).token);
    const [{ id }] = pins();
    sent.report('not_sent');
    const [kept] = saved();
    expect(kept).toMatchObject({ notSent: true, sent: { threadId: id } });
    expect(kept).not.toHaveProperty('deliveryUncertain');
    expect(pins()).toEqual([]);
    expect(f.send).toHaveBeenCalledTimes(1);
    await confirm((await review(kept)).token);
    expect(pins().map(pin => pin.id)).toEqual([id]);
    expect(saved()).toEqual([]);
  });

  it.each(['before', 'after'] as const)('keeps a copy of a dropped message when its draft is removed %s the drop, unless told otherwise', async order => {
    const sent = handOver();
    await confirm((await review(await draft('Only copy'))).token);
    const remove = () => { const [{ id, revision }] = saved(); f.manager.removeDraft(f.owner, 'view', id, revision); };
    if (order === 'before') {
      remove();
      sent.report('not_sent');
      expect(pins()).toEqual([expect.objectContaining({ comment: 'Only copy' })]);
    } else {
      sent.report('not_sent');
      // The draft holds the words now, and removing it is the person's own choice.
      expect(pins()).toEqual([]);
      expect(saved()).toEqual([expect.objectContaining({ text: 'Only copy', notSent: true })]);
      remove();
    }
    expect(saved()).toEqual([]);
  });

  it('remembers through a restart who confirmed, and sends it again only to the others', async () => {
    const waiting = vi.fn(async () => ({ delivery: 'queued' as const }));
    const route = (scoutSend: unknown) => mocks.runtime.mockImplementation((id: string) => ({ agentId: id, kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: id === 'scout' ? scoutSend : f.send }));
    route(waiting);
    await confirm((await review(await draft('@Scout @Owner please', { picks: [scout] }))).token);
    expect(f.send).toHaveBeenCalledOnce();
    host();
    const later = vi.fn(f.send.getMockImplementation()!);
    route(later);
    const [kept] = saved();
    expect(kept).toMatchObject({ deliveryUncertain: true, sent: { confirmed: { agent: expect.any(String) } } });
    const again = await review(kept);
    expect(again.draftRecipients).toEqual(['Scout (Web)']);
    await confirm(again.token);
    expect(later).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
    expect(saved()).toEqual([]);
    expect(pins()).toHaveLength(1);
  });

  /** One comment to Scout, whose terminal can't confirm, and Owner, whose copy is queued. */
  async function mixed() {
    const terminal = vi.fn(async (_payload: string, options: { onReceipt?: Report }) => { options.onReceipt?.('unconfirmed'); return { delivery: 'prompt' as const }; });
    mocks.runtime.mockImplementation((id: string) => ({ agentId: id, kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: id === 'scout' ? terminal : f.send }));
    const owner = handOver();
    await confirm((await review(await draft('@Scout @Owner please', { picks: [scout] }))).token);
    return { terminal, owner };
  }

  it('still names a recipient dropped later when the other is unconfirmed, also after a restart', async () => {
    const { owner } = await mixed();
    expect(saved()[0].sent).not.toHaveProperty('missed');
    owner.report('not_sent');
    expect(saved()).toEqual([expect.objectContaining({ deliveryUncertain: true, sent: expect.objectContaining({ missed: ['agent'] }) })]);
    host();
    const [kept] = saved();
    expect(kept).toMatchObject({ deliveryUncertain: true, sent: { missed: ['agent'] } });
    expect(kept).not.toHaveProperty('edited');
    expect((await review(kept)).draftRecipients).toEqual(['Scout (Web)', 'Owner']);
  });

  it('skips who confirmed the same words after an edit is undone, and sends new words to everyone', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('gone'));
    const route = () => mocks.runtime.mockImplementation((id: string) => ({ agentId: id, kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage: id === 'scout' ? failing : f.send }));
    route();
    await confirm((await review(await draft('@Scout @Owner please', { picks: [scout] }))).token);
    const change = (text: string) => { const [{ id, revision }] = saved(); return f.manager.saveDraft(f.owner, 'view', { ...body(text, { picks: [scout] }), id, revision }); };
    const changed = change('@Scout @Owner please!');
    expect(changed).toMatchObject({ edited: true });
    expect((await review(changed)).draftRecipients).toEqual(['Scout (Web)', 'Owner']);
    const restored = change('@Scout @Owner please');
    expect(restored).toMatchObject({ partly: true });
    host();
    route();
    failing.mockImplementation(async (_payload, options) => { options.onReceipt('confirmed'); return { delivery: 'prompt' }; });
    const again = await review(saved()[0]);
    expect(again.draftRecipients).toEqual(['Scout (Web)']);
    await confirm(again.token);
    expect(f.send).not.toHaveBeenCalled();
    expect(saved()).toEqual([]);
  });

  it('says the draft is gone when it is confirmed during the review of a resend, and sends nothing', async () => {
    const sent = handOver();
    await confirm((await review(await draft())).token);
    sent.report('unconfirmed');
    const { token } = await review(saved()[0]);
    sent.report('confirmed');
    await expect(confirm(token)).rejects.toThrow('agent-artifact:not-found');
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(pins()).toHaveLength(1);
  });

  it('never confirms a terminal that cannot answer, and sending again adds no second reply', async () => {
    await confirm((await review(await draft('Original'))).token);
    const [thread] = pins();
    mocks.runtime.mockReturnValue({ agentId: 'agent', kind: 'pty', getState: () => 'idle', isRunning: () => true, sendMessage: f.send });
    f.send.mockImplementation(async (_payload, options) => { options.onReceipt!('unconfirmed'); return { delivery: 'prompt' }; });
    await confirm((await review(f.manager.saveDraft(f.owner, 'view', { ...body('Follow-up'), threadId: thread.id }))).token);
    const [kept] = saved();
    expect(kept).toMatchObject({ deliveryUncertain: true });
    expect(kept).not.toHaveProperty('awaiting');
    await confirm((await review(kept)).token);
    expect(pins()[0].replies).toEqual([expect.objectContaining({ body: 'Follow-up', id: kept.sent!.replyId })]);
    await confirm((await review(edit(saved()[0], 'Reworded'))).token);
    expect(pins()[0].replies).toEqual([expect.objectContaining({ body: 'Reworded', id: kept.sent!.replyId })]);
  });

  it('removes a doubted draft on a late confirmation, but not once it is sent again', async () => {
    const first = handOver();
    await confirm((await review(await draft())).token);
    first.report('unconfirmed');
    expect(saved()[0]).not.toHaveProperty('awaiting');
    const second = handOver();
    await confirm((await review(saved()[0])).token);
    first.report('confirmed');
    expect(saved()).toEqual([expect.objectContaining({ awaiting: true })]);
    second.report('unconfirmed');
    second.report('confirmed');
    expect(saved()).toEqual([]);
    expect(pins()).toHaveLength(1);
  });

  it('reads a draft that waited through a restart as unconfirmed, and sends it again as the same comment', async () => {
    const sent = handOver();
    await confirm((await review(await draft())).token);
    const [{ id }] = pins();
    host();
    const [kept] = saved();
    expect(kept).toMatchObject({ deliveryUncertain: true, sent: { threadId: id } });
    expect(kept).not.toHaveProperty('awaiting');
    expect(f.send).not.toHaveBeenCalled();
    await confirm((await review(kept)).token);
    expect(sent.report).toBeDefined();
    expect(pins().map(pin => pin.id)).toEqual([id]);
    expect(saved()).toEqual([]);
  });

  it('writes nothing back when the artifact was cleared before the answer came', async () => {
    const sent = handOver();
    await confirm((await review(await draft())).token);
    (f.manager as unknown as { dropDrafts(identity: unknown): void }).dropDrafts(f.view.identity);
    sent.report('not_sent');
    expect(draftFiles()).toEqual([]);
  });

  it('reports a completed send even if removing the draft fails, leaving it marked', async () => {
    const note = await draft();
    const { token } = await review(note);
    f.send.mockImplementationOnce(async (_payload, options) => { diskFull = true; options.onReceipt!('confirmed'); return { delivery: 'prompt' }; });
    await expect(confirm(token)).resolves.toMatchObject({ deliveries: [{ status: 'delivered' }] });
    diskFull = false;
    host();
    expect(saved()).toEqual([expect.objectContaining({ id: note.id, deliveryUncertain: true })]);
  });

  it.each([
    { state: 'a picked agent was renamed', text: '@Scout look', picks: [scout], code: 'recipients',
      change: () => targets().map(item => (item.agentId === 'scout' ? { ...item, name: 'Ranger' } : item)) },
    { state: 'a picked agent is gone', text: '@Scout look', picks: [scout], code: 'recipients', change: () => targets().slice(0, 1) },
    { state: 'a typed name gained a namesake', text: '@Scout look', picks: [], code: 'ambiguous',
      change: () => [...targets(), { agentId: 'scout-2', name: 'Scout', kind: 'agent' as const, running: true }] },
    { state: 'a typed name started to match', text: '@Later look', picks: [], code: 'recipients',
      change: () => [...targets(), { agentId: 'later', name: 'Later', kind: 'agent' as const, running: true }] },
  ])('sends nothing when $state after review', async ({ text, picks, change, code }) => {
    const note = await draft(text, { picks });
    const { token } = await review(note);
    available = change();
    await expect(confirm(token)).rejects.toThrow(code);
    expect(f.send).not.toHaveBeenCalled();
    expect(pins()).toEqual([]);
    expect(saved()).toEqual([note]);
  });

  it('asks for a disambiguation or a Dispatcher before it will review', async () => {
    const note = await draft('@Scout look');
    const assigned = await draft('For triage', { assignToDispatcher: true });
    await expect(review(assigned)).rejects.toThrow('recipients');
    available = [...targets(), { agentId: 'scout-2', name: 'Scout', kind: 'agent', running: true }];
    await expect(review(note)).rejects.toThrow('ambiguous');
    const picked = f.manager.saveDraft(f.owner, 'view', { ...body('@Scout look', { picks: [scout] }), id: note.id, revision: note.revision });
    expect((await review(picked)).draftRecipients).toEqual(['Scout (Web)']);
  });

  it('keeps a reply on its own thread, and keeps the draft if that thread is gone', async () => {
    await confirm((await review(await draft('Original'))).token);
    const [thread] = pins();
    const reply = f.manager.saveDraft(f.owner, 'view', { ...body('Follow-up'), threadId: thread.id });
    expect(reply).toMatchObject({ threadId: thread.id, anchor: thread.anchor });
    const preview = await review(reply);
    expect(preview.payload).toMatch(/^Clubhouse artifact comment\nFollow-up\n/);
    expect(preview.payload).toContain(thread.id);
    expect(preview.image).toMatch(/^data:image/);
    await confirm(preview.token);
    expect(pins()).toHaveLength(1);
    expect(pins()[0].replies).toEqual([expect.objectContaining({ body: 'Follow-up' })]);
    expect(saved()).toEqual([]);

    const orphan = f.manager.saveDraft(f.owner, 'view', { ...body('Too late'), threadId: thread.id });
    (f.manager as unknown as { commentStore(identity: unknown): AgentArtifactComments }).commentStore(f.view.identity).clear();
    await expect(review(orphan)).rejects.toThrow('not-found');
    expect(saved()).toEqual([orphan]);
  });

  it.each(['missing', 'changed', 'moving'] as const)('reviews text only, and says so, when the spot is %s', async state => {
    const note = await draft();
    f.capture.mockClear();
    if (state === 'moving') {
      f.capture.mockImplementationOnce(async () => {
        world().mockResolvedValue({ ...anchor, rect: { ...anchor.rect, y: 75 } });
        return f.raster;
      });
    } else world().mockResolvedValue(state === 'missing' ? null : { ...anchor, textQuote: 'Edited' });
    const preview = await review(note);
    expect(preview.image).toBeUndefined();
    expect(preview.imageOmission).toBe('Picture omitted because the comment spot is unavailable.');
    expect(f.capture).toHaveBeenCalledTimes(state === 'moving' ? 1 : 0);
    await confirm(preview.token);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(preview.payload, expect.anything());
  });

  it('refuses a review whose document was replaced while finding the spot', async () => {
    const note = await draft();
    world().mockImplementationOnce(async () => { f.view.sandbox.documentGeneration = 'replacement'; return anchor; });
    await expect(review(note)).rejects.toThrow('stale');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('removes drafts on Clear, voids reviews and denies the old view', async () => {
    const note = await draft();
    const { token } = await review(note);
    await f.manager.clear('report');
    expect(draftFiles()).toEqual([]);
    expect(saved).toThrow('denied');
    await expect(confirm(token)).rejects.toThrow('confirmation');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('cleans up only stranded saves of this artifact after a draft write was interrupted', async () => {
    await draft();
    const prefix = path.join(root, `.${path.basename(draftFile())}.tmp-`);
    const copy = prefix + '987-2';
    const sibling = path.join(root, '.drafts-another.json.tmp-987-2');
    for (const file of [copy, sibling, prefix + '987-2.extra', prefix + '0-2']) fs.writeFileSync(file, 'keep separate');
    // One valid name belongs to a directory, and another to a multiply linked file.
    fs.mkdirSync(prefix + '987-3');
    fs.linkSync(sibling, prefix + '987-4');
    if (process.platform !== 'win32') fs.symlinkSync(sibling, prefix + '987-5');
    fs.unlinkSync(draftFile()); // The temp may be the only copy left.
    await f.manager.clear('report');
    expect(fs.existsSync(copy)).toBe(false);
    for (const file of [sibling, prefix + '987-2.extra', prefix + '0-2', prefix + '987-4']) {
      expect(fs.readFileSync(file, 'utf8')).toBe('keep separate');
    }
    expect(fs.lstatSync(prefix + '987-3').isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(fs.lstatSync(prefix + '987-5').isSymbolicLink()).toBe(true);
  });
  it('refuses another window writing words back while Clear closes views', async () => {
    const note = await draft();
    const other = secondWindow();
    let closed!: () => void;
    f.view.sandbox.close.mockImplementationOnce(() => new Promise<void>(resolve => { closed = resolve; }));
    const clearing = f.manager.clear('report');
    expect(() => f.manager.saveDraft(other, 'other', { ...body(note.text), id: note.id, revision: note.revision })).toThrow('busy');
    expect(() => f.manager.drafts(other, 'other')).toThrow('busy');
    closed();
    await clearing;
    expect(draftFiles()).toEqual([]);
  });

  it('writes nothing back when Clear runs during a send', async () => {
    const note = await draft();
    const { token } = await review(note);
    f.send.mockImplementationOnce(async (_payload, options) => {
      await f.manager.clear('report');
      options.beforeInput();
      return { delivery: 'prompt' };
    });
    await expect(confirm(token)).rejects.toThrow('denied');
    expect(draftFiles()).toEqual([]);
    expect(pins()).toEqual([]);
  });

  it('refuses a view opened before the last Clear, and reads a leftover file from before it as empty', async () => {
    await draft();
    const file = draftFile(), before = fs.readFileSync(file);
    f.manager.store(f.view.identity).clear();
    expect(saved).toThrow('stale');
    fs.writeFileSync(file, before, { mode: 0o600 });
    host();
    expect(saved()).toEqual([]);
  });

  it('leaves comments alone when the drafts file cannot be read, and Clear still removes it', async () => {
    await confirm((await review(await draft('Sent'))).token);
    await draft('Unsent');
    fs.writeFileSync(draftFile(), 'not json');
    host();
    expect(saved).toThrow('private-storage');
    expect(pins()).toHaveLength(1);
    await f.manager.clear('report');
    expect(draftFiles()).toEqual([]);
  });

  it('counts draft bytes on the local storage row only', async () => {
    expect(f.manager.storage()).toEqual([expect.objectContaining({ draftBytes: 0, commentBytes: 2 })]);
    await draft();
    expect(f.manager.storage()).toEqual([expect.objectContaining({ draftBytes: fs.statSync(draftFile()).size, commentBytes: 2 })]);
  });
});
