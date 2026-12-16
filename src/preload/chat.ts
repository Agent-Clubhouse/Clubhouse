import { addressFromNamespacedId } from '../shared/agent-address';
import { ipcRenderer, webUtils } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { CheckpointTurn, ChangesResult, RevertResult } from '../shared/chat-checkpoints';
import type { ChatAgentRuntimeInfo, ChatEvent, ChatQuestionAnswers, ChatRuntimeSettings, MessageDelivery, PermissionLevel, PermissionResponseExtras, RuntimeSendResult, StagedChatAttachment } from '../shared/chat';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, isChatImageType, sniffMediaType } from '../shared/chat';
import type { ChatFileInfo, ChatFilePreview, ChatLocalImageResult, ChatSessionSummary } from '../shared/chat';
import type { ResolvedProtocolAction } from '../shared/types';

let nextViewId = 0;
// A one-shot reconciliation hint can arrive after its view has already
// unmounted. Carry just the need for a read to this document's next mount.
const missedRefresh = new Set<string>();

export const chat = {
  chat: {
    mountView: (agentId: string, refresh: () => void, settle: (state: 'ended' | 'sleeping' | 'error') => void) => {
      const id = ++nextViewId;
      let active = true;
      let retired = false;
      const terminal = (_event: Electron.IpcRendererEvent, target: string, state: unknown) => {
        if (active && target === agentId && (state === 'ended' || state === 'sleeping' || state === 'error')) {
          retired = true;
          settle(state);
        }
      };
      ipcRenderer.on(IPC.CHAT.VIEW_TERMINAL, terminal);
      void ipcRenderer.invoke(IPC.CHAT.VIEW_MOUNT, agentId, id, true).then(needsRefresh => {
        if (retired) return;
        if (needsRefresh === true) missedRefresh.add(agentId);
        if (active && missedRefresh.delete(agentId)) refresh();
      }, () => { /* telemetry-exempt: a refused binding receives no live installation output. */ });
      return () => {
        active = false;
        ipcRenderer.removeListener(IPC.CHAT.VIEW_TERMINAL, terminal);
        void ipcRenderer.invoke(IPC.CHAT.VIEW_MOUNT, agentId, id, false)
          .catch(() => { /* telemetry-exempt: leaving the document also retires its bindings. */ });
      };
    },
    readTranscript: (agentId: string, tail?: number, sessionId?: string): Promise<ChatEvent[]> =>
      ipcRenderer.invoke(IPC.CHAT.READ_TRANSCRIPT, agentId, tail, sessionId),
    listSessions: (agentId: string): Promise<ChatSessionSummary[]> =>
      ipcRenderer.invoke(IPC.CHAT.LIST_SESSIONS, agentId),
    /** `attachmentIds` come from stageAttachment. */
    sendMessage: (agentId: string, text: string, delivery?: 'auto' | MessageDelivery, attachmentIds?: string[]): Promise<RuntimeSendResult> =>
      ipcRenderer.invoke(IPC.CHAT.SEND_MESSAGE, agentId, text, delivery, attachmentIds),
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
        try { diskPath = webUtils.getPathForFile(file); } catch { diskPath = ''; }
        const pasted = !diskPath;
        if (pasted) {
          if (opts?.imagesAllowed === false) throw new Error("This agent's chat can't take pasted images");
          if (!file.size) throw new Error('The pasted image is empty');
          if (file.size > CHAT_IMAGE_MAX_BYTES) throw new Error('Pasted images must be 3.75 MB or smaller');
        } else if (file.size > CHAT_FILE_MAX_BYTES) {
          throw new Error('Files must be 20 MB or smaller');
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
      if (file.size > CHAT_IMAGE_MAX_BYTES) throw new Error('Pasted images must be 3.75 MB or smaller');
      return ipcRenderer.invoke(IPC.CHAT.STAGE_ATTACHMENT, agentId, {
        data: new Uint8Array(await file.arrayBuffer()),
        name: file.name,
        ...(opts?.imagesAllowed !== undefined ? { imagesAllowed: opts.imagesAllowed } : {}),
      });
    },
    /** Rich chat content: a stored image by its media reference (never a path). */
    readMedia: (agentId: string, mediaRef: string): Promise<{ mimeType: string; data: Uint8Array }> =>
      ipcRenderer.invoke(IPC.CHAT.READ_MEDIA, agentId, mediaRef),
    mediaAction: (agentId: string, mediaRef: string, action: 'copy' | 'reveal'): Promise<void> =>
      ipcRenderer.invoke(IPC.CHAT.MEDIA_ACTION, agentId, mediaRef, action),
    /** Load a remote image the user clicked; main checks the host and sniffs the bytes. */
    fetchRemoteImage: (url: string): Promise<{ mimeType: string; data: Uint8Array }> =>
      ipcRenderer.invoke(IPC.CHAT.FETCH_REMOTE_IMAGE, url),
    /** File chips: which of these paths from the agent's text are files in its folders. */
    statPaths: (agentId: string, paths: string[]): Promise<ChatFileInfo[]> =>
      ipcRenderer.invoke(IPC.CHAT.STAT_PATHS, agentId, paths),
    readFilePreview: (agentId: string, filePath: string): Promise<ChatFilePreview> =>
      ipcRenderer.invoke(IPC.CHAT.READ_FILE_PREVIEW, agentId, filePath),
    /** 'open' resolves the file to its project for the Files view; 'reveal' shows it in the file manager. */
    fileAction: (agentId: string, filePath: string, action: 'open' | 'reveal'): Promise<ResolvedProtocolAction | null> =>
      ipcRenderer.invoke(IPC.CHAT.FILE_ACTION, agentId, filePath, action),
    /** A Markdown link in the agent's text: a file to show here, or a folder (or unshowable file) main revealed. */
    openLink: (agentId: string, href: string): Promise<{ kind: 'file'; path: string } | { kind: 'revealed' }> =>
      ipcRenderer.invoke(IPC.CHAT.FILE_ACTION, agentId, href, 'link'),
    /** A local image from agent markdown: main checks the path and stores it, answering with a media reference or why not. */
    importLocalImage: (agentId: string, src: string): Promise<ChatLocalImageResult> =>
      ipcRenderer.invoke(IPC.CHAT.IMPORT_LOCAL_IMAGE, agentId, src),
    interrupt: (agentId: string): Promise<void> =>
      ipcRenderer.invoke(IPC.CHAT.INTERRUPT, agentId),
    /** Drop queued messages (all when `messageIds` is omitted); resolves with the ids main removed. */
    removeQueued: (agentId: string, messageIds?: string[]): Promise<string[]> =>
      ipcRenderer.invoke(IPC.CHAT.REMOVE_QUEUED, agentId, messageIds),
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
    setModel: (agentId: string, modelId: string, effort?: string | null): Promise<void> =>
      ipcRenderer.invoke(IPC.CHAT.SET_MODEL, agentId, modelId, effort),
    /** Effort alone, for an agent that offers no model choice. */
    setEffort: (agentId: string, effort: string | null): Promise<void> =>
      ipcRenderer.invoke(IPC.CHAT.SET_EFFORT, agentId, effort),
    /** Explicit local-user check only: no session, wake or settings change. */
    retryHandshake: (projectPath: string, agentId: string): Promise<import('../shared/chat').ChatHandshakeRetryResult> =>
      ipcRenderer.invoke(IPC.CHAT.RETRY_HANDSHAKE, projectPath, agentId),
    getRuntimeSettings: (): Promise<ChatRuntimeSettings> =>
      ipcRenderer.invoke(IPC.CHAT.GET_RUNTIME_SETTINGS),
    saveRuntimeSettings: (settings: ChatRuntimeSettings): Promise<void> =>
      ipcRenderer.invoke(IPC.CHAT.SAVE_RUNTIME_SETTINGS, settings),
    /** `query` (project path, starting) lets a waking agent answer with the runtime it is starting into. */
    getPendingAsks: (agentId: string): Promise<import('../shared/chat').ChatPendingAsksSnapshot | undefined> =>
      ipcRenderer.invoke(IPC.CHAT.GET_PENDING_ASKS, agentId),
    getAgentRuntime: (agentId: string, provider?: string, query?: { projectPath?: string; starting?: boolean }): Promise<ChatAgentRuntimeInfo> =>
      ipcRenderer.invoke(IPC.CHAT.GET_AGENT_RUNTIME, agentId, provider, query),
    listCheckpoints: (agentId: string): Promise<CheckpointTurn[]> =>
      ipcRenderer.invoke(IPC.CHAT.LIST_CHECKPOINTS, agentId),
    getChanges: (agentId: string, scope: { turnId: string } | { sessionId: string }, filePath?: string): Promise<ChangesResult> =>
      ipcRenderer.invoke(IPC.CHAT.GET_CHANGES, agentId, scope, filePath),
    revertTurn: (agentId: string, turnId: string, force?: boolean): Promise<RevertResult> =>
      ipcRenderer.invoke(IPC.CHAT.REVERT_TURN, agentId, turnId, force),
    undoRevert: (agentId: string, turnId: string): Promise<RevertResult> =>
      ipcRenderer.invoke(IPC.CHAT.UNDO_REVERT, agentId, turnId),
    /** An agent didn't get the chat it asked for: it fell back to another driver or the terminal. */
    onRuntimeNotice: (callback: (agentId: string, notice: { level: 'info' | 'warn'; code: string; message: string }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, agentId: string, notice: { level: 'info' | 'warn'; code: string; message: string }) =>
        callback(agentId, notice);
      ipcRenderer.on(IPC.CHAT.RUNTIME_NOTICE, listener);
      return () => { ipcRenderer.removeListener(IPC.CHAT.RUNTIME_NOTICE, listener); };
    },
    onEvent: (callback: (event: ChatEvent) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, chatEvent: ChatEvent) => callback(chatEvent);
      ipcRenderer.on(IPC.CHAT.EVENT, listener);
      return () => { ipcRenderer.removeListener(IPC.CHAT.EVENT, listener); };
    },
  },
};
