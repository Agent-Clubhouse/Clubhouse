import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  path: vi.fn(() => '/controller/private.png'),
}));
vi.mock('electron', () => ({ ipcRenderer: mocks, webUtils: { getPathForFile: mocks.path } }));
import { pngFixture } from '../shared/chat/media.fixtures';
import { chat } from './chat';
import { IPC } from '../shared/ipc-channels';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES } from '../shared/chat';
const id = 'remote||host||agent';
const bytes = new Uint8Array(pngFixture());
const textBytes = new TextEncoder().encode('# remote notes\n');
const file = (size = bytes.length, data = bytes, name = 'shot.png') => ({ name, size, arrayBuffer: vi.fn(async () => data.buffer), slice: vi.fn((start, end) => new Blob([data.slice(start, end)])) } as unknown as File);

function expectRemoteDiskImage(input: Uint8Array, name: string): void {
  const call = mocks.invoke.mock.lastCall!;
  expect(call).toHaveLength(3);
  const [channel, target, { data, ...metadata }] = call;
  expect([channel, target, metadata]).toEqual([
    IPC.CHAT.STAGE_ATTACHMENT, id, { name, pasted: false, imagesAllowed: true },
  ]);
  expect(data).toBeInstanceOf(Uint8Array);
  // Preload creates a new view over File.arrayBuffer(). Compare the backing buffer by identity.
  expect(data.buffer).toBe(input.buffer);
  expect(data.byteOffset).toBe(input.byteOffset);
  expect(data.byteLength).toBe(input.byteLength);
}

beforeEach(() => { vi.clearAllMocks(); mocks.path.mockReturnValue('/controller/private.png'); mocks.invoke.mockResolvedValue({ id: 'opaque' }); });
describe('remote File staging', () => {
  it('uploads only bytes and pasted:false for a disk File, never publishing its controller path', async () => {
    await chat.chat.stageAttachment(id, file(), { imagesAllowed: true });
    expect(mocks.invoke).toHaveBeenCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: bytes, name: 'shot.png', pasted: false, imagesAllowed: true });
    expect(JSON.stringify(mocks.invoke.mock.calls)).not.toContain('/controller/private.png');
  });
  it('allows disk images when imagesAllowed is false, disk images > 3.75 MB, and 0-byte disk files (#4668)', async () => {
    await chat.chat.stageAttachment(id, file(), { imagesAllowed: false });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: bytes, name: 'shot.png', pasted: false, imagesAllowed: false });

    const bigPng = new Uint8Array(pngFixture(1, 1, CHAT_IMAGE_MAX_BYTES + 1));
    await chat.chat.stageAttachment(id, file(bigPng.length, bigPng, 'big.png'), { imagesAllowed: true });
    expectRemoteDiskImage(bigPng, 'big.png');

    const empty = new Uint8Array(0);
    await chat.chat.stageAttachment(id, file(0, empty, 'empty.txt'), { imagesAllowed: false });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: empty, name: 'empty.txt', pasted: false, imagesAllowed: false });

    await chat.chat.stageAttachment(id, file(textBytes.length, textBytes, 'notes.md'), { imagesAllowed: false });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.CHAT.STAGE_ATTACHMENT, id, { data: textBytes, name: 'notes.md', pasted: false, imagesAllowed: false });
  });
  it('sniffs only the header before refusing ordinary disk files over 20 MB', async () => {
    const f = file(CHAT_FILE_MAX_BYTES + 1, textBytes, 'notes.txt');
    await expect(chat.chat.stageAttachment(id, f, { imagesAllowed: true })).rejects.toThrow(/20 MB/);
    expect(f.arrayBuffer).not.toHaveBeenCalled(); expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it('allows a remote disk image at 25 MB and refuses one byte more before reading the body', async () => {
    const data = new Uint8Array(pngFixture(1, 1, CHAT_IMAGE_SOURCE_MAX_BYTES));
    await chat.chat.stageAttachment(id, file(data.byteLength, data), { imagesAllowed: true });
    expectRemoteDiskImage(data, 'shot.png');
    const huge = file(CHAT_IMAGE_SOURCE_MAX_BYTES + 1);
    await expect(chat.chat.stageAttachment(id, huge, { imagesAllowed: true })).rejects.toThrow(/25 MB/);
    expect(huge.arrayBuffer).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledOnce();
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
    // Pasted image above the source cap is refused before reading bytes.
    const big = file(CHAT_IMAGE_SOURCE_MAX_BYTES + 1);
    await expect(chat.chat.stageAttachment(id, big, { imagesAllowed: true })).rejects.toThrow(/25 MB/);
    await expect(chat.chat.stageAttachment('local', big, { imagesAllowed: true })).rejects.toThrow(/25 MB/);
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

describe('chat event batch listeners', () => {
  it('onEvent unwraps batched event arrays and forwards single events in order', () => {
    const received: unknown[] = [];
    const unsubscribe = chat.chat.onEvent((event) => received.push(event));
    const [, handler] = mocks.on.mock.calls.find(([channel]) => channel === IPC.CHAT.EVENT)!;
    const e1 = { agentId: 'a1', seq: 1 };
    const e2 = { agentId: 'a1', seq: 2 };
    const e3 = { agentId: 'a1', seq: 3 };
    handler({}, e1);
    handler({}, [e2, e3]);
    expect(received).toEqual([e1, e2, e3]);
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(IPC.CHAT.EVENT, handler);
  });

  it('onEventBatch wraps single events and passes batched arrays through', () => {
    const batches: unknown[][] = [];
    const unsubscribe = chat.chat.onEventBatch((events) => batches.push(events));
    const [, handler] = mocks.on.mock.calls.find(([channel]) => channel === IPC.CHAT.EVENT)!;
    const e1 = { agentId: 'a1', seq: 1 };
    const e2 = { agentId: 'a1', seq: 2 };
    const e3 = { agentId: 'a1', seq: 3 };
    handler({}, e1);
    handler({}, [e2, e3]);
    expect(batches).toEqual([[e1], [e2, e3]]);
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(IPC.CHAT.EVENT, handler);
  });
});
