import { AgentStoppingError } from '../services/agent-runtime/agent-stopping';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES, MINIMAL_CHAT_CAPABILITIES, type ChatModelSwitchResult, type ChatPendingAsksSnapshot } from '../../shared/chat';

const paths = vi.hoisted(() => ({ userData: '' }));
const runtime = vi.hoisted(() => ({
  kind: 'chat' as const,
  agentId: 'agent-1',
  isRunning: vi.fn(() => true),
  getState: () => 'idle',
  caps: undefined as unknown,
  sendMessage: vi.fn(async () => ({ delivery: 'prompt', messageId: 'm1' })),
  setModel: vi.fn(async (): Promise<ChatModelSwitchResult> => {}),
  setLevel: vi.fn(async () => {}),
  getSessionId: () => 'original-session',
  getRequestRunId: vi.fn(() => 'original-run'),
  answerQuestion: vi.fn(async () => {}),
  respondPermission: vi.fn(async () => {}),
  getPendingAsks: vi.fn<() => ChatPendingAsksSnapshot | undefined>(() => ({ runId: 'original-run', sessionId: 'original-session', permissions: [], questions: [] })),
  setEffort: vi.fn(async () => {}),
  clearContext: vi.fn(async () => {}),
  compact: vi.fn(async () => {}),
  removeQueued: vi.fn(async (ids?: readonly string[]) => [...(ids ?? ['all'])]),
  getCapabilities: () => runtime.caps,
}));

const windows = vi.hoisted(() => ({ known: new Set<unknown>() }));
const clipboardWrite = vi.hoisted(() => vi.fn());
const electronApp = vi.hoisted(() => ({ isPackaged: false }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getPath: () => paths.userData, get isPackaged() { return electronApp.isPackaged; } },
  BrowserWindow: { fromWebContents: (wc: unknown) => (windows.known.has(wc) ? {} : null) },
  clipboard: { write: clipboardWrite },
  ClipboardItem: class { constructor(public data: Record<string, Blob>) {} },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, toPNG: () => Buffer.from('encoded-png') }) },
}));
const remoteImages = vi.hoisted(() => ({ read: vi.fn(), upload: vi.fn(), uploadFile: vi.fn() }));
const remoteFiles = vi.hoisted(() => ({ stat: vi.fn(), preview: vi.fn(), link: vi.fn(), importLocalImage: vi.fn() }));
const remoteHandshake = vi.hoisted(() => vi.fn());
vi.mock('../services/annex-client', () => ({
  requestChatMedia: remoteImages.read,
  requestChatImageUpload: remoteImages.upload,
  requestChatFileUpload: remoteImages.uploadFile,
  remoteChatFiles: remoteFiles,
  retryRemoteAgentHandshake: remoteHandshake,
}));
const richContent = vi.hoisted(() => ({ on: true }));
vi.mock('../services/agent-runtime/handshake-retry', () => ({ retryAgentHandshake: vi.fn(async () => ({ status: 'passed', message: 'synthetic handshake only' })) }));
vi.mock('../services/experimental-settings', () => ({ isGraduatedFeatureOn: () => richContent.on }));
vi.mock('../services/agent-runtime/chat-media', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/agent-runtime/chat-media')>(),
  readMedia: async () => ({ data: new Uint8Array([1, 2]), mimeType: 'image/png' }),
}));
const chatBus = vi.hoisted(() => ({ listener: undefined as ((event: unknown) => void) | undefined, status: vi.fn(), checkpoint: vi.fn() }));
vi.mock('../services/agent-runtime/registry', () => import('../services/agent-runtime'));
vi.mock('../services/agent-runtime', () => ({
  getAgentRuntime: () => runtime,
  isChatAgent: () => true,
  readChatTranscript: vi.fn(),
  listChatSessions: vi.fn(),
  onChatEvent: (listener: (event: unknown) => void) => { chatBus.listener = listener; return () => {}; },
  resolveChatDriver: vi.fn(),
}));
vi.mock('../services/agent-runtime/runtime-info', () => ({
  getAgentRuntimeInfo: vi.fn(async () => ({ chat: true, live: false, chatAvailable: true })),
}));
vi.mock('../services/agent-runtime/chat-status-bridge', () => ({ createStatusBridge: () => chatBus.status }));
vi.mock('../services/agent-runtime/checkpoint-tracker', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/agent-runtime/checkpoint-tracker')>(),
  handleChatEventForCheckpoints: chatBus.checkpoint,
}));
vi.mock('../services/chat-runtime-settings', () => ({ loadSettings: vi.fn(), saveSettings: vi.fn(), isChatEnabled: () => true, getSettings: () => ({}) }));
vi.mock('../services/annex-event-bus', () => ({ emitHookEvent: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

import { retryAgentHandshake } from '../services/agent-runtime/handshake-retry';
import { ipcMain } from 'electron';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { pngFixture } from '../../shared/chat/media.fixtures';
import { IPC } from '../../shared/ipc-channels';
import { registerChatHandlers, RICH_CHAT_CALLS_GLOBAL, RICH_CHAT_CHANNELS } from './chat-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { listChatSessions, readChatTranscript } from '../services/agent-runtime';
import { clearStagedAttachments } from '../services/agent-runtime/chat-attachments';
import { getAgentRuntimeInfo } from '../services/agent-runtime/runtime-info';
import { _resetVoiceBusyForTesting, setDesktopVoiceBusy, setDispatcherChatIdCheck, setOtherVoiceBusy, VOICE_CALL_ACTIVE_MESSAGE } from '../services/voice/voice-busy';

const PNG = pngFixture();
type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
let handlers: Map<string, Handler>;
let dir: string;
const mainFrame = { name: 'top', url: TEST_HOST_ENTRY_URL };
const appWindow = { mainFrame, isDestroyed: () => false, getType: () => 'window' };
/** An invoke from the top frame of a Clubhouse window, unless overridden. */
const fromWindow = { sender: appWindow, senderFrame: mainFrame };
// Argument validation throws synchronously; async turns that into a rejection.
const callFrom = async (event: unknown, channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);
const call = (channel: string, ...args: unknown[]) => callFrom(fromWindow, channel, ...args);

beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-handlers-'));
  paths.userData = path.join(dir, 'userData');
  runtime.caps = { ...MINIMAL_CHAT_CAPABILITIES, images: true };
  clearStagedAttachments();
  windows.known = new Set([appWindow]);
  handlers = new Map();
  vi.mocked(ipcMain.handle).mockImplementation(((channel: string, handler: Handler) => { handlers.set(channel, handler); }) as never);
  registerChatHandlers();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

it('sends each chat event to every window, the status bridge and checkpoints', () => {
  const event = { agentId: 'agent-1', type: 'session_state', data: { state: 'running' } };
  chatBus.listener!(event);
  expect(broadcastToAllWindows).toHaveBeenCalledExactlyOnceWith(IPC.CHAT.EVENT, event);
  expect(chatBus.status).toHaveBeenCalledExactlyOnceWith(event);
  expect(chatBus.checkpoint).toHaveBeenCalledExactlyOnceWith(event);
});

describe('explicit local handshake recovery IPC', () => {
  it('accepts a local top-frame action and validates target arguments', async () => {
    await expect(call(IPC.CHAT.RETRY_HANDSHAKE, '/project', 'a')).resolves.toMatchObject({ status: 'passed' });
    expect(retryAgentHandshake).toHaveBeenCalledWith('/project', 'a');
    await expect(call(IPC.CHAT.RETRY_HANDSHAKE, '', 'a')).rejects.toThrow();
  });
  it('refuses iframes and non-app callers before any probe resolution', async () => {
    await expect(callFrom({}, IPC.CHAT.RETRY_HANDSHAKE, '/project', 'a')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(callFrom({ sender: appWindow, senderFrame: {} }, IPC.CHAT.RETRY_HANDSHAKE, '/project', 'a')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(retryAgentHandshake).not.toHaveBeenCalled();
  });
});

describe('chat image clipboard on Electron 45', () => {
  const ref = `${'a'.repeat(64)}.png`;
  it('waits for the asynchronous PNG write before completing the IPC', async () => {
    let finish!: () => void;
    clipboardWrite.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    let completed = false;
    const result = call(IPC.CHAT.MEDIA_ACTION, 'agent-1', ref, 'copy').then(() => { completed = true; });
    await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledOnce());
    expect(completed).toBe(false);
    const blob = clipboardWrite.mock.calls[0][0][0].data['image/png'] as Blob;
    expect(blob.type).toBe('image/png');
    expect(await blob.text()).toBe('encoded-png');
    finish();
    await result;
  });

  it('propagates a rejected clipboard write', async () => {
    clipboardWrite.mockRejectedValue(new Error('pasteboard unavailable'));
    await expect(call(IPC.CHAT.MEDIA_ACTION, 'agent-1', ref, 'copy')).rejects.toThrow('pasteboard unavailable');
  });
});

describe('chat handlers: rich call counts (unpackaged test seam, #2491)', () => {
  const counts = () => (globalThis as Record<string, unknown>)[RICH_CHAT_CALLS_GLOBAL] as Record<string, number>;

  it('starts every rich channel at zero, and no other channel', () => {
    expect(counts()).toEqual(Object.fromEntries(RICH_CHAT_CHANNELS.map((c) => [c, 0])));
  });

  it('refuses rich channels while rich content reads as off, and serves them again after', async () => {
    richContent.on = false;
    try {
      await expect(call(IPC.CHAT.READ_FILE_PREVIEW, 'agent-1', '/tmp/a.txt')).rejects.toThrow('Rich chat content is off');
      await expect(call(IPC.CHAT.STAT_PATHS, 'agent-1', ['/tmp/a.txt'])).rejects.toThrow('Rich chat content is off');
    } finally {
      richContent.on = true;
    }
    await expect(call(IPC.CHAT.STAT_PATHS, 'agent-1', ['/tmp/a.txt'])).resolves.toBeDefined();
  });

  it('counts a call before validation and the flag check, including ones that fail', async () => {
    await call(IPC.CHAT.STAT_PATHS, 'agent-1', ['/tmp/a.txt']).catch(() => {});
    await expect(call(IPC.CHAT.READ_MEDIA, 'agent-1', 'not-a-ref')).rejects.toThrow(/media reference/);
    await expect(callFrom({ sender: {}, senderFrame: {} }, IPC.CHAT.FETCH_REMOTE_IMAGE, 'https://example.com/a.png')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(counts()[IPC.CHAT.FETCH_REMOTE_IMAGE]).toBe(0);
    richContent.on = false;
    try {
      await expect(call(IPC.CHAT.FETCH_REMOTE_IMAGE, 'https://example.com/a.png')).rejects.toThrow('Rich chat content is off');
    } finally {
      richContent.on = true;
    }
    await call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'hi').catch(() => {});
    expect(counts()).toMatchObject({ [IPC.CHAT.STAT_PATHS]: 1, [IPC.CHAT.READ_MEDIA]: 1, [IPC.CHAT.FETCH_REMOTE_IMAGE]: 1, [IPC.CHAT.READ_FILE_PREVIEW]: 0 });
    expect(counts()).not.toHaveProperty(IPC.CHAT.SEND_MESSAGE);
  });

  it('is not installed in a packaged build', async () => {
    delete (globalThis as Record<string, unknown>)[RICH_CHAT_CALLS_GLOBAL];
    electronApp.isPackaged = true;
    try {
      registerChatHandlers();
      await call(IPC.CHAT.STAT_PATHS, 'agent-1', ['/tmp/a.txt']).catch(() => {});
      expect(counts()).toBeUndefined();
    } finally {
      electronApp.isPackaged = false;
    }
  });
});

describe('chat handlers: attachments', () => {
  it('sends staged attachments as content blocks after the text', async () => {
    const shotPath = path.join(dir, 'shot.png');
    fs.writeFileSync(shotPath, PNG);
    const shot = await call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { path: shotPath, name: 'shot.png' }) as { id: string };
    const pasted = await call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { data: new Uint8Array(PNG), name: 'image.png' }) as { id: string };
    await call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'look', 'auto', [shot.id, pasted.id]);
    expect(runtime.sendMessage).toHaveBeenCalledWith([
      { type: 'text', text: 'look' },
      { type: 'image', mimeType: 'image/png', path: fs.realpathSync.native(shotPath), name: 'shot.png' },
      { type: 'image', mimeType: 'image/png', path: expect.stringContaining('chat-attachments'), name: 'image.png' },
    ], { source: 'user', delivery: 'auto' });
  });

  it('sends attachments without text, but refuses an empty message', async () => {
    const notes = path.join(dir, 'notes.md');
    fs.writeFileSync(notes, '# notes');
    const staged = await call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { path: notes }) as { id: string };
    await call(IPC.CHAT.SEND_MESSAGE, 'agent-1', '', 'auto', [staged.id]);
    expect(runtime.sendMessage).toHaveBeenCalledWith([{ type: 'file', path: fs.realpathSync.native(notes), name: 'notes.md' }], expect.anything());
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', '  ', 'auto')).rejects.toThrow(/Nothing to send/);
  });

  it('takes only staged ids: no raw blocks, unknown ids or more than 10', async () => {
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'x', 'auto', [{ type: 'image', mimeType: 'image/png', path: '/etc/passwd' }])).rejects.toThrow();
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'x', 'auto', ['not-staged'])).rejects.toThrow(/expired/);
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'x', 'auto', Array.from({ length: 11 }, (_, i) => `id-${i}`))).rejects.toThrow(/at most 10/);
    expect(runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('refuses images until the runtime reports images: true', async () => {
    runtime.caps = undefined;
    const pasted = await call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { data: new Uint8Array(PNG) }) as { id: string };
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'x', 'auto', [pasted.id])).rejects.toThrow(/can't take images/);
  });

  it('stages only from the top frame of a Clubhouse window', async () => {
    const notes = path.join(dir, 'notes.md');
    fs.writeFileSync(notes, 'x');
    await expect(callFrom({ sender: appWindow, senderFrame: { name: 'iframe' } }, IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { path: notes }))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    const webview = { mainFrame: {} };
    await expect(callFrom({ sender: webview, senderFrame: webview.mainFrame }, IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { path: notes }))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('caps pasted bytes before staging, and saves nothing for a paste the agent cannot take', async () => {
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { data: new Uint8Array(CHAT_IMAGE_SOURCE_MAX_BYTES + 1) })).rejects.toThrow(/25 MB/);
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { data: new Uint8Array(PNG), imagesAllowed: false })).rejects.toThrow(/can't take pasted images/);
    expect(fs.existsSync(path.join(paths.userData, 'chat-attachments'))).toBe(false);
  });

  it('rejects staging without a path or image bytes, and pasted bytes that are not an image', async () => {
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { name: 'x' })).rejects.toThrow(/file path or image data/);
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { data: new Uint8Array(Buffer.from('#!/bin/sh')) })).rejects.toThrow(/PNG, JPEG, GIF or WebP/);
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { path: dir })).rejects.toThrow(/only files/);
  });
});

describe('chat handlers: set model (#2136)', () => {
  it.each(['compact', 'cancel'])('keeps SET_MODEL void and answers a pending switch through its session question (%s)', async decision => {
    runtime.setModel.mockResolvedValueOnce({ status: 'confirmation_required', requestId: 'switch-1' });
    await expect(call(IPC.CHAT.SET_MODEL, 'agent-1', 'small', 'high')).resolves.toBeUndefined();
    expect(runtime.answerQuestion).not.toHaveBeenCalled();
    const answer = (run: string) => call(IPC.CHAT.ANSWER_QUESTION, 'agent-1', 'switch-1', { decision }, 'original-session', run);
    expect(await answer('previous-run')).toMatchObject({ status: 'rejected', reason: 'run_changed' });
    expect(runtime.answerQuestion).not.toHaveBeenCalled();
    await answer('original-run');
    expect(runtime.answerQuestion).toHaveBeenCalledExactlyOnceWith('switch-1', { decision });
  });
  it('passes a level, an omitted effort (keep) and null (default) through as they are', async () => {
    await call(IPC.CHAT.SET_MODEL, 'agent-1', 'opus', 'high');
    await call(IPC.CHAT.SET_MODEL, 'agent-1', 'opus');
    await call(IPC.CHAT.SET_MODEL, 'agent-1', 'opus', null);
    expect(runtime.setModel.mock.calls).toEqual([['opus', 'high'], ['opus', undefined], ['opus', null]]);
  });

  it('rejects an effort that is not a string or null', async () => {
    await expect(call(IPC.CHAT.SET_MODEL, 'agent-1', 'opus', 3)).rejects.toThrow();
    await expect(call(IPC.CHAT.SET_MODEL, 'agent-1', 'opus', '')).rejects.toThrow();
    expect(runtime.setModel).not.toHaveBeenCalled();
  });
});


describe('chat handlers: set effort alone (#3797 gate 3)', () => {
  it('passes the effort through, and null for the default', async () => {
    await call(IPC.CHAT.SET_EFFORT, 'agent-1', 'high');
    await call(IPC.CHAT.SET_EFFORT, 'agent-1', null);
    expect(runtime.setEffort.mock.calls).toEqual([['high'], [null]]);
    expect(runtime.setModel).not.toHaveBeenCalled();
  });

  it('rejects a missing or malformed effort', async () => {
    await expect(call(IPC.CHAT.SET_EFFORT, 'agent-1')).rejects.toThrow();
    await expect(call(IPC.CHAT.SET_EFFORT, 'agent-1', '')).rejects.toThrow();
    await expect(call(IPC.CHAT.SET_EFFORT, 'agent-1', 3)).rejects.toThrow();
    expect(runtime.setEffort).not.toHaveBeenCalled();
  });
});

describe('chat handlers: queue editing (#2413)', () => {
  it('removes queued messages by id, or all of them with no ids', async () => {
    await expect(call(IPC.CHAT.REMOVE_QUEUED, 'agent-1', ['q1', 'q2'])).resolves.toEqual(['q1', 'q2']);
    await call(IPC.CHAT.REMOVE_QUEUED, 'agent-1');
    expect(runtime.removeQueued.mock.calls).toEqual([[['q1', 'q2']], [undefined]]);
  });

  it('rejects ids that are not non-empty strings', async () => {
    await expect(call(IPC.CHAT.REMOVE_QUEUED, 'agent-1', [''])).rejects.toThrow();
    await expect(call(IPC.CHAT.REMOVE_QUEUED, 'agent-1', 'q1')).rejects.toThrow();
    expect(runtime.removeQueued).not.toHaveBeenCalled();
  });
});

describe('chat session commands', () => {
  it('preserves the driver compact busy guard through sendMessage', async () => {
    runtime.sendMessage.mockRejectedValueOnce(new Error('Finish or stop the current turn before running /compact'));
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', '/compact', 'auto')).rejects.toThrow('before running /compact');
    expect(runtime.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: '/compact' }], { source: 'user', delivery: 'auto' });
    expect(runtime.compact).not.toHaveBeenCalled();
  });
  it.each(['/clear', ' /clear \n'])('routes bare %s to the runtime', async (command) => {
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', command, 'auto')).resolves.toEqual({ delivery: 'prompt' });
    expect(runtime.clearContext).toHaveBeenCalledOnce();
    expect(runtime.sendMessage).not.toHaveBeenCalled();
  });
  it.each(['/compact', ' /compact \n', '/clear please', 'explain /clear', '/compact focus on tests'])('keeps %s as a message', async (text) => {
    await call(IPC.CHAT.SEND_MESSAGE, 'agent-1', text, 'auto');
    expect(runtime.sendMessage).toHaveBeenCalled();
    expect(runtime.clearContext).not.toHaveBeenCalled();
    expect(runtime.compact).not.toHaveBeenCalled();
  });
  it('does not drop attachments on a command-shaped message', async () => {
    const staged = await call(IPC.CHAT.STAGE_ATTACHMENT, 'agent-1', { data: new Uint8Array(PNG), name: 'image.png' }) as { id: string };
    await call(IPC.CHAT.SEND_MESSAGE, 'agent-1', '/clear', 'auto', [staged.id]);
    expect(runtime.sendMessage).toHaveBeenCalled();
    expect(runtime.clearContext).not.toHaveBeenCalled();
  });
});


describe('chat session history IPC', () => {
  it('passes an explicit session and tail through for saved history', async () => {
    await call(IPC.CHAT.READ_TRANSCRIPT, 'agent-1', 500, 'earlier-session');
    expect(readChatTranscript).toHaveBeenCalledWith('agent-1', { tail: 500, sessionId: 'earlier-session' });
  });
  it('leaves the session unspecified for the current conversation', async () => {
    await call(IPC.CHAT.READ_TRANSCRIPT, 'agent-1');
    expect(readChatTranscript).toHaveBeenCalledWith('agent-1', { tail: undefined, sessionId: undefined });
  });
  it('lists saved Clubhouse sessions', async () => {
    await call(IPC.CHAT.LIST_SESSIONS, 'agent-1');
    expect(listChatSessions).toHaveBeenCalledWith('agent-1');
  });
});

describe('chat handlers: agent runtime (#2206)', () => {
  it('passes the project path and starting flag through', async () => {
    const info = await call(IPC.CHAT.GET_AGENT_RUNTIME, 'agent-1', 'github-copilot', { projectPath: '/work/proj', starting: true });
    expect(info).toEqual({ chat: true, live: false, chatAvailable: true });
    expect(getAgentRuntimeInfo).toHaveBeenCalledWith('agent-1', 'github-copilot', { projectPath: '/work/proj', starting: true });
  });

  it('still takes the older agent-id-only and agent-id-plus-provider calls', async () => {
    await call(IPC.CHAT.GET_AGENT_RUNTIME, 'agent-1');
    await call(IPC.CHAT.GET_AGENT_RUNTIME, 'agent-1', 'claude-code');
    expect(getAgentRuntimeInfo).toHaveBeenNthCalledWith(1, 'agent-1', undefined, undefined);
    expect(getAgentRuntimeInfo).toHaveBeenNthCalledWith(2, 'agent-1', 'claude-code', undefined);
  });

  it('refuses a malformed query', async () => {
    await expect(call(IPC.CHAT.GET_AGENT_RUNTIME, 'agent-1', 'claude-code', 'nope')).rejects.toThrow();
    await expect(call(IPC.CHAT.GET_AGENT_RUNTIME, 'agent-1', 'claude-code', { projectPath: 42 })).rejects.toThrow(/projectPath/);
    await expect(call(IPC.CHAT.GET_AGENT_RUNTIME, 'agent-1', 'claude-code', { projectPath: 'x'.repeat(5000) })).rejects.toThrow(/projectPath/);
    await expect(call(IPC.CHAT.GET_AGENT_RUNTIME, 'agent-1', 'claude-code', { starting: 'yes' })).rejects.toThrow(/starting/);
    expect(getAgentRuntimeInfo).not.toHaveBeenCalled();
  });
});


describe('remote image IPC never resolves a controller-local path', () => {
  const id = 'remote||host-a||agent';
  const ref = `${'a'.repeat(64)}.png`;
  beforeEach(() => {
    richContent.on = true;
    remoteImages.read.mockResolvedValue({ data: new Uint8Array(PNG), mimeType: 'image/png' });
    remoteImages.upload.mockResolvedValue({ attachmentId: 'satellite-id', mimeType: 'image/png', bytes: PNG.length });
    remoteImages.uploadFile.mockImplementation(async (_m: string, _a: string, data: Uint8Array, name?: string) => ({
      attachmentId: 'satellite-file-id', kind: 'file', name: name ?? 'attachment.bin', mimeType: 'application/octet-stream', bytes: data.byteLength,
    }));
  });
  it('dispatches refs, pasted/disk images, and any disk file (0..20 MB) to the exact host with local parity (#4668)', async () => {
    await expect(call(IPC.CHAT.READ_MEDIA, id, ref)).resolves.toMatchObject({ mimeType: 'image/png' });
    expect(remoteImages.read).toHaveBeenCalledWith('host-a', 'agent', ref);
    // Pasted image <= 3.75 MB when imagesAllowed: true -> /attachments with pasted: true
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, id, { data: new Uint8Array(PNG), name: 'shot.png', imagesAllowed: true, pasted: true }))
      .resolves.toEqual({ id: 'satellite-id', name: 'shot.png', kind: 'image', mimeType: 'image/png', size: PNG.length, pasted: true });
    expect(remoteImages.upload).toHaveBeenCalledWith('host-a', 'agent', new Uint8Array(PNG));
    // Disk image <= 3.75 MB when imagesAllowed: true -> /attachments with pasted: false
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, id, { data: new Uint8Array(PNG), name: 'shot.png', imagesAllowed: true, pasted: false }))
      .resolves.toEqual({ id: 'satellite-id', name: 'shot.png', kind: 'image', mimeType: 'image/png', size: PNG.length, pasted: false });
    // Disk image when imagesAllowed: false -> /file-attachments as kind 'file'
    remoteImages.upload.mockClear();
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, id, { data: new Uint8Array(PNG), name: 'shot.png', imagesAllowed: false, pasted: false }))
      .resolves.toEqual({ id: 'satellite-file-id', name: 'shot.png', kind: 'file', mimeType: 'application/octet-stream', size: PNG.length, pasted: false });
    expect(remoteImages.upload).not.toHaveBeenCalled();
    expect(remoteImages.uploadFile).toHaveBeenLastCalledWith('host-a', 'agent', new Uint8Array(PNG), 'shot.png');
    // An oversized disk image and clipboard image both use the remote fitter.
    const bigPng = new Uint8Array(pngFixture(1, 1, CHAT_IMAGE_SOURCE_MAX_BYTES));
    remoteImages.upload.mockResolvedValue({ attachmentId: 'fitted-id', mimeType: 'image/jpeg', bytes: CHAT_IMAGE_MAX_BYTES });
    for (const [index, pasted] of [false, true].entries()) {
      await expect(call(IPC.CHAT.STAGE_ATTACHMENT, id, { data: bigPng, name: 'big.png', imagesAllowed: true, pasted }))
        .resolves.toEqual({ id: 'fitted-id', name: 'big.png', kind: 'image', mimeType: 'image/jpeg', size: CHAT_IMAGE_MAX_BYTES, pasted });
      expect(remoteImages.upload).toHaveBeenCalledTimes(index + 1);
      const [host, agent, forwarded] = remoteImages.upload.mock.calls[index];
      expect([host, agent]).toEqual(['host-a', 'agent']);
      // Deep mock argument matching enumerates the entire 25 MiB typed array.
      expect(forwarded).toBe(bigPng);
    }
    // 0-byte empty file and shebang script -> /file-attachments
    const empty = new Uint8Array(0);
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, id, { data: empty, name: 'empty.txt', imagesAllowed: false, pasted: false }))
      .resolves.toEqual({ id: 'satellite-file-id', name: 'empty.txt', kind: 'file', mimeType: 'application/octet-stream', size: 0, pasted: false });
    const sh = new TextEncoder().encode('#!/bin/sh\necho hi\n');
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, id, { data: sh, name: 'deploy.sh', imagesAllowed: false, pasted: false }))
      .resolves.toEqual({ id: 'satellite-file-id', name: 'deploy.sh', kind: 'file', mimeType: 'application/octet-stream', size: sh.byteLength, pasted: false });
    // Omitted name has no trailing undefined arg
    remoteImages.uploadFile.mockClear();
    const notes = new TextEncoder().encode('# notes');
    await call(IPC.CHAT.STAGE_ATTACHMENT, id, { data: notes, pasted: false });
    expect(remoteImages.uploadFile).toHaveBeenCalledWith('host-a', 'agent', notes);
    expect(fs.existsSync(path.join(paths.userData, 'chat-attachments'))).toBe(false);
    await call(IPC.CHAT.READ_MEDIA, 'remote||host-b||agent', ref);
    expect(remoteImages.read).toHaveBeenLastCalledWith('host-b', 'agent', ref);
  });
  it.each(['remote||', 'remote||host', 'remote||||agent', 'remote||host||'])('malformed remote intent never falls back to local staging/media: %s', async (bad) => {
    await expect(call(IPC.CHAT.READ_MEDIA, bad, ref)).rejects.toThrow('remote image target');
    await expect(call(IPC.CHAT.STAGE_ATTACHMENT, bad, { data: new Uint8Array(PNG), imagesAllowed: true })).rejects.toThrow('remote image target');
    expect(remoteImages.read).not.toHaveBeenCalled(); expect(remoteImages.upload).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(paths.userData, 'chat-attachments'))).toBe(false);
  });
  it('refuses paths/both forms/unsupported pasted images/unknown keys before upload or local staging', async () => {
    const bigPng = new Uint8Array(CHAT_IMAGE_SOURCE_MAX_BYTES + 1);
    bigPng.set(PNG);
    for (const input of [
      { path: '/controller/image.png' },
      { path: '/controller/image.png', data: new Uint8Array(PNG), imagesAllowed: true },
      { data: new Uint8Array(PNG), imagesAllowed: false, pasted: true },
      { data: bigPng, imagesAllowed: true, pasted: true },
      { data: new TextEncoder().encode('#!/bin/sh'), imagesAllowed: true, pasted: true },
      { data: new Uint8Array(0), imagesAllowed: true, pasted: true },
      { data: new TextEncoder().encode('hi'), extra: true },
    ]) {
      await expect(call(IPC.CHAT.STAGE_ATTACHMENT, id, input)).rejects.toThrow();
    }
    expect(remoteImages.upload).not.toHaveBeenCalled();
    expect(remoteImages.uploadFile).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(paths.userData, 'chat-attachments'))).toBe(false);
  });
  it('refuses every remote path-only API and reveal even when renderer attempts them directly', async () => {
    for (const [channel, args] of [[IPC.CHAT.FILE_ACTION, ['/etc/passwd', 'open']], [IPC.CHAT.FILE_ACTION, ['/etc/passwd', 'reveal']], [IPC.CHAT.MEDIA_ACTION, [ref, 'reveal']]] as const) {
      await expect(call(channel, id, ...args)).rejects.toThrow(/another computer/);
    }
    expect(remoteImages.read).not.toHaveBeenCalled();
    for (const fn of Object.values(remoteFiles)) expect(fn).not.toHaveBeenCalled();
  });
  it('reads a remote chat\'s file chips, previews, links and local image imports on its host, never on this computer (#4668)', async () => {
    remoteFiles.stat.mockResolvedValue([{ path: '/etc/passwd', exists: true, kind: 'text' }]);
    remoteFiles.preview.mockResolvedValue({ kind: 'text', name: 'passwd', size: 3, text: 'abc' });
    remoteFiles.link.mockResolvedValue({ kind: 'file', path: '/host/src/a.ts' });
    remoteFiles.importLocalImage.mockResolvedValue({ ok: true, mediaRef: ref, mimeType: 'image/png', width: 10, height: 10 });
    await expect(call(IPC.CHAT.STAT_PATHS, id, ['/etc/passwd'])).resolves.toEqual([{ path: '/etc/passwd', exists: true, kind: 'text' }]);
    expect(remoteFiles.stat).toHaveBeenCalledWith('host-a', 'agent', ['/etc/passwd']);
    await expect(call(IPC.CHAT.READ_FILE_PREVIEW, id, '/etc/passwd')).resolves.toMatchObject({ text: 'abc' });
    expect(remoteFiles.preview).toHaveBeenCalledWith('host-a', 'agent', '/etc/passwd');
    await expect(call(IPC.CHAT.FILE_ACTION, id, 'src/a.ts', 'link')).resolves.toEqual({ kind: 'file', path: '/host/src/a.ts' });
    expect(remoteFiles.link).toHaveBeenCalledWith('host-a', 'agent', 'src/a.ts');
    await expect(call(IPC.CHAT.IMPORT_LOCAL_IMAGE, id, './diagram.png')).resolves.toEqual({ ok: true, mediaRef: ref, mimeType: 'image/png', width: 10, height: 10 });
    expect(remoteFiles.importLocalImage).toHaveBeenCalledWith('host-a', 'agent', './diagram.png');
  });
  it('forwards remote chat handshake retry to the host and ignores controller projectPath (#4668)', async () => {
    remoteHandshake.mockResolvedValue({ status: 'passed', message: 'Handshake passed.' });
    await expect(call(IPC.CHAT.RETRY_HANDSHAKE, 'remote||host-a||proj', id)).resolves.toEqual({ status: 'passed', message: 'Handshake passed.' });
    expect(remoteHandshake).toHaveBeenCalledWith('host-a', 'agent');
    expect(retryAgentHandshake).not.toHaveBeenCalled();
    await expect(call(IPC.CHAT.RETRY_HANDSHAKE, 'remote||host-a||proj', 'remote||host-a')).rejects.toThrow('remote image target');
    await expect(callFrom({ sender: appWindow, senderFrame: {} }, IPC.CHAT.RETRY_HANDSHAKE, 'remote||host-a||proj', id)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });
  it('keeps the rich content gate around remote file reads and image imports, before and after the host answers (#4668)', async () => {
    richContent.on = false;
    await expect(call(IPC.CHAT.STAT_PATHS, id, ['/x'])).rejects.toThrow('off');
    await expect(call(IPC.CHAT.FILE_ACTION, id, 'x', 'link')).rejects.toThrow('off');
    await expect(call(IPC.CHAT.IMPORT_LOCAL_IMAGE, id, './x.png')).rejects.toThrow('off');
    for (const fn of Object.values(remoteFiles)) expect(fn).not.toHaveBeenCalled();
    richContent.on = true;
    remoteFiles.preview.mockImplementation(async () => { richContent.on = false; return { kind: 'text', name: 'a', size: 1, text: 'a' }; });
    await expect(call(IPC.CHAT.READ_FILE_PREVIEW, id, '/x')).rejects.toThrow('off');
    richContent.on = true;
    remoteFiles.importLocalImage.mockImplementation(async () => { richContent.on = false; return { ok: true, mediaRef: ref, mimeType: 'image/png' }; });
    await expect(call(IPC.CHAT.IMPORT_LOCAL_IMAGE, id, './x.png')).rejects.toThrow('off');
    richContent.on = true;
    await expect(call(IPC.CHAT.STAT_PATHS, 'remote||host', ['/x'])).rejects.toThrow('remote image target');
    await expect(call(IPC.CHAT.IMPORT_LOCAL_IMAGE, 'remote||host', './x.png')).rejects.toThrow('remote image target');
    expect(remoteFiles.stat).not.toHaveBeenCalled();
  });
  it('copies only fetched bytes, awaits clipboard, and fails closed on stale/revoked targets', async () => {
    await call(IPC.CHAT.MEDIA_ACTION, id, ref, 'copy');
    expect(remoteImages.read).toHaveBeenCalledWith('host-a', 'agent', ref);
    expect(clipboardWrite).toHaveBeenCalledOnce();
    clipboardWrite.mockClear(); remoteImages.read.mockRejectedValue(new Error('authorization_revoked'));
    await expect(call(IPC.CHAT.MEDIA_ACTION, id, ref, 'copy')).rejects.toThrow('authorization_revoked');
    expect(clipboardWrite).not.toHaveBeenCalled();
  });
  it('withholds fetched bytes and clipboard if the local rich flag switches off during IO', async () => {
    remoteImages.read.mockImplementation(async () => { richContent.on = false; return { data: new Uint8Array(PNG), mimeType: 'image/png' }; });
    await expect(call(IPC.CHAT.READ_MEDIA, id, ref)).rejects.toThrow('off');
    richContent.on = true;
    await expect(call(IPC.CHAT.MEDIA_ACTION, id, ref, 'copy')).rejects.toThrow('off');
    expect(clipboardWrite).not.toHaveBeenCalled(); richContent.on = true;
  });
  it('retains top-frame, flag and ref validation before remote IO', async () => {
    await expect(callFrom({ sender: appWindow, senderFrame: {} }, IPC.CHAT.READ_MEDIA, id, ref)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(callFrom({}, IPC.CHAT.STAGE_ATTACHMENT, id, { data: new Uint8Array(PNG), imagesAllowed: true })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(call(IPC.CHAT.READ_MEDIA, id, '../../secret')).rejects.toThrow('media reference');
    richContent.on = false;
    await expect(call(IPC.CHAT.READ_MEDIA, id, ref)).rejects.toThrow('off');
    expect(remoteImages.read).not.toHaveBeenCalled(); expect(remoteImages.upload).not.toHaveBeenCalled();
    richContent.on = true;
  });
});


describe('Access session witness', () => {
  it('preserves legacy calls and applies a witnessed call to the original session', async () => {
    await call(IPC.CHAT.SET_LEVEL, 'agent', 'auto');
    await call(IPC.CHAT.SET_LEVEL, 'agent', 'plan', 'original-session');
    expect(runtime.setLevel.mock.calls).toEqual([['auto'], ['plan']]);
  });
  it('refuses a replacement session before changing Access', async () => {
    await expect(call(IPC.CHAT.SET_LEVEL, 'agent', 'full_access', 'retired-session')).rejects.toThrow('original chat session changed');
    expect(runtime.setLevel).not.toHaveBeenCalled();
  });
  it('still rejects unknown Access values and invalid witnesses', async () => {
    await expect(call(IPC.CHAT.SET_LEVEL, 'agent', 'invalid', 'original-session')).rejects.toThrow('Unknown permission level');
    await expect(call(IPC.CHAT.SET_LEVEL, 'agent', 'auto', '')).rejects.toThrow();
    expect(runtime.setLevel).not.toHaveBeenCalled();
  });
});


describe('question session witness', () => {
  it('keeps legacy callers compatible and rejects a stale session without answering', async () => {
    await call(IPC.CHAT.ANSWER_QUESTION, 'agent', 'q1', { choice: 'yes' });
    await call(IPC.CHAT.ANSWER_QUESTION, 'agent', 'q2', { choice: 'yes' }, 'original-session');
    expect(runtime.answerQuestion.mock.calls).toEqual([['q1', { choice: 'yes' }], ['q2', { choice: 'yes' }]]);
    expect(await call(IPC.CHAT.ANSWER_QUESTION, 'agent', 'q2', { choice: 'yes' }, 'retired-session')).toMatchObject({ status: 'rejected', reason: 'session_changed' });
    expect(runtime.answerQuestion).toHaveBeenCalledTimes(2);
  });
});


it('reads pending cards locally through the live runtime without reading history', async () => {
  expect(await call(IPC.CHAT.GET_PENDING_ASKS, 'agent')).toEqual({ runId: 'original-run', sessionId: 'original-session', permissions: [], questions: [] });
  await expect(call(IPC.CHAT.GET_PENDING_ASKS, 'remote||host||agent')).rejects.toThrow();
});


it('accepts legacy permission calls and refuses a stale snapshot session before answering', async () => {
  await call(IPC.CHAT.RESPOND_PERMISSION, 'agent', 'p', 'allow');
  await call(IPC.CHAT.RESPOND_PERMISSION, 'agent', 'p', 'allow', undefined, 'original-session');
  expect(runtime.respondPermission).toHaveBeenCalledTimes(2);
  expect(await call(IPC.CHAT.RESPOND_PERMISSION, 'agent', 'p', 'allow', undefined, 'old-session')).toMatchObject({ status: 'rejected', reason: 'session_changed' });
  expect(runtime.respondPermission).toHaveBeenCalledTimes(2);
});


it.each(['permission', 'question'] as const)('refuses an obsolete %s witness before dispatch and keeps the replacement open', async (kind) => {
  const replacement: ChatPendingAsksSnapshot = { runId: 'replacement-run', sessionId: 'original-session', permissions: kind === 'permission' ? [{ requestId: 'perm-1', title: 'Synthetic second operation', ts: 1, options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }] }] : [], questions: kind === 'question' ? [{ requestId: 'question-1', ts: 1, questions: [{ id: 'choice', prompt: 'Synthetic second operation?', allowFreeText: true }] }] : [] };
  const driver = kind === 'permission' ? runtime.respondPermission : runtime.answerQuestion;
  runtime.getRequestRunId.mockReturnValue('replacement-run');
  runtime.getPendingAsks.mockReturnValue(replacement);
  driver.mockClear();
  try {
    const result = kind === 'permission'
      ? await call(IPC.CHAT.RESPOND_PERMISSION, 'agent', 'perm-1', 'allow', undefined, 'original-session', 'original-run')
      : await call(IPC.CHAT.ANSWER_QUESTION, 'agent', 'question-1', { choice: 'yes' }, 'original-session', 'original-run');
    expect(result).toMatchObject({ status: 'rejected', reason: 'run_changed' });
    expect(driver).not.toHaveBeenCalled();
    expect(await call(IPC.CHAT.GET_PENDING_ASKS, 'agent')).toEqual(replacement);
    if (kind === 'permission') await call(IPC.CHAT.RESPOND_PERMISSION, 'agent', 'perm-1', 'allow', undefined, 'original-session', 'replacement-run');
    else await call(IPC.CHAT.ANSWER_QUESTION, 'agent', 'question-1', { choice: 'yes' }, 'original-session', 'replacement-run');
    expect(driver).toHaveBeenCalledTimes(1);
  } finally {
    runtime.getRequestRunId.mockReturnValue('original-run');
    runtime.getPendingAsks.mockReturnValue({ runId: 'original-run', sessionId: 'original-session', permissions: [], questions: [] });
  }
});

describe('Dispatcher Chat mid-call voice lock (#5929)', () => {
  afterEach(() => {
    _resetVoiceBusyForTesting();
  });

  it('refuses Dispatcher Chat sends and /clear while desktop or Annex voice is active, allows other agents, and resumes after call ends', async () => {
    setDispatcherChatIdCheck((id) => id === 'dispatcher-chat');
    setDesktopVoiceBusy(() => true);

    await expect(call(IPC.CHAT.SEND_MESSAGE, 'dispatcher-chat', 'hello', 'auto')).rejects.toThrow(VOICE_CALL_ACTIVE_MESSAGE);
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'dispatcher-chat', '/clear', 'auto')).rejects.toThrow(VOICE_CALL_ACTIVE_MESSAGE);
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'dispatcher-chat', 'with file', 'auto', ['not-staged'])).rejects.toThrow(VOICE_CALL_ACTIVE_MESSAGE);
    expect(runtime.sendMessage).not.toHaveBeenCalled();
    expect(runtime.clearContext).not.toHaveBeenCalled();

    // Non-Dispatcher agents (and even the hidden controller id) are never blocked.
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'hello', 'auto')).resolves.toEqual({ delivery: 'prompt', messageId: 'm1' });
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'dispatcher-controller', 'hello', 'auto')).resolves.toEqual({ delivery: 'prompt', messageId: 'm1' });
    expect(runtime.sendMessage).toHaveBeenCalledTimes(2);

    // Permissions and questions on Dispatcher Chat remain interactive during a call.
    await expect(call(IPC.CHAT.RESPOND_PERMISSION, 'dispatcher-chat', 'p1', 'allow')).resolves.toBeUndefined();
    await expect(call(IPC.CHAT.ANSWER_QUESTION, 'dispatcher-chat', 'q1', { k: 'v' })).resolves.toBeUndefined();
    expect(runtime.respondPermission).toHaveBeenCalledOnce();
    expect(runtime.answerQuestion).toHaveBeenCalledOnce();

    // Ending desktop call while an Annex call is active keeps the lock engaged.
    setOtherVoiceBusy(() => true);
    setDesktopVoiceBusy(() => false);
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'dispatcher-chat', 'still locked', 'auto')).rejects.toThrow(VOICE_CALL_ACTIVE_MESSAGE);

    // Once all voice calls end, Dispatcher Chat sends and /clear work again.
    setOtherVoiceBusy(null);
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'dispatcher-chat', 'back online', 'auto')).resolves.toEqual({ delivery: 'prompt', messageId: 'm1' });
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'dispatcher-chat', '/clear', 'auto')).resolves.toEqual({ delivery: 'prompt' });
    expect(runtime.clearContext).toHaveBeenCalledOnce();
  });
});


describe('local delivery outcomes', () => {
  it('returns the exact accepted result and requested delivery', async () => {
    const result = { delivery: 'queued', messageId: 'accepted' };
    runtime.sendMessage.mockResolvedValueOnce(result);
    expect(await call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'hello', 'queued')).toBe(result);
    expect(runtime.sendMessage).toHaveBeenLastCalledWith([{ type: 'text', text: 'hello' }], { source: 'user', delivery: 'queued' });
  });
  it('preserves stopping class, code and message', async () => {
    const error = new AgentStoppingError('agent-1');
    runtime.sendMessage.mockRejectedValueOnce(error);
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'hello')).rejects.toMatchObject({ name: error.name, code: error.code, message: error.message, agentId: 'agent-1' });
  });
  it('refuses a stopped session with the runtime error', async () => {
    runtime.isRunning.mockReturnValueOnce(false);
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'hello')).rejects.toThrow('Chat session for agent-1 is not running');
    expect(runtime.sendMessage).not.toHaveBeenCalled();
  });
  it('propagates ordinary errors by identity', async () => {
    const error = new Error('send failed');
    runtime.sendMessage.mockRejectedValueOnce(error);
    await expect(call(IPC.CHAT.SEND_MESSAGE, 'agent-1', 'hello')).rejects.toBe(error);
  });
});
