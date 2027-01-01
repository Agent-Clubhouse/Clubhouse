import { addressFromNamespacedId } from '../shared/agent-address';
import { ipcRenderer, webUtils } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
import type { CheckpointTurn, ChangesResult, RevertResult } from '../shared/chat-checkpoints';
import type { ChatAgentRuntimeInfo, ChatEvent, ChatQuestionAnswers, ChatRuntimeSettings, MessageDelivery, PermissionLevel, PermissionResponseExtras, RuntimeSendResult, StagedChatAttachment } from '../shared/chat';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_SOURCE_LIMIT_MESSAGE, CHAT_IMAGE_SOURCE_MAX_BYTES, isChatImageType, sniffMediaType } from '../shared/chat';
import type { ChatFileInfo, ChatFilePreview, ChatLocalImageResult, ChatSessionSummary } from '../shared/chat';
import type { ResolvedProtocolAction } from '../shared/types';

export const chat = {
  chat: {
    readTranscript: request<[agentId: string, tail?: number, sessionId?: string], ChatEvent[]>(IPC.CHAT.READ_TRANSCRIPT, 3),
    listSessions: request<[agentId: string], ChatSessionSummary[]>(IPC.CHAT.LIST_SESSIONS, 1),
    /** `attachmentIds` come from stageAttachment. */
    sendMessage: request<[agentId: string, text: string, delivery?: 'auto' | MessageDelivery, attachmentIds?: string[]], RuntimeSendResult>(
      IPC.CHAT.SEND_MESSAGE, 4),
    /**
     * Hand a dropped, picked or pasted File to main for checking. The path is
     * resolved here from the File itself, so page code can only stage files
     * the user actually gave it; a File with no path (pasted) goes as bytes.
     * Remote images always go as bytes, including disk Files.
     */
    stageAttachment: async (agentId: string, file: File, opts?: { imagesAllowed?: boolean }): Promise<StagedChatAttachment> => {
      if (agentId.startsWith('remote||')) {
        const target = addressFromNamespacedId(agentId);
        if (!target?.machine || !target.agentId) throw new Error('Invalid remote image target');
        // Derive only whether the File came from the clipboard vs disk; never publish a controller path.
        let diskPath = '';
        try { diskPath = webUtils.getPathForFile(file); } catch { /* telemetry-exempt: no disk path means a pasted File; preload has no telemetry. */ diskPath = ''; }
        const pasted = !diskPath;
        if (pasted) {
          if (opts?.imagesAllowed === false) throw new Error("This agent's chat can't take pasted images");
          if (!file.size) throw new Error('The pasted image is empty');
          if (file.size > CHAT_IMAGE_SOURCE_MAX_BYTES) throw new Error(CHAT_IMAGE_SOURCE_LIMIT_MESSAGE);
        } else if (file.size > CHAT_FILE_MAX_BYTES) {
          const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
          if (!isChatImageType(sniffMediaType(head) ?? '')) throw new Error('Files must be 20 MB or smaller');
          if (file.size > CHAT_IMAGE_SOURCE_MAX_BYTES) throw new Error(CHAT_IMAGE_SOURCE_LIMIT_MESSAGE);
          if (opts?.imagesAllowed !== true) throw new Error('Files must be 20 MB or smaller');
        }
        const data = new Uint8Array(await file.arrayBuffer());
        if (pasted) {
          const imageMime = sniffMediaType(data);
          if (!imageMime || !isChatImageType(imageMime)) throw new Error('Only PNG, JPEG, GIF or WebP images can be pasted');
        }
        return ipcRenderer.invoke(IPC.CHAT.STAGE_ATTACHMENT, agentId, {
          data,
          name: file.name,
          pasted,
          ...(opts?.imagesAllowed !== undefined ? { imagesAllowed: opts.imagesAllowed } : {}),
        });
      }
      const filePath = webUtils.getPathForFile(file);
      if (filePath) return ipcRenderer.invoke(IPC.CHAT.STAGE_ATTACHMENT, agentId, { path: filePath, name: file.name });
      if (opts?.imagesAllowed === false) throw new Error("This agent's chat can't take pasted images");
      if (file.size > CHAT_IMAGE_SOURCE_MAX_BYTES) throw new Error(CHAT_IMAGE_SOURCE_LIMIT_MESSAGE);
      return ipcRenderer.invoke(IPC.CHAT.STAGE_ATTACHMENT, agentId, {
        data: new Uint8Array(await file.arrayBuffer()),
        name: file.name,
        ...(opts?.imagesAllowed !== undefined ? { imagesAllowed: opts.imagesAllowed } : {}),
      });
    },
    /** Rich chat content: a stored image by its media reference (never a path). */
    readMedia: request<[agentId: string, mediaRef: string], { mimeType: string; data: Uint8Array }>(IPC.CHAT.READ_MEDIA, 2),
    mediaAction: request<[agentId: string, mediaRef: string, action: 'copy' | 'reveal'], void>(IPC.CHAT.MEDIA_ACTION, 3),
    /** Load a remote image the user clicked; main checks the host and sniffs the bytes. */
    fetchRemoteImage: request<[url: string], { mimeType: string; data: Uint8Array }>(IPC.CHAT.FETCH_REMOTE_IMAGE, 1),
    /** File chips: which of these paths from the agent's text are files in its folders. */
    statPaths: request<[agentId: string, paths: string[]], ChatFileInfo[]>(IPC.CHAT.STAT_PATHS, 2),
    readFilePreview: request<[agentId: string, filePath: string], ChatFilePreview>(IPC.CHAT.READ_FILE_PREVIEW, 2),
    /** 'open' resolves the file to its project for the Files view; 'reveal' shows it in the file manager. */
    fileAction: request<[agentId: string, filePath: string, action: 'open' | 'reveal'], ResolvedProtocolAction | null>(IPC.CHAT.FILE_ACTION, 3),
    /** A Markdown link in the agent's text: a file to show here, or a folder (or unshowable file) main revealed. */
    openLink: (agentId: string, href: string): Promise<{ kind: 'file'; path: string } | { kind: 'revealed' }> =>
      ipcRenderer.invoke(IPC.CHAT.FILE_ACTION, agentId, href, 'link'),
    /** A local image from agent markdown: main checks the path and stores it, answering with a media reference or why not. */
    importLocalImage: request<[agentId: string, src: string], ChatLocalImageResult>(IPC.CHAT.IMPORT_LOCAL_IMAGE, 2),
    interrupt: request<[agentId: string], void>(IPC.CHAT.INTERRUPT, 1),
    /** Drop queued messages (all when `messageIds` is omitted); resolves with the ids main removed. */
    removeQueued: request<[agentId: string, messageIds?: string[]], string[]>(IPC.CHAT.REMOVE_QUEUED, 2),
    respondPermission: (agentId: string, requestId: string, optionId: string, extras?: PermissionResponseExtras, expectedSessionId?: string, expectedRunId?: string): Promise<void | { status: 'rejected'; reason: 'session_changed' | 'run_changed'; message: string }> =>
      expectedRunId !== undefined ? ipcRenderer.invoke(IPC.CHAT.RESPOND_PERMISSION, agentId, requestId, optionId, extras, expectedSessionId, expectedRunId)
        : expectedSessionId === undefined ? ipcRenderer.invoke(IPC.CHAT.RESPOND_PERMISSION, agentId, requestId, optionId, extras)
        : ipcRenderer.invoke(IPC.CHAT.RESPOND_PERMISSION, agentId, requestId, optionId, extras, expectedSessionId),
    answerQuestion: (agentId: string, requestId: string, answers: ChatQuestionAnswers, expectedSessionId?: string, expectedRunId?: string): Promise<void | { status: 'rejected'; reason: 'session_changed' | 'run_changed'; message: string }> =>
      expectedRunId !== undefined ? ipcRenderer.invoke(IPC.CHAT.ANSWER_QUESTION, agentId, requestId, answers, expectedSessionId, expectedRunId)
        : expectedSessionId === undefined ? ipcRenderer.invoke(IPC.CHAT.ANSWER_QUESTION, agentId, requestId, answers)
        : ipcRenderer.invoke(IPC.CHAT.ANSWER_QUESTION, agentId, requestId, answers, expectedSessionId),
    setLevel: (agentId: string, level: PermissionLevel, expectedSessionId?: string): Promise<void> =>
      expectedSessionId === undefined ? ipcRenderer.invoke(IPC.CHAT.SET_LEVEL, agentId, level)
        : ipcRenderer.invoke(IPC.CHAT.SET_LEVEL, agentId, level, expectedSessionId),
    setModel: request<[agentId: string, modelId: string, effort?: string | null], void>(IPC.CHAT.SET_MODEL, 3),
    /** Effort alone, for an agent that offers no model choice. */
    setEffort: request<[agentId: string, effort: string | null], void>(IPC.CHAT.SET_EFFORT, 2),
    /** Explicit local-user check only: no session, wake or settings change. */
    retryHandshake: request<[projectPath: string, agentId: string], import('../shared/chat').ChatHandshakeRetryResult>(
      IPC.CHAT.RETRY_HANDSHAKE, 2),
    getRuntimeSettings: request<[], ChatRuntimeSettings>(IPC.CHAT.GET_RUNTIME_SETTINGS, 0),
    saveRuntimeSettings: request<[settings: ChatRuntimeSettings], void>(IPC.CHAT.SAVE_RUNTIME_SETTINGS, 1),
    /** `query` (project path, starting) lets a waking agent answer with the runtime it is starting into. */
    getPendingAsks: request<[agentId: string], import('../shared/chat').ChatPendingAsksSnapshot | undefined>(IPC.CHAT.GET_PENDING_ASKS, 1),
    getAgentRuntime: request<[agentId: string, provider?: string, query?: { projectPath?: string; starting?: boolean }], ChatAgentRuntimeInfo>(
      IPC.CHAT.GET_AGENT_RUNTIME, 3),
    listCheckpoints: request<[agentId: string], CheckpointTurn[]>(IPC.CHAT.LIST_CHECKPOINTS, 1),
    getChanges: request<[agentId: string, scope: { turnId: string } | { sessionId: string }, filePath?: string], ChangesResult>(
      IPC.CHAT.GET_CHANGES, 3),
    revertTurn: request<[agentId: string, turnId: string, force?: boolean], RevertResult>(IPC.CHAT.REVERT_TURN, 3),
    undoRevert: request<[agentId: string, turnId: string], RevertResult>(IPC.CHAT.UNDO_REVERT, 2),
    /** An agent didn't get the chat it asked for: it fell back to another driver or the terminal. */
    onRuntimeNotice: subscription<[agentId: string, notice: { level: 'info' | 'warn'; code: string; message: string }]>(IPC.CHAT.RUNTIME_NOTICE),
    onEvent: (callback: (event: ChatEvent) => void) =>
      subscription<[payload: ChatEvent | ChatEvent[]]>(IPC.CHAT.EVENT)((payload) => {
        if (Array.isArray(payload)) {
          for (const event of payload) callback(event);
        } else {
          callback(payload);
        }
      }),
    onEventBatch: (callback: (events: ChatEvent[]) => void) =>
      subscription<[payload: ChatEvent | ChatEvent[]]>(IPC.CHAT.EVENT)((payload) => {
        callback(Array.isArray(payload) ? payload : [payload]);
      }),
  },
};
