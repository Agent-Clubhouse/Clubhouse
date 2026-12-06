import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), path: vi.fn(() => '/controller/private.png') }));
vi.mock('electron', () => ({ ipcRenderer: { invoke: mocks.invoke }, webUtils: { getPathForFile: mocks.path } }));
import { chat } from './chat';
import { IPC } from '../shared/ipc-channels';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES } from '../shared/chat';
const id = 'remote||host||agent';
const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const textBytes = new TextEncoder().encode('# remote notes\n');
const file = (size = bytes.length, data = bytes, name = 'shot.png') => ({ name, size, arrayBuffer: vi.fn(async () => data.buffer) } as unknown as File);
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
