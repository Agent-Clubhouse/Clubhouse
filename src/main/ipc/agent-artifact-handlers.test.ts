import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_ARTIFACT_IPC as channels } from '../../shared/ipc-channels';
import { HOST_SENDER_REFUSED_ERROR } from '../../shared/durable-config-result';
import { createMockHostEvent, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';

const handles = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => handles.set(name, handler) },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
const calls = {
  drafts: vi.fn(), saveDraft: vi.fn(), removeDraft: vi.fn(), previewDraft: vi.fn(),
  list: vi.fn(() => []), open: vi.fn(async () => ({ view: 'v', documentGeneration: 'd' })),
  setBounds: vi.fn(), status: vi.fn(), clear: vi.fn(), frame: vi.fn(), input: vi.fn(), confirmations: { consume: vi.fn() },
  close: vi.fn(), consent: vi.fn(), observe: vi.fn(), preview: vi.fn(), previewReply: vi.fn(), mentionTargets: vi.fn(), pins: vi.fn(), storage: vi.fn(), deleteSnapshots: vi.fn(),
};
const shared = vi.fn(async () => [{ artifactId: 'shared' }]);
const load = vi.fn(() => ({ agentArtifactManager: () => calls }));

beforeEach(async () => {
  handles.clear();
  vi.resetModules();
  vi.doMock('../services/agent-artifact/manager', load);
  vi.doMock('../services/agent-artifact/dispatcher-visibility', () => ({ listDispatcherArtifacts: shared }));
  vi.doMock('../services/dispatcher/dispatcher-service', () => ({ getDispatcherChatAgentId: () => 'chat' }));
  const { registerAgentArtifactHandlers } = await import('./agent-artifact-handlers');
  const { setHostEntryUrl } = await import('./host-sender');
  setHostEntryUrl(TEST_HOST_ENTRY_URL);
  registerAgentArtifactHandlers();
});

describe('artifact human IPC', () => {
  it('registers every host channel cold, never the guest bridge, and rejects invalid requests before loading', () => {
    const { DATA: _data, DOCUMENT: _document, DELTA: _delta, ...host } = channels;
    expect([...handles.keys()].sort()).toEqual(Object.values(host).sort());
    const event = createMockHostEvent();
    expect(() => handles.get(channels.OPEN)!(event, '../'.repeat(100), 1)).toThrow();
    expect(() => handles.get(channels.OPEN)!(event, 'artifact', 0)).toThrow();
    expect(() => handles.get(channels.CONSENT)!(event, 'view', 'true')).toThrow();
    expect(() => handles.get(channels.FRAME)!(event, 'view', 8192, 480)).toThrow();
    expect(() => handles.get(channels.INPUT)!(event, 'view', { type: 'execute', code: 'arbitrary' })).toThrow();
    for (const bounds of [false, {}, { x: -1, y: 1, width: 4, height: 4 }, { x: 0, y: 0, width: 0, height: 10 },
      { x: 0, y: 0, width: 64, height: Infinity }, { x: 2, y: 3, width: 40, height: 20, owner: 7 }]) {
      expect(() => handles.get(channels.SET_BOUNDS)!(event, 'view', bounds)).toThrow();
    }
    const guest = createMockHostEvent({ type: 'webview' });
    expect(() => handles.get(channels.SET_BOUNDS)!(guest, 'view', null)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handles.get(channels.STATUS)!(guest, 'view')).toThrow(HOST_SENDER_REFUSED_ERROR);
    const draft = { observationToken: 'spot', text: 'unsent', picks: [], assignToDispatcher: false };
    expect(() => handles.get(channels.DRAFTS)!(guest, 'view')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handles.get(channels.SAVE_DRAFT)!(guest, 'view', draft)).toThrow(HOST_SENDER_REFUSED_ERROR);
    for (const channel of [channels.REMOVE_DRAFT, channels.PREVIEW_DRAFT]) {
      expect(() => handles.get(channel)!(guest, 'view', 'note', 'rev')).toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(() => handles.get(channel)!(event, 'view', 'note')).toThrow();
      expect(() => handles.get(channel)!(event, 'view', 'note', '')).toThrow();
    }
    for (const extra of [
      { text: '' }, { text: 'a'.repeat(2001) }, { observationToken: undefined }, { threadId: 'thread' },
      { id: 'note', revision: 'rev' }, { anchor: {} }, { recipients: [] }, { authorName: 'fake' },
      { assignToDispatcher: 1 }, { deliveryUncertain: false }, { image: 'pixels' }, { picks: Array(2) },
      { picks: [{ agentId: 'a', name: 'a', start: -1 }] }, { picks: [{ agentId: 'a', name: 'a', start: 0, remote: true }] },
      { picks: Array(17).fill({ agentId: 'a', name: 'a', start: 0 }) },
    ]) expect(() => handles.get(channels.SAVE_DRAFT)!(event, 'view', { ...draft, ...extra })).toThrow('agent-artifact:comment');
    expect(() => handles.get(channels.SAVE_DRAFT)!(event, 'view', { text: 'private', picks: [], assignToDispatcher: false, id: 'note' }))
      .toThrow('agent-artifact:comment');
    expect(() => handles.get(channels.CLEAR)!(guest, 'artifact')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handles.get(channels.CONFIRM)!(guest, 'token')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(load).not.toHaveBeenCalled();
    expect(calls.clear).not.toHaveBeenCalled();
    expect(calls.confirmations.consume).not.toHaveBeenCalled();
  });

  it('lists for the Dispatcher only when asked, for its own chat, and refuses any other audience', async () => {
    const event = createMockHostEvent(), list = handles.get(channels.LIST)!;
    expect(() => list(event, 'worker')).toThrow('agent-artifact:envelope');
    expect(() => list(createMockHostEvent({ type: 'webview' }), 'dispatcher')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(await list(event)).toEqual([]);
    expect(shared).not.toHaveBeenCalled();
    expect(await list(event, 'dispatcher')).toEqual([{ artifactId: 'shared' }]);
    expect(shared).toHaveBeenCalledExactlyOnceWith(calls, 'chat');
  });
  it('rejects both callers on a missing chunk and never replays the failed operation on retry', async () => {
    const event = createMockHostEvent();
    load.mockImplementationOnce(() => { throw new Error('missing chunk'); });
    const results = await Promise.allSettled([handles.get(channels.CLEAR)!(event, 'artifact'), handles.get(channels.LIST)!(event)]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(load).toHaveBeenCalledOnce();
    // Vitest caches a failed module factory. Model the chunk becoming available again.
    vi.doMock('../services/agent-artifact/manager', load);
    expect(await handles.get(channels.LIST)!(event)).toEqual([]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(calls.clear).not.toHaveBeenCalled();
    expect(calls.list).toHaveBeenCalledOnce();
  });

  it('shares the first load, rechecks each window before dispatch and keeps warm frame and input calls synchronous', async () => {
    const first = createMockHostEvent({ id: 7 }), second = createMockHostEvent({ id: 8 });
    const pending = handles.get(channels.CLEAR)!(first, 'artifact');
    const open = handles.get(channels.OPEN)!(second, 'artifact', 1);
    Object.assign(first.sender, { isDestroyed: () => true });
    await expect(pending).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(calls.clear).not.toHaveBeenCalled();
    await expect(open).resolves.toEqual({ view: 'v', documentGeneration: 'd' });
    expect(calls.open).toHaveBeenCalledWith(second.sender, 'artifact', 1);
    const bounds = { x: 2, y: 3, width: 400, height: 240 };
    handles.get(channels.SET_BOUNDS)!(second, 'view', bounds);
    handles.get(channels.SET_BOUNDS)!(second, 'view', null);
    handles.get(channels.STATUS)!(second, 'view');
    expect(calls.setBounds.mock.calls).toEqual([[second.sender, 'view', bounds], [second.sender, 'view', null]]);
    expect(calls.status).toHaveBeenCalledWith(second.sender, 'view');
    const click = { type: 'click', x: 1, y: 2 };
    handles.get(channels.FRAME)!(second, 'view', 640, 480);
    handles.get(channels.INPUT)!(second, 'view', click);
    expect(calls.frame).toHaveBeenCalledWith(second.sender, 'view', 640, 480);
    expect(calls.input).toHaveBeenCalledWith(second.sender, 'view', click);
    expect(load).toHaveBeenCalledTimes(1);
    const guest = createMockHostEvent({ subframeUrl: TEST_HOST_ENTRY_URL });
    expect(() => handles.get(channels.FRAME)!(guest, 'view', 640, 480)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handles.get(channels.INPUT)!(guest, 'view', click)).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('keeps preview, confirmation, storage and view operations bound to the original arguments', async () => {
    const event = createMockHostEvent({ id: 7 });
    expect(await handles.get(channels.LIST)!(event)).toEqual([]);
    await handles.get(channels.CONSENT)!(event, 'view', false);
    await handles.get(channels.OBSERVE)!(event, 'view', 12, 34);
    await handles.get(channels.PREVIEW_COMMENT)!(event, 'view', 'token', 'comment');
    await handles.get(channels.PREVIEW_COMMENT)!(event, 'view', 'token', 'comment @Navi', { mentions: ['navi'], assignToDispatcher: true, authorName: 'Mason' });
    await handles.get(channels.PREVIEW_REPLY)!(event, 'view', 'thread-1', 'follow-up', { assignToDispatcher: true });
    await handles.get(channels.MENTION_TARGETS)!(event);
    const body = { text: ' @Navi ', picks: [{ agentId: 'navi', name: 'Navi', start: 1 }], assignToDispatcher: true };
    await handles.get(channels.DRAFTS)!(event, 'view');
    expect(calls.drafts).toHaveBeenCalledWith(event.sender, 'view');
    for (const note of [{ ...body, observationToken: 'spot' }, { ...body, threadId: 'thread' },
      { ...body, id: 'note', revision: 'rev', text: '', picks: [] }]) {
      await handles.get(channels.SAVE_DRAFT)!(event, 'view', note);
      expect(calls.saveDraft).toHaveBeenLastCalledWith(event.sender, 'view', note);
    }
    await handles.get(channels.PREVIEW_DRAFT)!(event, 'view', 'note', 'rev');
    await handles.get(channels.REMOVE_DRAFT)!(event, 'view', 'note', 'rev');
    expect(calls.previewDraft).toHaveBeenCalledWith(event.sender, 'view', 'note', 'rev');
    expect(calls.removeDraft).toHaveBeenCalledWith(event.sender, 'view', 'note', 'rev');
    await handles.get(channels.PREVIEW_CHANGES)!(event, 'view');
    await handles.get(channels.PINS)!(event, 'view');
    await handles.get(channels.CONFIRM)!(event, 'token');
    await handles.get(channels.CLOSE)!(event, 'view');
    await handles.get(channels.STORAGE)!(event);
    await handles.get(channels.CLEAR)!(event, 'artifact');
    await handles.get(channels.DELETE_SNAPSHOTS)!(event, 'artifact');
    expect(calls.consent).toHaveBeenCalledWith(event.sender, 'view', false);
    expect(calls.observe).toHaveBeenCalledWith(event.sender, 'view', 12, 34);
    expect(calls.preview).toHaveBeenCalledWith(event.sender, 'view', { observationToken: 'token', comment: 'comment' });
    expect(calls.preview).toHaveBeenCalledWith(event.sender, 'view', { observationToken: 'token', comment: 'comment @Navi', options: { mentions: ['navi'], assignToDispatcher: true, authorName: 'Mason' } });
    expect(calls.previewReply).toHaveBeenCalledWith(event.sender, 'view', 'thread-1', 'follow-up', { assignToDispatcher: true });
    expect(calls.mentionTargets).toHaveBeenCalledWith();
    expect(calls.preview).toHaveBeenCalledWith(event.sender, 'view');
    expect(() => handles.get(channels.PREVIEW_COMMENT)!(event, 'view', 'token', 'bad', { unknown: true })).toThrow('comment');
    expect(() => handles.get(channels.PREVIEW_REPLY)!(event, 'view', 'thread-1', 'bad', { mentions: Array(17).fill('a') })).toThrow('comment-budget');
    expect(calls.pins).toHaveBeenCalledWith(event.sender, 'view');
    expect(calls.confirmations.consume).toHaveBeenCalledWith(7, 'token');
    expect(calls.close).toHaveBeenCalledWith(event.sender, 'view');
    expect(calls.storage).toHaveBeenCalledWith();
    expect(calls.clear).toHaveBeenCalledWith('artifact');
    expect(calls.deleteSnapshots).toHaveBeenCalledWith('artifact');
  });
});
