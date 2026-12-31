/** What a chat runtime keeps about each message it holds and each driver session it uses. */
import type { FederatedRequest } from '../../../shared/dispatcher-federation-requests';
import type {
  ChatSendReceipt,
  ChatTurnInputReceipt,
  ContentBlock,
  MessageDelivery,
  MessageSource,
  RuntimeActionQueue,
  RuntimeSendOptions,
  TurnInput,
} from '../../../shared/chat';
import type { ChatTraceContext } from '../../telemetry/chat-trace-context';
import type { prepareFederationInput } from '../dispatcher-federation-context';
import { deferred, type Deferred } from '../timing';
import type { VoiceCallContext } from './voice-call-transcript';

/** One message of a held item. `checks` are what its sender asks to be checked again right before it goes out. */
export interface QueuedPart {
  messageId: string;
  source: MessageSource;
  content: ContentBlock[];
  checks: Array<() => void>;
  inputs: FederatedRequest[];
  taskId?: string;
  actionQueue?: RuntimeActionQueue;
  onReceipt?: RuntimeSendOptions['onReceipt'];
}

/**
 * A message held for the next turn (client-side queue). Consecutive MCP
 * messages share one item (#2414): `messageId` and `actionQueue` are the first
 * one's, and `parts` holds each message, in order.
 */
export interface QueuedMessage {
  restartQueue?: true;
  releaseChecks?: true;
  trace?: ChatTraceContext;
  messageId: string;
  source: MessageSource;
  queuedAt: number;
  parts: QueuedPart[];
  /** The system prompt, for a driver that can't pass it natively, sent ahead of the first message. */
  preamble: ContentBlock[];
  /** Voice call transcript lines sent as context ahead of this message (voice-call-transcript.ts). Never displayed. */
  voiceContext?: VoiceCallContext[];
  actionQueue?: RuntimeActionQueue;
  expiresAt?: number;
  /** The attempt it is dispatched as: the caller's, or one the runtime assigns at dispatch. */
  attemptId?: string;
}

export type QueueDropReason = 'removed' | 'clearContext' | 'session_close' | 'replace' | 'send_failed' | 'expired' | 'latest_only';

export type SendOutcome = { ok: true; delivery: MessageDelivery } | { ok: false; error: unknown };

/** A native turn start a session reported: its Clubhouse turn, whether the provider started it itself, and whether it ended. */
export interface NativeStart { nativeId: string; turnId: string; system: boolean; ended: boolean }

/** What a send receipt named, read when it arrived: the start seen for it, if any, and whether it may have been forgotten. */
export interface ReceiptStart { turn: ChatSendReceipt['nativeTurn']; start?: NativeStart; forgotten: boolean }

/** The inputs a session was given, and what its driver reported each turn consumed. */
export interface InputConsumption {
  inputs: Map<string, { pending?: symbol; input: TurnInput; federation: NonNullable<ReturnType<typeof prepareFederationInput>>['receipt'][]; turnId?: string; provisionalTurnId?: string; futureQueued?: boolean; possibleTurnId?: string; possibleTurnEnded?: true }>;
  receipts: Map<string, ChatTurnInputReceipt>;
  lostUnresolved: boolean;
  contradictions: Set<string>;
}

/** What the runtime keeps about one driver session. */
export interface SessionRecord {
  /** Which open of this runtime it is, 0 before that. Settlement correlation only, never a deduplication key. */
  generation: number;
  /** This runtime let go of it: no queued item is dispatched to it, and input to it is held. */
  retired: boolean;
  /** Resolves once it is retired, so a drain stops waiting on its send. */
  terminal: Deferred;
  /** A pump is still reading its events. */
  pumping: boolean;
  /** A terminal driver event can precede the end of its event stream. */
  terminalReported?: true;
  /** A failed close kept it after its pump had exited: nothing can show it is live. */
  unobserved: boolean;
  /** Restart stopped it and ends the runtime itself. */
  stoppedForRestart: boolean;
  /** Native receipts can share a turn. Ownership is local to one driver session. */
  submissions: {
    inFlight: number;
    active?: string;
    /** The latest native start, while its turn runs. */
    current?: NativeStart;
    /** Starts seen while a receipt was out, the latest few: what a receipt can name. */
    observed: Map<string, NativeStart>;
    /** An older start was forgotten: a receipt naming no remembered start may name it. */
    overflowed: boolean;
    pending: Map<symbol, string>;
  };
  accepted: { inputs: Map<string, { taskIds: string[]; turnId?: string; pending?: symbol; waitTurnId?: string }>; ended: Set<string>; progress: Map<symbol, string> };
  /** Only for a driver that reports what its turns consume. */
  consumption?: InputConsumption;
  /**
   * Its uncertain dispatches and what is known of each since. Only a native
   * turn the provider named for that attempt, seen to start and end, resolves
   * one; nothing else (a generic, system or other turn, an expiry, a late
   * failure) does. One that may still show up as provider work keeps the
   * session from reading as idle; none holds input (option A).
   */
  uncertain: Map<QueuedMessage, UncertainAttempt>;
  /**
   * Held by its queued dispatch in progress, from its first step until it
   * returns (runAgentWork only counts work). An old session's dispatch still
   * winding down never holds back its replacement's queue.
   */
  drainClaimed: boolean;
  /** Resolves when its latest queued dispatch has returned. */
  drainDone?: Promise<void>;
  /** That dispatch is sending an item: the turn it starts hasn't begun yet. */
  sendingQueued: boolean;
}

export function newSessionRecord(): SessionRecord {
  return {
    generation: 0, retired: false, terminal: deferred(), pumping: false, unobserved: false, stoppedForRestart: false,
    submissions: { inFlight: 0, observed: new Map(), overflowed: false, pending: new Map() },
    accepted: { inputs: new Map(), ended: new Set(), progress: new Map() },
    uncertain: new Map(), drainClaimed: false, sendingQueued: false,
  };
}

/** What is known of an uncertain dispatch since its session went away or its send failed (#5187). */
export interface UncertainAttempt {
  state: 'outstanding' | 'unresolvable' | 'accepted' | 'started' | 'resolved';
  nativeTurnId?: string;
  turnId?: string;
}

export function queuedPart(messageId: string, content: ContentBlock[], opts: RuntimeSendOptions, inputs: readonly FederatedRequest[]): QueuedPart {
  const { source, beforeInput, stillAllowed, taskId, actionQueue } = opts;
  return {
    messageId, source, content, taskId,
    checks: [...(beforeInput ? [beforeInput] : []), ...(stillAllowed ? [stillAllowed] : [])],
    inputs: [...structuredClone(inputs)],
    actionQueue: actionQueue && { ...actionQueue },
    ...(opts.onReceipt && { onReceipt: opts.onReceipt }),
  };
}

export function taskIdsOf(item: QueuedMessage): string[] {
  return item.parts.flatMap(part => part.taskId ? [part.taskId] : []);
}
