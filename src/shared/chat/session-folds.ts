/**
 * What a chat page needs from a whole session, folded one event at a time
 * (#4449): the requests still pending, the composer's controls state and the
 * latest slash commands. `pendingInteractions` and `chatControls` fold an
 * event list through these same functions, and a ranged transcript read keeps
 * the fold up to date from appended lines, so both give the same answer.
 */
import type { ContextLimits } from '../context-window';
import type { ChatEvent, ChatEventType, ChatModelOption } from './events';
import type { PermissionLevel } from './capabilities';
import type { AgentRuntime } from './runtime';

type PermissionRequest = Extract<ChatEvent, { type: 'permission_request' }>;
type Question = Extract<ChatEvent, { type: 'question' }>;
type CommandsAvailable = Extract<ChatEvent, { type: 'commands_available' }>;

/** Requests asked and not yet answered, in the order first asked. */
export interface PendingFold {
  permissions: Map<string, PermissionRequest>;
  questions: Map<string, Question>;
}

export function pendingFold(): PendingFold {
  return { permissions: new Map(), questions: new Map() };
}

export function foldPending(fold: PendingFold, event: ChatEvent): void {
  if (event.type === 'permission_request') fold.permissions.set(event.data.requestId, event);
  if (event.type === 'permission_resolved') fold.permissions.delete(event.data.requestId);
  if (event.type === 'question') fold.questions.set(event.data.requestId, event);
  if (event.type === 'question_resolved') fold.questions.delete(event.data.requestId);
  if (event.type === 'session_ended') { fold.permissions.clear(); fold.questions.clear(); }
}

export function pendingOf(fold: PendingFold): { pendingPermissions: PermissionRequest[]; pendingQuestions: Question[] } {
  return { pendingPermissions: [...fold.permissions.values()], pendingQuestions: [...fold.questions.values()] };
}

/** The level, model and effort state, folded the way the desktop chat store folds it (#2462). */
export interface ControlsFold {
  model: string | null;
  startModel: string | null;
  modelUnknown: boolean;
  effort: string | null;
  effortIsDefault: boolean;
  effortReported: boolean;
  level: PermissionLevel | null;
  models: ChatModelOption[];
  efforts: string[];
  levelNames: Partial<Record<PermissionLevel, string>>;
  limits: ContextLimits | null;
  usageContext: { size: number; window?: 'input' | 'total' } | null;
}

export function controlsFold(): ControlsFold {
  return {
    model: null, startModel: null, modelUnknown: false, effort: null, effortIsDefault: false, effortReported: false,
    level: null, models: [], efforts: [], levelNames: {}, limits: null, usageContext: null,
  };
}

/** Replaces fields, never mutates the arrays or objects it took from events, so a shallow copy is a full copy. */
export function foldControls(f: ControlsFold, event: ChatEvent): void {
  if (event.type === 'session_started') {
    f.startModel = event.data.model ?? null;
    f.model = event.data.model ?? f.model; f.modelUnknown = false; f.level = event.data.level ?? f.level;
    f.models = []; f.efforts = []; f.levelNames = {}; f.limits = null; f.usageContext = null;
  } else if (event.type === 'session_info') {
    const d = event.data;
    f.startModel = f.startModel ?? d.model ?? null;
    if (d.model !== undefined) { f.model = d.model; f.modelUnknown = d.model === null; }
    f.models = d.models ?? f.models; f.efforts = d.efforts ?? f.efforts; f.levelNames = d.levelNames ?? f.levelNames;
    // The CLI's handshake level (#4357); older transcripts sent it on a second session_started.
    f.level = d.level ?? f.level;
    // A reported effort is a chosen one; null leaves whether it's the default as it was (as the chat store does).
    if (d.effort !== undefined) { f.effort = d.effort; if (d.effort !== null) f.effortIsDefault = false; f.effortReported = true; }
    f.limits = d.contextLimits ?? f.limits;
  } else if (event.type === 'usage' && event.data.context) {
    f.usageContext = event.data.context;
  } else if (event.type === 'model_changed') {
    f.model = event.data.modelId; f.startModel = f.startModel ?? event.data.modelId; f.modelUnknown = false;
    f.effort = event.data.effort ?? null; f.effortIsDefault = event.data.effortIsDefault === true; f.effortReported = true;
  } else if (event.type === 'mode_changed') f.level = event.data.level;
}

/** All three, for a ranged read that folds a whole session without keeping its events. */
export interface ChatSessionFold {
  pending: PendingFold;
  controls: ControlsFold;
  /** The last `commands_available`, as `latestSlashCommands` finds it. */
  commands: CommandsAvailable | undefined;
}

/** Every event type a fold reads. Any other event leaves it as it was. */
export const SESSION_FOLD_TYPES: ReadonlySet<ChatEventType> = new Set<ChatEventType>([
  'permission_request', 'permission_resolved', 'question', 'question_resolved', 'session_ended',
  'session_started', 'session_info', 'usage', 'model_changed', 'mode_changed', 'commands_available',
]);

export function chatSessionFold(): ChatSessionFold {
  return { pending: pendingFold(), controls: controlsFold(), commands: undefined };
}

export function foldChatSession(fold: ChatSessionFold, event: ChatEvent): void {
  foldPending(fold.pending, event);
  foldControls(fold.controls, event);
  if (event.type === 'commands_available') fold.commands = event;
}

export function chatSessionFoldOf(events: readonly ChatEvent[]): ChatSessionFold {
  const fold = chatSessionFold();
  for (const event of events) foldChatSession(fold, event);
  return fold;
}

/** The current session folded: from a chat runtime's own scan where it keeps one, else from its events. */
export async function readRuntimeSessionFold(runtime: Pick<AgentRuntime, 'readTranscript' | 'readSessionFold'>): Promise<ChatSessionFold> {
  return runtime.readSessionFold ? runtime.readSessionFold() : chatSessionFoldOf((await runtime.readTranscript()).events ?? []);
}

export function cloneChatSessionFold(fold: ChatSessionFold): ChatSessionFold {
  return {
    pending: { permissions: new Map(fold.pending.permissions), questions: new Map(fold.pending.questions) },
    controls: { ...fold.controls },
    commands: fold.commands,
  };
}
