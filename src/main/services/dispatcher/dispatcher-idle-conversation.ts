import * as fsp from 'fs/promises';
import { replaceFile } from '../../util/atomic-file';
import * as fs from 'fs';
import * as path from 'path';
import type { AgentRuntime, ChatEvent } from '../../../shared/chat';
import * as agentConfig from '../agent-config';
import { getAgentRuntime } from '../agent-runtime';
import { isAgentStarting } from '../agent-system';
import { getBaseDirPath } from '../base-dir';
import { hasActiveHelpers } from '../helper-activity';
import { isAnyVoiceCallActive } from '../voice/voice-busy';
import { dispatcherNeedsRestart } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { getDispatcherPath } from './dispatcher-paths';
import { getDispatcherProcessLoss } from './dispatcher-process-exits';
import { getRequests } from './dispatcher-requests';
import { resolveLaunchRuntimePreference } from '../agent-runtime/launch-runtime-preference';
import { hasHeldDurableRestart, isRestartDeclined, RestartDeclined } from './dispatcher-restart-agent';
import { getDispatcherAgentId } from './dispatcher-service';
import { dispatcherRecoveryBudget } from './dispatcher-recovery-budget';

/** A day without work is a useful boundary for the work conversation; the chat is unaffected. */
export const WORK_CONVERSATION_IDLE_MS = 24 * 60 * 60 * 1000;
/** Streaming activity updates the saved clock at most once a minute, and at turn/session end. */
export const IDLE_ACTIVITY_SAVE_MS = 60 * 1000;

interface IdleActivity { agentId: string; at: number }
class QuietRolloverAborted extends RestartDeclined {}

const file = () => path.join(getBaseDirPath(), 'dispatcher-work-activity.json');
let activity: IdleActivity | null | undefined;
let saving = Promise.resolve();
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function readActivity(): IdleActivity | null {
  if (activity !== undefined) return activity;
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as IdleActivity;
    activity = raw && typeof raw.agentId === 'string' && typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw : null;
  } catch {
    // telemetry-exempt: no evidence of inactivity means no automatic rollover
    activity = null;
  }
  return activity;
}
function saveActivity(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = undefined;
  const next = activity;
  if (!next) return;
  saving = saving.then(async () => {
    await fsp.mkdir(path.dirname(file()), { recursive: true });
    await replaceFile(file(), JSON.stringify(next), undefined);
  }).catch(() => {
    // telemetry-exempt: cached activity still prevents premature rollover this run
  });
}

async function isSavedControllerChatMode(agentId: string): Promise<boolean> {
  try {
    const config = await agentConfig.getDurableConfig(getDispatcherPath(), agentId, { forLaunch: true });
    if (!config) return false;
    return resolveLaunchRuntimePreference(config.orchestrator ?? 'claude-code', config.runtimeMode).mode === 'chat';
  } catch {
    // telemetry-exempt: unreadable config keeps existing sleeping conversation without blocking delivery
    return false;
  }
}

/** Called from the existing work-event subscription; nothing reads a transcript. */
export function noteIdleWorkActivity(event: ChatEvent, now = Date.now()): void {
  if (event.agentId !== getDispatcherAgentId()) return;
  if (event.type === 'session_ended') { saveActivity(); return; }
  if (!['user_message', 'turn_started', 'turn_ended', 'agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'subagent', 'permission_request', 'question'].includes(event.type)) return;
  activity = { agentId: event.agentId, at: now };
  if (event.type === 'turn_ended') saveActivity();
  else if (!saveTimer) { saveTimer = setTimeout(saveActivity, IDLE_ACTIVITY_SAVE_MS); saveTimer.unref?.(); }
}

export interface IdleConversationDeps {
  now?: () => number;
  lastActivity?: (agentId: string) => number | undefined;
  runtimeOf?: (agentId: string) => AgentRuntime | undefined;
  hasHelpers?: (agentId: string) => boolean;
  isStarting?: (agentId: string) => boolean;
  voiceCallActive?: () => boolean;
  isChatMode?: (agentId: string) => Promise<boolean>;
  requests?: typeof getRequests;
  /** A live provider needs affirmative quiet evidence; sleeping ones have no model turn. */
  liveQuiet?: () => boolean;
  startFresh?: (assertQuiet: () => void) => Promise<unknown>;
  recoveryAllowed?: () => boolean;
  commitRollover?: (agentId: string, at: number) => Promise<void>;
  assertAdmission?: () => void;
}

/** Before admitting the next delivery. That new request alone may be in `sending`. */
export async function prepareWorkAfterInactivity(agentId: string, incomingTaskId: string, otherDeliveriesQueued: boolean, deps: IdleConversationDeps = {}): Promise<boolean> {
  const rt = (deps.runtimeOf ?? getAgentRuntime)(agentId);
  const at = deps.lastActivity ? deps.lastActivity(agentId) : (() => { const saved = readActivity(); return saved?.agentId === agentId ? saved.at : undefined; })();
  const now = (deps.now ?? Date.now)();
  const allowed = () => (deps.recoveryAllowed ?? (() => !dispatcherRecoveryBudget.blocked() && !dispatcherNeedsRestart(agentId)))();
  if (at === undefined || now - at < WORK_CONVERSATION_IDLE_MS || otherDeliveriesQueued || (deps.isStarting ?? isAgentStarting)(agentId)
    || !allowed()) return false;
  const quiet = () => {
    if (!allowed()) return false;
    const current = (deps.runtimeOf ?? getAgentRuntime)(agentId);
    if ((deps.voiceCallActive ?? isAnyVoiceCallActive)()) return false;
    if ((deps.hasHelpers ?? hasActiveHelpers)(agentId)) return false;
    if ((deps.requests ?? getRequests)().some((request) => (request.status === 'under_way' || request.status === 'waiting_user')
      && !(request.id === incomingTaskId && request.status === 'under_way' && request.turn === 'sending' && !request.recoveryHeld))) return false;
    if (!current) return !getDispatcherProcessLoss(agentId);
    const pending = current.getPendingSnapshot?.();
    // A terminal, an unavailable snapshot or an unknown pending-work result is
    // insufficient evidence to replace a conversation automatically.
    const unstartedReplacement = current !== rt && current.getState() === 'starting' && current.hasReceivedInput?.() === false;
    return current.kind === 'chat' && !!pending && (current.getState() === 'idle' || unstartedReplacement)
      && current.hasPendingWork?.() === false && !current.isSwappingSession?.()
      && !pending.hasActiveTurn && !pending.pendingPermissionIds.length && !pending.pendingQuestionIds.length
      && !pending.queuedMessages.length && pending.inFlightToolCount === 0;
  };
  if (!quiet()) return false;
  if (rt) {
    const liveQuiet = deps.liveQuiet ?? (await import('./dispatcher-work-health')).canRollQuietWorkConversation;
    if (!liveQuiet()) return false;
  } else {
    const chatMode = await (deps.isChatMode ?? isSavedControllerChatMode)(agentId);
    if (!chatMode) return false;
  }
  const assertQuiet = () => {
    deps.assertAdmission?.();
    if (!quiet()) throw new QuietRolloverAborted('New work arrived before the quiet conversation could restart.');
  };
  deps.assertAdmission?.();
  if (!quiet()) return false;
  const next = { agentId, at: now };
  // Save the new boundary first so a failed launch or app relaunch cannot keep
  // renewing the same inactive conversation on every incoming message.
  try {
    if (deps.commitRollover) await deps.commitRollover(agentId, now);
    else {
      const write = saving.then(async () => {
    await fsp.mkdir(path.dirname(file()), { recursive: true });
    await replaceFile(file(), JSON.stringify(next), undefined);
  });
      saving = write.catch(() => {
        // telemetry-exempt: write rejection is handled below by keeping the existing conversation
      });
      await write;
    }
  } catch {
    // telemetry-exempt: keep the existing conversation if the boundary cannot be saved
    return false;
  }
  activity = next;
  deps.assertAdmission?.();
  if (!quiet()) return false;
  try {
    if (deps.startFresh) await deps.startFresh(assertQuiet);
    else {
      const { startDispatcherWorkFresh } = await import('./dispatcher-clear-chat');
      // This call is already inside the delivery admission queue.
      await startDispatcherWorkFresh('inactive', { recoverStoppedWork: true, assertAuthorized: assertQuiet, holdDeliveries: async (_id, run) => run() });
    }
  } catch (err) {
    if ((err instanceof QuietRolloverAborted || isRestartDeclined(err)) && !dispatcherNeedsRestart(agentId) && !hasHeldDurableRestart(agentId)) {
      // telemetry-exempt: benign pre-stop quiet-rollover abort lets normal delivery continue
      return false;
    }
    throw err;
  }
  return true;
}

export async function _resetIdleConversationForTesting(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = undefined; await saving; activity = undefined; saving = Promise.resolve();
}
