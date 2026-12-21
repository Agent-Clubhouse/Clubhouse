import { deliverToAgent } from '../services/deliver-to-agent';
import { AgentStoppingError } from '../services/agent-runtime/agent-stopping';
import { addressFromNamespacedId } from '../../shared/agent-address';
/**
 * IPC for the chat runtime. Every action resolves the agent's runtime through
 * the registry, so a request for an agent that isn't running in chat fails
 * cleanly instead of reaching a PTY.
 */
import { retryAgentHandshake } from '../services/agent-runtime/handshake-retry';
import * as fsp from 'fs/promises';
import { app, BrowserWindow, clipboard, ClipboardItem, ipcMain, nativeImage, net, shell, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { ChatAgentRuntimeInfo, ChatQuestionAnswers, ChatRuntimeSettings, ContentBlock, MessageDelivery, PermissionLevel, PermissionResponseExtras } from '../../shared/chat';
import { CHAT_ATTACHMENTS_MAX, CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, PERMISSION_LEVELS, RICH_CHAT_CONTENT_FLAG, isMediaRef } from '../../shared/chat';
import { getAgentRuntime, readChatTranscript, listChatSessions, onChatEvent } from '../services/agent-runtime';
import { getAgentRuntimeInfo, type AgentRuntimeQuery } from '../services/agent-runtime/runtime-info';
import { createStatusBridge } from '../services/agent-runtime/chat-status-bridge';
import { handleChatEventForCheckpoints, listTurns, getChanges, revertTurn, undoRevert, isRevertRunning, type ChangesScope } from '../services/agent-runtime/checkpoint-tracker';
import * as chatRuntimeSettings from '../services/chat-runtime-settings';
import * as annexEventBus from '../services/annex-event-bus';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { withHostSender, withHostValidatedArgs, withValidatedArgs, stringArg, numberArg, objectArg, arrayArg, booleanArg, type ArgValidator } from './validation';
import { resolveAttachments, sniffImage, stageAttachmentData, stageAttachmentPath } from '../services/agent-runtime/chat-attachments';
import { fetchRemoteImage, mediaFilePath, readMedia } from '../services/agent-runtime/chat-media';
import { importChatImage, MAX_STAT_PATHS, readChatFilePreview, resolveChatFile, resolveChatLink, statChatPaths } from '../services/agent-runtime/chat-files';
import { isGraduatedFeatureOn } from '../services/experimental-settings';
import { isDispatcherChatLockedByVoice, VOICE_CALL_ACTIVE_MESSAGE } from '../services/voice/voice-busy';
import { captureDesktopChat, captureDesktopTerminal, setChatView } from './installation-chat-views';

/** Classify remote intent before any local resolution, including malformed namespaces. */
function remoteImageTarget(agentId: string): { machine: string; agentId: string } | null {
  if (!agentId.startsWith('remote||')) return null;
  const target = addressFromNamespacedId(agentId);
  if (!target?.machine || !target.agentId || target.machine.length > 256 || target.agentId.length > 256) throw new Error('Invalid remote image target');
  return { machine: target.machine, agentId: target.agentId };
}
function localPathOnly(agentId: string): void {
  if (agentId.startsWith('remote||')) throw new Error('Files on another computer cannot be opened on this computer');
}
/** A remote chat's files are read on its host (#4668), through the phone routes; never on this computer. */
async function remoteChatFiles() {
  return (await import('../services/annex-client')).remoteChatFiles;
}
async function imageBytes(agentId: string, mediaRef: string) {
  const target = remoteImageTarget(agentId);
  return target ? (await import('../services/annex-client')).requestChatMedia(target.machine, target.agentId, mediaRef) : readMedia(agentId, mediaRef);
}

/** An effort: a level, omitted to keep the current one, or null for the provider's default. */
const effortArg: ArgValidator<string | null | undefined> = (value, argName) => (value === null ? null : stringArg({ optional: true })(value, argName));

function requireChatRuntime(agentId: string) {
  const runtime = getAgentRuntime(agentId);
  if (!runtime || runtime.kind !== 'chat') throw new Error(`Agent ${agentId} is not running in chat`);
  return runtime;
}

/**
 * Staging must come from a Clubhouse window's own page (the main window or a
 * popout), not an iframe, webview or detached WebContents.
 */
function assertTopFrameOfAppWindow(event: IpcMainInvokeEvent, message = 'Attachments can only be added from a Clubhouse window'): void {
  if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new Error(message);
  }
}

/** Rich chat content channels: unless the flag is saved off, and only from a Clubhouse window's own page. */
function assertRichMedia(event: IpcMainInvokeEvent): void {
  if (!isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)) throw new Error('Rich chat content is off');
  assertTopFrameOfAppWindow(event, 'Chat images can only be opened from a Clubhouse window');
}

/**
 * A fetch for click-to-load images over Electron's net (system proxy, no
 * cookies), with redirects handed back as 3xx responses so fetchRemoteImage
 * checks every hop before following it.
 */
function electronImageFetch(url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, method: 'GET', redirect: 'manual', credentials: 'omit', useSessionCookies: false });
    request.setHeader('Accept', 'image/*');
    const signal = init.signal;
    const onAbort = () => { request.abort(); reject(new Error('The image took too long to load')); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    request.on('redirect', (statusCode, _method, redirectUrl) => {
      request.abort();
      signal?.removeEventListener('abort', onAbort);
      resolve(new Response(null, { status: statusCode, headers: { location: redirectUrl } }));
    });
    request.on('response', (response) => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers)) headers.set(key, Array.isArray(value) ? value.join(', ') : String(value));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          response.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
          response.on('end', () => { signal?.removeEventListener('abort', onAbort); controller.close(); });
          response.on('error', (err: Error) => controller.error(err));
          response.on('aborted', () => controller.error(new Error('The image could not be loaded')));
        },
        cancel() { request.abort(); },
      });
      const status = response.statusCode >= 200 && response.statusCode <= 599 ? response.statusCode : 502;
      resolve(new Response(status === 204 || status === 304 ? null : body, { status, headers }));
    });
    request.on('error', (err) => { signal?.removeEventListener('abort', onAbort); reject(err); });
    request.end();
  });
}

const mediaRefArg: ArgValidator<string> = (value, argName) => {
  if (!isMediaRef(value)) throw new Error(`${argName} must be a media reference`);
  return value;
};

interface StageInput { path?: unknown; data?: unknown; name?: unknown; imagesAllowed?: unknown; pasted?: unknown }

const STAGE_INPUT_KEYS: ReadonlySet<string> = new Set(['path', 'data', 'name', 'imagesAllowed', 'pasted']);

/** Bounds checked before anything is read or written. */
function validateStageInput(input: StageInput, argName: string): void {
  if (Object.keys(input).some((k) => !STAGE_INPUT_KEYS.has(k))) throw new Error(`${argName} contains unsupported fields`);
  if (input.path !== undefined && (typeof input.path !== 'string' || input.path.length > 4096)) throw new Error(`${argName}.path must be a path`);
  if (input.data !== undefined) {
    if (!(input.data instanceof Uint8Array)) throw new Error(`${argName}.data must be bytes`);
    if (input.data.byteLength > CHAT_FILE_MAX_BYTES) throw new Error('Files must be 20 MB or smaller');
  }
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 512)) throw new Error(`${argName}.name must be a string`);
  if (input.imagesAllowed !== undefined && typeof input.imagesAllowed !== 'boolean') throw new Error(`${argName}.imagesAllowed must be a boolean`);
  if (input.pasted !== undefined && typeof input.pasted !== 'boolean') throw new Error(`${argName}.pasted must be a boolean`);
}

function validateRuntimeQuery(query: AgentRuntimeQuery, argName: string): void {
  const { projectPath, starting } = query as { projectPath?: unknown; starting?: unknown };
  if (projectPath !== undefined && (typeof projectPath !== 'string' || projectPath.length === 0 || projectPath.length > 4096)) {
    throw new Error(`${argName}.projectPath must be a path`);
  }
  if (starting !== undefined && typeof starting !== 'boolean') throw new Error(`${argName}.starting must be a boolean`);
}

const DELIVERIES: ReadonlySet<string> = new Set(['auto', 'prompt', 'steer', 'queued']);

let unsubscribe: (() => void) | null = null;

/** The rich chat content channels: each is gated by the flag (assertRichMedia). */
export const RICH_CHAT_CHANNELS = [
  IPC.CHAT.READ_MEDIA, IPC.CHAT.MEDIA_ACTION, IPC.CHAT.FETCH_REMOTE_IMAGE, IPC.CHAT.STAT_PATHS,
  IPC.CHAT.READ_FILE_PREVIEW, IPC.CHAT.IMPORT_LOCAL_IMAGE, IPC.CHAT.FILE_ACTION,
] as const;

/**
 * Test seam, unpackaged builds only: calls per rich channel, counted before
 * validation or the flag check, so the flag-off E2E (#2491) can show the
 * renderer never asked. Read with `electronApp.evaluate`.
 */
export const RICH_CHAT_CALLS_GLOBAL = '__clubhouseRichChatCalls';

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function richHandlerRegistrar(): (channel: typeof RICH_CHAT_CHANNELS[number], handler: InvokeHandler) => void {
  if (app.isPackaged) return (channel, handler) => ipcMain.handle(channel, withHostSender(handler, channel));
  const calls = Object.fromEntries(RICH_CHAT_CHANNELS.map((c) => [c, 0])) as Record<string, number>;
  (globalThis as Record<string, unknown>)[RICH_CHAT_CALLS_GLOBAL] = calls;
  return (channel, handler) => ipcMain.handle(channel, withHostSender((event, ...args) => {
    calls[channel]++;
    return handler(event as IpcMainInvokeEvent, ...args);
  }, channel));
}

export function registerChatHandlers(): void {
  // Fan stamped chat events out to renderer windows and derive hook-shaped
  // status for the agent list, notifications and Annex.
  unsubscribe?.();
  const statusBridge = createStatusBridge((agentId, hookEvent) => {
    broadcastToAllWindows(IPC.AGENT.HOOK_EVENT, agentId, hookEvent);
    annexEventBus.emitHookEvent(agentId, hookEvent);
  });
  unsubscribe = onChatEvent((event) => {
    broadcastToAllWindows(IPC.CHAT.EVENT, event);
    statusBridge(event);
    handleChatEventForCheckpoints(event);
  }, captureDesktopChat, captureDesktopTerminal);
  const handleRich = richHandlerRegistrar();

  ipcMain.handle(IPC.CHAT.VIEW_MOUNT, withHostValidatedArgs(
    [stringArg({ maxLength: 512 }), numberArg({ integer: true, min: 1 }), booleanArg()],
    setChatView, IPC.CHAT.VIEW_MOUNT,
  ));

  ipcMain.handle(IPC.CHAT.READ_TRANSCRIPT, withHostValidatedArgs(
    [stringArg(), numberArg({ integer: true, min: 1, optional: true }), stringArg({ optional: true })],
    async (_event, agentId, tail, sessionId) => readChatTranscript(agentId, { tail, sessionId }), IPC.CHAT.READ_TRANSCRIPT,
  ));
  ipcMain.handle(IPC.CHAT.LIST_SESSIONS, withHostValidatedArgs(
    [stringArg()],
    async (_event, agentId) => listChatSessions(agentId), IPC.CHAT.LIST_SESSIONS,
  ));

  ipcMain.handle(IPC.CHAT.SEND_MESSAGE, withHostValidatedArgs(
    // Text may be empty when attachments carry the message.
    [stringArg(), stringArg({ minLength: 0 }), stringArg({ optional: true }), arrayArg(stringArg({ minLength: 1, maxLength: 64 }), { optional: true, maxLength: CHAT_ATTACHMENTS_MAX })],
    async (_event, agentId, text, delivery, attachmentIds) => {
      // A live voice call owns the Dispatcher conversation until it ends (#5929).
      if (isDispatcherChatLockedByVoice(agentId)) throw new Error(VOICE_CALL_ACTIVE_MESSAGE);
      const requested = delivery && DELIVERIES.has(delivery) ? (delivery as 'auto' | MessageDelivery) : 'auto';
      const runtime = requireChatRuntime(agentId);
      // The agent would start editing files the revert is restoring.
      if (await isRevertRunning(agentId)) throw new Error('Wait for the revert to finish before sending');
      // Re-check after awaiting revert state in case a voice call started in flight.
      if (isDispatcherChatLockedByVoice(agentId)) throw new Error(VOICE_CALL_ACTIVE_MESSAGE);
      // Clearing intentionally stops the current turn and discards its queue.
      // /compact stays in sendMessage for driver guards, queue/steer and logging.
      if (!attachmentIds?.length && text.trim() === '/clear') {
        await runtime.clearContext();
        return { delivery: 'prompt' as const };
      }
      // Only ids staged through STAGE_ATTACHMENT: the renderer can't name a path here.
      const attached = attachmentIds?.length ? await resolveAttachments(agentId, attachmentIds, runtime.getCapabilities?.()) : [];
      if (isDispatcherChatLockedByVoice(agentId)) throw new Error(VOICE_CALL_ACTIVE_MESSAGE);
      const content: ContentBlock[] = [...(text.trim() ? [{ type: 'text' as const, text }] : []), ...attached];
      if (!content.length) throw new Error('Nothing to send');
      const outcome = await deliverToAgent(runtime, content, {
        asleep: 'refuse', busy: 'send', options: { source: 'user', delivery: requested },
      });
      if (outcome.outcome === 'stopping') throw new AgentStoppingError(runtime.agentId);
      if (outcome.outcome !== 'sent') throw new Error(`Chat session for ${runtime.agentId} is not running`);
      return outcome.result;
    }, IPC.CHAT.SEND_MESSAGE,
  ));

  // Trust model: page code has no raw ipcRenderer (contextIsolation, and the
  // preload exposes no generic invoke), so this channel is reached only
  // through the preload's stageAttachment(File). There the path comes from
  // webUtils.getPathForFile, which resolves only files the user dropped or
  // picked; page code can't stage an arbitrary path. Exposing a raw invoke
  // would break this.
  ipcMain.handle(IPC.CHAT.STAGE_ATTACHMENT, withHostValidatedArgs(
    [stringArg(), objectArg<StageInput>({ validate: validateStageInput })],
    async (event, agentId, input) => {
      assertTopFrameOfAppWindow(event);
      const name = typeof input.name === 'string' ? input.name.slice(0, 255) : undefined;
      const target = remoteImageTarget(agentId);
      if (target) {
        if (input.path !== undefined || !(input.data instanceof Uint8Array)) throw new Error('Remote attachments must be file bytes, never a path');
        const pasted = input.pasted === true;
        if (pasted) {
          if (input.imagesAllowed === false) throw new Error("This agent's chat can't take pasted images");
          if (!input.data.byteLength) throw new Error('The pasted image is empty');
          if (input.data.byteLength > CHAT_IMAGE_MAX_BYTES) throw new Error('Images must be 3.75 MB or smaller');
          if (!sniffImage(input.data)) throw new Error('Only PNG, JPEG, GIF or WebP images can be pasted');
          const result = await (await import('../services/annex-client')).requestChatImageUpload(target.machine, target.agentId, input.data);
          assertTopFrameOfAppWindow(event);
          return { id: result.attachmentId, name: name || 'image', kind: 'image' as const, mimeType: result.mimeType, size: result.bytes, pasted: true };
        }
        // Disk files match local staging: raster images <= 3.75 MB with image capability go to /attachments;
        // everything else (including 0-byte files, disk images > 3.75 MB up to 20 MB, and disk images when
        // images are not allowed) goes to /file-attachments as kind 'file'.
        if (input.data.byteLength <= CHAT_IMAGE_MAX_BYTES && input.imagesAllowed === true && sniffImage(input.data)) {
          const result = await (await import('../services/annex-client')).requestChatImageUpload(target.machine, target.agentId, input.data);
          assertTopFrameOfAppWindow(event);
          return { id: result.attachmentId, name: name || 'image', kind: 'image' as const, mimeType: result.mimeType, size: result.bytes, pasted: false };
        }
        const annexClient = await import('../services/annex-client');
        const result = name !== undefined
          ? await annexClient.requestChatFileUpload(target.machine, target.agentId, input.data, name)
          : await annexClient.requestChatFileUpload(target.machine, target.agentId, input.data);
        assertTopFrameOfAppWindow(event);
        return { id: result.attachmentId, name: result.name, kind: 'file' as const, mimeType: result.mimeType, size: result.bytes, pasted: false };
      }
      if (typeof input.path === 'string') return stageAttachmentPath(agentId, input.path, name);
      if (input.data instanceof Uint8Array) {
        // Refuse before saving, so a paste the agent can't take leaves no file behind.
        if (input.imagesAllowed === false) throw new Error("This agent's chat can't take pasted images");
        return stageAttachmentData(agentId, input.data, name);
      }
      throw new Error('Attachment needs a file path or image data');
    }, IPC.CHAT.STAGE_ATTACHMENT,
  ));

  // Stored images are named by reference only; main maps it to the agent's media folder.
  handleRich(IPC.CHAT.READ_MEDIA, withValidatedArgs(
    [stringArg(), mediaRefArg],
    async (event, agentId, mediaRef) => {
      assertRichMedia(event);
      const bytes = await imageBytes(agentId, mediaRef);
      assertRichMedia(event);
      return bytes;
    },
  ));

  handleRich(IPC.CHAT.MEDIA_ACTION, withValidatedArgs(
    [stringArg(), mediaRefArg, stringArg()],
    async (event, agentId, mediaRef, action) => {
      const target = remoteImageTarget(agentId);
      if (target && action !== 'copy') throw new Error('Images on another computer cannot be revealed here');
      assertRichMedia(event);
      if (action === 'reveal') {
        shell.showItemInFolder(mediaFilePath(agentId, mediaRef));
        return;
      }
      if (action === 'copy') {
        const { data } = await imageBytes(agentId, mediaRef);
        assertRichMedia(event);
        const image = nativeImage.createFromBuffer(Buffer.from(data));
        if (image.isEmpty()) throw new Error("This image can't be copied");
        await clipboard.write([new ClipboardItem({
          'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }),
        })]);
        return;
      }
      throw new Error(`Unknown media action: ${action}`);
    },
  ));

  handleRich(IPC.CHAT.FETCH_REMOTE_IMAGE, withValidatedArgs(
    [stringArg({ maxLength: 2048 })],
    async (event, url) => {
      assertRichMedia(event);
      return fetchRemoteImage(url, electronImageFetch);
    },
  ));

  // File chips: the renderer names paths it saw in the agent's text; main
  // answers for any regular file the user can read (#2478), or says why not.
  handleRich(IPC.CHAT.STAT_PATHS, withValidatedArgs(
    [stringArg(), arrayArg(stringArg({ maxLength: 1024 }), { maxLength: MAX_STAT_PATHS })],
    async (event, agentId, paths) => {
      assertRichMedia(event);
      const remote = remoteImageTarget(agentId);
      if (remote) {
        const infos = await (await remoteChatFiles()).stat(remote.machine, remote.agentId, paths);
        assertRichMedia(event);
        return infos;
      }
      return statChatPaths(agentId, paths);
    },
  ));

  handleRich(IPC.CHAT.READ_FILE_PREVIEW, withValidatedArgs(
    [stringArg(), stringArg({ maxLength: 1024 })],
    async (event, agentId, filePath) => {
      assertRichMedia(event);
      const remote = remoteImageTarget(agentId);
      if (remote) {
        const preview = await (await remoteChatFiles()).preview(remote.machine, remote.agentId, filePath);
        assertRichMedia(event);
        return preview;
      }
      return readChatFilePreview(agentId, filePath);
    },
  ));

  // Local images in agent markdown (#2422): stored as media when they're images, so
  // the renderer shows them by reference and never loads the path itself.
  // Remote chats import on their host (#4668), never from this computer.
  handleRich(IPC.CHAT.IMPORT_LOCAL_IMAGE, withValidatedArgs(
    [stringArg(), stringArg({ maxLength: 1024 })],
    async (event, agentId, src) => {
      assertRichMedia(event);
      const remote = remoteImageTarget(agentId);
      if (remote) {
        const imported = await (await remoteChatFiles()).importLocalImage(remote.machine, remote.agentId, src);
        assertRichMedia(event);
        return imported;
      }
      return importChatImage(agentId, src);
    },
  ));

  handleRich(IPC.CHAT.FILE_ACTION, withValidatedArgs(
    [stringArg(), stringArg({ maxLength: 1024 }), stringArg()],
    async (event, agentId, filePath, action) => {
      // A remote chat's link resolves on its host and shows in the preview read from there.
      // Open and reveal act on this computer's Files view and file manager, so they stay local only.
      const remote = remoteImageTarget(agentId);
      if (remote && action === 'link') {
        assertRichMedia(event);
        const target = await (await remoteChatFiles()).link(remote.machine, remote.agentId, filePath);
        assertRichMedia(event);
        return target;
      }
      localPathOnly(agentId);
      assertRichMedia(event);
      // A Markdown link the agent wrote (#3189): a file chat can show goes back to
      // the renderer's viewer; a folder, or a file it can't show, is revealed.
      // Revealed rather than opened: the default app for a script runs it.
      if (action === 'link') {
        const target = await resolveChatLink(agentId, filePath);
        if (target.kind === 'file') return { kind: 'file', path: target.path };
        shell.showItemInFolder(target.path);
        return { kind: 'revealed' };
      }
      const real = await resolveChatFile(agentId, filePath);
      if (action === 'reveal') { shell.showItemInFolder(real); return null; }
      // The renderer opens it the way a clubhouse:// link would.
      if (action === 'open') {
        const [{ resolveProtocolCommand }, projectStore] = await Promise.all([import('../protocol-handler'), import('../services/project-store')]);
        // Match against the projects' real paths too: `real` has symlinks resolved.
        const projects = await projectStore.list();
        const realProjects = await Promise.all(projects.map(async (p) => ({ ...p, path: p.path ? await fsp.realpath(p.path).catch(() => p.path) : p.path })));
        const action = resolveProtocolCommand({ kind: 'open-file', filePath: real }, realProjects);
        return action.kind === 'open-file-not-found' ? resolveProtocolCommand({ kind: 'open-file', filePath: real }, projects) : action;
      }
      throw new Error(`Unknown file action: ${action}`);
    },
  ));

  ipcMain.handle(IPC.CHAT.INTERRUPT, withHostValidatedArgs(
    [stringArg()],
    async (_event, agentId) => requireChatRuntime(agentId).interrupt(), IPC.CHAT.INTERRUPT,
  ));

  ipcMain.handle(IPC.CHAT.REMOVE_QUEUED, withHostValidatedArgs(
    [stringArg(), arrayArg(stringArg({ minLength: 1, maxLength: 128 }), { optional: true, maxLength: 1000 })],
    async (_event, agentId, messageIds): Promise<string[]> => {
      const runtime = requireChatRuntime(agentId);
      return runtime.removeQueued ? runtime.removeQueued(messageIds) : [];
    }, IPC.CHAT.REMOVE_QUEUED,
  ));

  ipcMain.handle(IPC.CHAT.RESPOND_PERMISSION, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), objectArg<PermissionResponseExtras>({ optional: true }), stringArg({ optional: true, minLength: 1, maxLength: 128 }), stringArg({ optional: true, minLength: 1, maxLength: 128 })],
    async (_event, agentId, requestId, optionId, extras, expectedSessionId, expectedRunId) => {
      const runtime = requireChatRuntime(agentId);
      if (expectedRunId !== undefined && runtime.getRequestRunId?.() !== expectedRunId) return { status: 'rejected' as const, reason: 'run_changed' as const, message: 'This request is no longer current. Review the current request.' };
      if (expectedSessionId !== undefined && runtime.getSessionId?.() !== expectedSessionId) return { status: 'rejected' as const, reason: 'session_changed' as const, message: 'The original chat session changed. Review the current request.' };
      await runtime.respondPermission(requestId, optionId, extras);
    }, IPC.CHAT.RESPOND_PERMISSION,
  ));

  ipcMain.handle(IPC.CHAT.ANSWER_QUESTION, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg<ChatQuestionAnswers>(), stringArg({ optional: true, minLength: 1, maxLength: 128 }), stringArg({ optional: true, minLength: 1, maxLength: 128 })],
    async (_event, agentId, requestId, answers, expectedSessionId, expectedRunId) => {
      const runtime = requireChatRuntime(agentId);
      if (expectedRunId !== undefined && runtime.getRequestRunId?.() !== expectedRunId) return { status: 'rejected' as const, reason: 'run_changed' as const, message: 'This request is no longer current. Review the current request.' };
      if (expectedSessionId !== undefined && runtime.getSessionId?.() !== expectedSessionId) return { status: 'rejected' as const, reason: 'session_changed' as const, message: 'The original chat session changed. Review the current question.' };
      await runtime.answerQuestion(requestId, answers);
    }, IPC.CHAT.ANSWER_QUESTION,
  ));

  ipcMain.handle(IPC.CHAT.SET_LEVEL, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true, minLength: 1, maxLength: 128 })],
    async (_event, agentId, level, expectedSessionId) => {
      if (!(PERMISSION_LEVELS as readonly string[]).includes(level)) throw new Error(`Unknown permission level: ${level}`);
      const runtime = requireChatRuntime(agentId);
      if (expectedSessionId !== undefined && runtime.getSessionId?.() !== expectedSessionId) throw new Error('The original chat session changed.');
      if (!runtime.setLevel) throw new Error('This agent cannot change permission level');
      await runtime.setLevel(level as PermissionLevel);
    }, IPC.CHAT.SET_LEVEL,
  ));

  ipcMain.handle(IPC.CHAT.SET_MODEL, withHostValidatedArgs(
    [stringArg(), stringArg(), effortArg],
    async (_event, agentId, modelId, effort) => {
      const runtime = requireChatRuntime(agentId);
      if (!runtime.setModel) throw new Error('This agent cannot change model');
      await runtime.setModel(modelId, effort);
    }, IPC.CHAT.SET_MODEL,
  ));

  ipcMain.handle(IPC.CHAT.SET_EFFORT, withHostValidatedArgs(
    [stringArg(), effortArg],
    async (_event, agentId, effort) => {
      if (effort === undefined) throw new Error('No effort given');
      const runtime = requireChatRuntime(agentId);
      if (!runtime.setEffort) throw new Error('This agent cannot change effort on its own');
      await runtime.setEffort(effort);
    }, IPC.CHAT.SET_EFFORT,
  ));

  // Lets the agent pane pick ChatView or the terminal, and offer the
  // Chat / CLI switch only when the provider has a chat driver. With the
  // project path and `starting`, a waking agent's answer is the runtime it is
  // starting into, so the pane doesn't flash the terminal first (#2206).
  ipcMain.handle(IPC.CHAT.GET_PENDING_ASKS, withHostValidatedArgs(
    [stringArg()], (_event, agentId) => {
      localPathOnly(agentId);
      const runtime = getAgentRuntime(agentId);
      return runtime?.kind === 'chat' ? runtime.getPendingAsks?.() : undefined;
    }, IPC.CHAT.GET_PENDING_ASKS,
  ));

  ipcMain.handle(IPC.CHAT.GET_AGENT_RUNTIME, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true }), objectArg<AgentRuntimeQuery>({ optional: true, validate: validateRuntimeQuery })],
    async (_event, agentId, provider, query): Promise<ChatAgentRuntimeInfo> => getAgentRuntimeInfo(agentId, provider, query), IPC.CHAT.GET_AGENT_RUNTIME,
  ));

  ipcMain.handle(IPC.CHAT.GET_RUNTIME_SETTINGS, withHostSender(() => chatRuntimeSettings.getSettings(), IPC.CHAT.GET_RUNTIME_SETTINGS));

  ipcMain.handle(IPC.CHAT.SAVE_RUNTIME_SETTINGS, withHostValidatedArgs(
    [objectArg<ChatRuntimeSettings>()],
    async (_event, settings) => {
      await chatRuntimeSettings.saveSettings(chatRuntimeSettings.cleanRuntimeSettings(settings as Record<string, unknown>));
    }, IPC.CHAT.SAVE_RUNTIME_SETTINGS,
  ));

  ipcMain.handle(IPC.CHAT.RETRY_HANDSHAKE, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (event, projectPath, agentId) => {
      assertTopFrameOfAppWindow(event, 'Handshake retry is only available from a local Clubhouse window.');
      const remote = remoteImageTarget(agentId);
      if (remote) {
        return (await import('../services/annex-client')).retryRemoteAgentHandshake(remote.machine, remote.agentId);
      }
      return retryAgentHandshake(projectPath, agentId);
    }, IPC.CHAT.RETRY_HANDSHAKE,
  ));

  // ── Checkpoints / Changes panel ──
  ipcMain.handle(IPC.CHAT.LIST_CHECKPOINTS, withHostValidatedArgs(
    [stringArg()],
    async (_event, agentId) => listTurns(agentId), IPC.CHAT.LIST_CHECKPOINTS,
  ));

  ipcMain.handle(IPC.CHAT.GET_CHANGES, withHostValidatedArgs(
    [stringArg(), objectArg<ChangesScope>(), stringArg({ optional: true })],
    async (_event, agentId, scope, filePath) => {
      if (!scope || (typeof (scope as { turnId?: unknown }).turnId !== 'string' && typeof (scope as { sessionId?: unknown }).sessionId !== 'string')) {
        throw new Error('scope needs a turnId or a sessionId');
      }
      return getChanges(agentId, scope, filePath);
    }, IPC.CHAT.GET_CHANGES,
  ));

  ipcMain.handle(IPC.CHAT.REVERT_TURN, withHostValidatedArgs(
    [stringArg(), stringArg(), booleanArg({ optional: true })],
    // revertTurn refuses while this agent or another in its worktree is mid-turn.
    async (_event, agentId, turnId, force) => revertTurn(agentId, turnId, force === true), IPC.CHAT.REVERT_TURN,
  ));

  ipcMain.handle(IPC.CHAT.UNDO_REVERT, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, agentId, turnId) => undoRevert(agentId, turnId), IPC.CHAT.UNDO_REVERT,
  ));

}
