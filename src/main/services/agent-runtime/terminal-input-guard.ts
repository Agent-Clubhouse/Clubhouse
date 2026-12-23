/**
 * The one rule for text Clubhouse types into a terminal agent by itself: never
 * while the CLI shows its own prompt, where Enter would answer it. What a
 * person types goes straight to pty-manager and is never checked here.
 */
import { terminalPromptState } from '../terminal-prompt-state';
import * as permissionQueue from '../annex-permission-queue';
import { onAppEvent } from '../app-event-bus';
import { isSubmitUnconfirmedError, SubmitUnconfirmedError } from './submit-unconfirmed';

/** Refused before anything was typed, so sending again later can't send it twice. */
export class AgentWaitingError extends Error {
  readonly code = 'agent_waiting_for_answer';
  constructor(readonly agentId: string) {
    super('The agent is waiting for an answer in its terminal, so nothing was sent. Someone needs to answer it there first; then send it again. If the terminal shows no question, submit any message there; this clears when that turn ends.');
    this.name = 'AgentWaitingError';
  }
}

export function isAgentWaitingError(err: unknown): err is AgentWaitingError {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'agent_waiting_for_answer';
}

/**
 * A prompt appeared after typing began, so Enter was not pressed. It counts as
 * an unconfirmed submission: the text may still be in the input box, and
 * sending it again by itself could submit it twice.
 */
export class TypedNotSubmittedError extends SubmitUnconfirmedError {
  constructor(agentId: string) {
    super(agentId);
    this.message = 'The message was not submitted: the agent began waiting for an answer in its terminal while the message was being typed. The text may still be in its input box. Answer the question there and check the input box before sending again.';
    this.name = 'TypedNotSubmittedError';
  }
}

/** Put on anything sent again after `mayHaveLanded`. */
export const MAY_REPEAT = 'This may repeat a message you already have.';

/** A send that failed without telling whether the agent has the text: not confirmed in its terminal, or cut off by a chat Restart. */
export function mayHaveLanded(err: unknown): boolean {
  return isSubmitUnconfirmedError(err) || (err as { code?: unknown } | null)?.code === 'chat_input_outcome_unknown';
}

/** Calls `listener` when a terminal agent no longer waits for an answer: its prompt is over, or its last open request is settled. */
export function onWaitOver(listener: (agentId: string) => void): () => void {
  const tell = (agentId: string) => { if (!waitsForAnswer(agentId)) listener(agentId); };
  const asking = () => new Set(permissionQueue.listPending().filter((request) => !request.chatRequestId).map((request) => request.agentId));
  let asked = asking();
  const offPrompt = terminalPromptState.onAnswered(tell);
  const offQueue = permissionQueue.onChange(() => {
    const before = asked;
    asked = asking();
    for (const agentId of before) {
      if (asked.has(agentId)) continue;
      // After this step: a request nobody answered goes on as the CLI's own prompt.
      void Promise.resolve().then(() => tell(agentId));
    }
  });
  return () => { offPrompt(); offQueue(); };
}

/** Calls `retry` when a terminal agent that was waiting may take text again: its prompt is over, or its turn moved on. */
export function onMayTakeInput(retry: (agentId: string) => void): () => void {
  const offWait = onWaitOver(retry);
  const offTurn = onAppEvent((event) => {
    if ((event.type === 'turn.ended' || event.type === 'turn.started') && event.via === 'hook') retry(event.agentId);
  });
  return () => { offWait(); offTurn(); };
}

/** Whether a terminal agent waits for an answer: its CLI shows a prompt, or a permission request is open. */
export function waitsForAnswer(agentId: string): boolean {
  return terminalPromptState.isWaiting(agentId) || permissionQueue.listPendingForAgent(agentId).length > 0;
}

/**
 * The check to run right before every write of one message, Enter included.
 * It runs `beforeInput` first, then refuses while the agent waits for an answer.
 */
export function guardTerminalInput(agentId: string, beforeInput?: () => void): () => void {
  let typed = false;
  return () => {
    beforeInput?.();
    if (waitsForAnswer(agentId)) throw typed ? new TypedNotSubmittedError(agentId) : new AgentWaitingError(agentId);
    typed = true;
  };
}
