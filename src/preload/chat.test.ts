import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(), path: vi.fn(() => '/controller/private.png') }));
vi.mock('electron', () => ({ ipcRenderer: mocks, webUtils: { getPathForFile: mocks.path } }));
import { chat } from './chat';
import { IPC } from '../shared/ipc-channels';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES } from '../shared/chat';
const id = 'remote||host||agent';
const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const textBytes = new TextEncoder().encode('# remote notes\n');
const file = (size = bytes.length, data = bytes, name = 'shot.png') => ({ name, size, arrayBuffer: vi.fn(async () => data.buffer) } as unknown as File);
beforeEach(() => { vi.clearAllMocks(); mocks.path.mockReturnValue('/controller/private.png'); mocks.invoke.mockResolvedValue({ id: 'opaque' }); });
it('pairs mounts with their own cleanup and ignores a late refresh for an unmounted view', async () => {
  mocks.invoke.mockResolvedValue(true);
  const refresh = vi.fn();
  const settle = vi.fn();
  const first = chat.chat.mountView('a', refresh, settle);
  const second = chat.chat.mountView('a', refresh, settle);
  first();
  expect(mocks.removeListener).toHaveBeenCalledWith(IPC.CHAT.VIEW_TERMINAL, mocks.on.mock.calls[0][1]);
  mocks.on.mock.calls[0][1]({}, 'a', 'ended');
  mocks.on.mock.calls[1][1]({}, 'b', 'error');
  await Promise.resolve();
  expect(refresh).toHaveBeenCalledTimes(1);
  mocks.on.mock.calls[1][1]({}, 'a', 'sleeping');
  expect(settle.mock.calls).toEqual([['sleeping']]);
  second();
  const ids = mocks.invoke.mock.calls.map(args => args[2]);
  expect(ids[0]).not.toEqual(ids[1]);
  expect(mocks.invoke.mock.calls).toEqual([
    [IPC.CHAT.VIEW_MOUNT, 'a', ids[0], true], [IPC.CHAT.VIEW_MOUNT, 'a', ids[1], true],
    [IPC.CHAT.VIEW_MOUNT, 'a', ids[0], false], [IPC.CHAT.VIEW_MOUNT, 'a', ids[1], false],
  ]);
});

it('keeps a missed one-shot refresh for the next mount of that agent only', async () => {
  mocks.invoke.mockResolvedValue(false).mockResolvedValueOnce(true);
  const refresh = vi.fn(), settle = vi.fn();
  const release = chat.chat.mountView('retired', refresh, settle);
  release();
  await Promise.resolve();
  const other = chat.chat.mountView('other', refresh, settle);
  await Promise.resolve();
  expect(refresh).not.toHaveBeenCalled();
  const next = chat.chat.mountView('retired', refresh, settle);
  await Promise.resolve();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(settle).not.toHaveBeenCalled();
  other();
  next();
});

describe('remote File staging', () => {
  it('uploads only bytes and pasted:false for a disk File, never publishing its controller path', async () => {
    await chat.chat.stageAttachment(id, file(), { imagesAllowed: true });
    expect(mocks.invoke).toHaveBeenCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: bytes, name: 'shot.png', pasted: false, imagesAllowed: true });
    expect(JSON.stringify(mocks.invoke.mock.calls)).not.toContain('/controller/private.png');
  });
  it('allows disk images when imagesAllowed is false, disk images > 3.75 MB, and 0-byte disk files (#4668)', async () => {
    await chat.chat.stageAttachment(id, file(), { imagesAllowed: false });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: bytes, name: 'shot.png', pasted: false, imagesAllowed: false });

    const bigPng = new Uint8Array(CHAT_IMAGE_MAX_BYTES + 1);
    bigPng.set(bytes);
    await chat.chat.stageAttachment(id, file(bigPng.length, bigPng, 'big.png'), { imagesAllowed: true });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: bigPng, name: 'big.png', pasted: false, imagesAllowed: true });

    const empty = new Uint8Array(0);
    await chat.chat.stageAttachment(id, file(0, empty, 'empty.txt'), { imagesAllowed: false });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: empty, name: 'empty.txt', pasted: false, imagesAllowed: false });

    await chat.chat.stageAttachment(id, file(textBytes.length, textBytes, 'notes.md'), { imagesAllowed: false });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: textBytes, name: 'notes.md', pasted: false, imagesAllowed: false });
  });
  it('refuses disk files over 20 MB before reading bytes or invoking', async () => {
    const f = file(CHAT_FILE_MAX_BYTES + 1);
    await expect(chat.chat.stageAttachment(id, f, { imagesAllowed: true })).rejects.toThrow(/20 MB/);
    expect(f.arrayBuffer).not.toHaveBeenCalled(); expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it('enforces local pasted-image rules when the File has no disk path (#4668)', async () => {
    mocks.path.mockReturnValue('');
    // Valid pasted image when imagesAllowed: true
    await chat.chat.stageAttachment(id, file(), { imagesAllowed: true });
    expect(mocks.invoke).toHaveBeenCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: bytes, name: 'shot.png', pasted: true, imagesAllowed: true });
    mocks.invoke.mockClear();
    // Pasted image when imagesAllowed: false -> refused before reading bytes
    const denied = file();
    await expect(chat.chat.stageAttachment(id, denied, { imagesAllowed: false })).rejects.toThrow("can't take pasted images");
    expect(denied.arrayBuffer).not.toHaveBeenCalled(); expect(mocks.invoke).not.toHaveBeenCalled();
    // Pasted image > 3.75 MB -> refused before reading bytes
    const big = file(CHAT_IMAGE_MAX_BYTES + 1);
    await expect(chat.chat.stageAttachment(id, big, { imagesAllowed: true })).rejects.toThrow(/3.75 MB/);
    expect(big.arrayBuffer).not.toHaveBeenCalled(); expect(mocks.invoke).not.toHaveBeenCalled();
    // Pasted non-image -> refused without invoking
    const txt = file(textBytes.length, textBytes, 'notes.txt');
    await expect(chat.chat.stageAttachment(id, txt, { imagesAllowed: true })).rejects.toThrow(/PNG, JPEG, GIF or WebP/);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it('treats a File whose getPathForFile throws as pasted rather than aborting staging', async () => {
    mocks.path.mockImplementationOnce(() => { throw new TypeError('not a native file'); });
    await chat.chat.stageAttachment(id, file(), { imagesAllowed: true });
    expect(mocks.invoke).toHaveBeenCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: bytes, name: 'shot.png', pasted: true, imagesAllowed: true });
  });
  it.each(['remote||broken', 'remote||||a', 'remote||host||'])('refuses malformed namespace without local fallback: %s', async (bad) => {
    await expect(chat.chat.stageAttachment(bad, file(), { imagesAllowed: true })).rejects.toThrow();
    expect(mocks.path).not.toHaveBeenCalled(); expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it('retains the genuine File path flow for a local agent', async () => {
    await chat.chat.stageAttachment('local', file());
    expect(mocks.path).toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith(IPC.CHAT.STAGE_ATTACHMENT, 'local', { path: '/controller/private.png', name: 'shot.png' });
  });
});


it('keeps legacy question IPC arguments and forwards an optional session witness', async () => {
  await chat.chat.answerQuestion('controller', 'q1', { choice: 'yes' });
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.ANSWER_QUESTION, 'controller', 'q1', { choice: 'yes' });
  await chat.chat.answerQuestion('controller', 'q1', { choice: 'yes' }, 'rendered-session');
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.ANSWER_QUESTION, 'controller', 'q1', { choice: 'yes' }, 'rendered-session');
});


it('reads the local pending snapshot without transcript arguments', async () => {
  await chat.chat.getPendingAsks('controller');
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.GET_PENDING_ASKS, 'controller');
});


it('forwards the optional permission session witness while retaining legacy arguments', async () => {
  await chat.chat.respondPermission('controller', 'p', 'allow');
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.RESPOND_PERMISSION, 'controller', 'p', 'allow', undefined);
  await chat.chat.respondPermission('controller', 'p', 'allow', undefined, 'snapshot-session');
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.RESPOND_PERMISSION, 'controller', 'p', 'allow', undefined, 'snapshot-session');
});


it('forwards both optional controller witnesses without altering legacy calls', async () => {
  await chat.chat.respondPermission('controller', 'perm-1', 'allow', undefined, 'session', 'fixture-run');
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.RESPOND_PERMISSION, 'controller', 'perm-1', 'allow', undefined, 'session', 'fixture-run');
  await chat.chat.answerQuestion('controller', 'question-1', { choice: 'yes' }, 'session', 'fixture-run');
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.ANSWER_QUESTION, 'controller', 'question-1', { choice: 'yes' }, 'session', 'fixture-run');
});
