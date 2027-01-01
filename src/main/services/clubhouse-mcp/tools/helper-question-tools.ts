import { PendingChatRequestError } from '../../../../shared/chat';
/**
 * Helper questions (#2366): a helper's question goes to the agent in charge of
 * it, never straight to the person.
 *
 * routeHelperQuestion is offered every question a chat agent asks (Claude
 * AskUserQuestion, Codex requestUserInput) before the user sees it. For a
 * helper, it sends the owner (whoever started the helper, resolveHelperOwner)
 * the question, its options and a request id, and the helper stays blocked:
 *
 * - A running owner gets it now. An asleep owner gets it on its next wake:
 *   it waits in the owner inbox, which survives a restart. The Dispatcher is
 *   woken for it; no other owner is.
 * - An owner that is gone, or can't use Clubhouse tools, passes it to its own
 *   owner, and from the top of the chain to the Dispatcher. The same happens
 *   to a question already sent when its owner exits or loses Clubhouse tools.
 * - Only when there is nobody (the Dispatcher is off), or it can't be sent to
 *   a running owner (its terminal waits for an answer, say), does it stay with
 *   the person, in the helper's chat.
 *
 * The owner answers with answer_helper_question, or decides the person should
 * answer with `escalate`: the question then shows in the helper's chat as the
 * person's, and the Dispatcher's chat tells them (a needs_user report), never
 * as a Needs you row for the helper. The person can still answer a routed
 * question in the helper's chat; whichever answer comes first wins. Terminal
 * agents answer in their terminal and are never routed. The routed questions
 * are kept in the owner inbox, so a restart doesn't lose them.
 */

import { randomUUID } from 'crypto';
import type * as toolRegistry from '../tool-registry';
import { holdsGrant } from '../grant-check';
import { mcpCallAccess } from '../mcp-call-gate';
import { onOrchestrationGateChange } from '../orchestration-gate';
import type { McpToolResult } from '../types';
import { getDurableConfig } from '../../agent-config-queries';
import { agentRegistry } from '../../agent-registry';
import { getAgentRuntime } from '../../agent-runtime/registry';
import { mayHaveLanded } from '../../agent-runtime/terminal-input-guard';
import { deliverToAgent } from '../../deliver-to-agent';
import { logFailure } from '../../log-failure';
import { appLog } from '../../log-service';
import type { ChatEventDataMap, ChatQuestion, ChatQuestionAnswers } from '../../../../shared/chat';
import { McpArgError, optionalString } from './validation';
import { flushHelperUpdates } from './helper-delivery';
import { formatQuestionLines } from '../../agent-runtime/pending-interaction-summary';
import {
  deliverToOwner, keepForOwner, resolveFrom, resolveHelperOwner, setQueuedQuestionLifecycle,
  type HelperOwner, type QueuedQuestionLifecycle,
} from '../../helper-ownership/owner-delivery';
import {
  deleteRoutedQuestion, getRoutedQuestion, inboxNow, listRoutedQuestions, pendingForOwner, putRoutedQuestion, removePending,
  type RoutedQuestionRecord,
} from '../../helper-ownership/owner-inbox';
import { isDispatcherCoordinatorId as isDispatcherAgentId } from '../dispatcher-gate';
import { isDispatcherEnabled } from '../../dispatcher/dispatcher-settings';
import { guardedAnswer } from '../guarded-answer';
import { textResult } from '../tool-result';
import { objectSchema } from '../input-schema';

type QuestionData = ChatEventDataMap['question'];
type QuestionRoute = NonNullable<QuestionData['routedTo']>;

/** Owners whose exit is watched, so their helpers' open questions go up their chain if they stop. */
const watchedParents = new Map<string, () => void>();

/** A refusal meant for the caller, as is. */
class QuestionToolError extends Error {}

// ── Routing ──────────────────────────────────────────────────────────────

function quote(text: string): string {
  return JSON.stringify(text);
}

/** The message an owner gets for a helper's question. */
export function formatHelperQuestion(helper: { id: string; name: string }, id: string, questions: ChatQuestion[]): string {
  return [
    `[QUESTION FROM HELPER:${helper.name} (${helper.id})] ${helper.name} is waiting for your answer. ` +
      `Answer with answer_helper_question, requestId ${quote(id)}. If the user should decide, call it with escalate: true instead.`,
    ...formatQuestionLines(questions),
  ].join('\n');
}

/** A routed question as an owner's delivery. */
function questionDelivery(record: RoutedQuestionRecord) {
  const { id: questionId, helperId, helperName, questions } = record;
  return {
    kind: 'question' as const,
    text: formatHelperQuestion({ id: helperId, name: helperName }, questionId, questions),
    routed: [{ sender: { agentId: helperId, name: helperName }, text: formatQuestionLines(questions).join('\n') }],
    helperId, helperName, questionId,
  };
}

type SendOutcome = 'sent' | 'queued' | 'stopping';

/**
 * Send a routed question to its owner: a running owner now (after the
 * updates still in its delivery window), the Dispatcher woken, anyone else
 * kept for its next wake.
 */
async function sendQuestion(record: RoutedQuestionRecord, owner: HelperOwner): Promise<SendOutcome> {
  const delivery = questionDelivery(record);
  const runtime = getAgentRuntime(owner.ownerId);
  if (!isDispatcherAgentId(owner.ownerId) && runtime?.isRunning()) {
    // Updates still in the delivery window go first, so the question arrives after them, at once.
    const outcome = await deliverToAgent(runtime, delivery.text, {
      asleep: 'refuse', busy: 'send',
      beforeSend: () => flushHelperUpdates(owner.ownerId),
      options: { source: 'mcp', taskId: `helper_question_${record.id}`, routed: delivery.routed },
    });
    if (outcome.outcome === 'stopping' || outcome.outcome === 'refused') return 'stopping';
    watchParent(owner.ownerId, runtime);
    return 'sent';
  }
  const outcome = await deliverToOwner(owner.ownerId, delivery);
  return outcome === 'delivered' ? 'sent' : 'queued';
}

/**
 * Send a helper's question to the agent in charge of it. Returns that agent,
 * or null when nobody can take it (the Dispatcher is off) and the person
 * should be asked in the helper's chat. Never throws.
 */
export async function routeHelperQuestion(helperId: string, question: QuestionData): Promise<QuestionRoute | null> {
  pruneRouted();
  try {
    const projectPath = agentRegistry.get(helperId)?.projectPath;
    if (!projectPath) return null;
    const helper = await getDurableConfig(projectPath, helperId);
    if (!helper?.parentAgentId) return null;
    const skip = new Set<string>();
    for (let attempt = 0; attempt < 4; attempt++) {
      const owner = await resolveFrom(projectPath, helper, skip);
      if (!owner) return null;
      const record: RoutedQuestionRecord = {
        id: `hq_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        helperId, helperName: helper.name, ownerId: owner.ownerId,
        requestId: question.requestId, questions: question.questions, at: inboxNow(),
      };
      putRoutedQuestion(record);
      const outcome = await sendQuestion(record, owner);
      if (outcome === 'stopping') {
        // The owner is exiting: the next one up takes it.
        deleteRoutedQuestion(record.id);
        skip.add(owner.ownerId);
        continue;
      }
      appLog('core:mcp', 'info', 'Helper question sent to its owner', {
        meta: { helperId, ownerId: owner.ownerId, questionId: record.id, questions: question.questions.length, outcome, ...(owner.fallback && { fallback: owner.fallback }) },
      });
      return { agentId: owner.ownerId, name: owner.ownerName };
    }
    return null;
  } catch (err) {
    // telemetry-exempt: logged; the question stays in the helper's chat
    logFailure('core:mcp', 'Could not send a helper question to its owner', err, { helperId });
    return null;
  }
}

/** When an owner stops, its helpers' open questions go to the next owner up. */
function watchParent(parentId: string, runtime: { onExit(listener: () => void): () => void }): void {
  if (watchedParents.has(parentId)) return;
  const unsubscribe = runtime.onExit(() => {
    watchedParents.get(parentId)?.();
    watchedParents.delete(parentId);
    void passQuestionsUp(parentId, 'stopped before answering');
  });
  watchedParents.set(parentId, unsubscribe);
}

/**
 * Give an owner's open helper questions to the next owner up its chain (the
 * Dispatcher at the top). Only when there is nobody does a question go to
 * the person, in the helper's chat.
 */
async function passQuestionsUp(ownerId: string, why: string): Promise<void> {
  for (const entry of listRoutedQuestions()) {
    if (entry.ownerId !== ownerId) continue;
    try {
      const helperRuntime = getAgentRuntime(entry.helperId);
      if (!helperRuntime?.isRunning() || helperRuntime.hasPendingQuestion?.(entry.requestId) === false) {
        deleteRoutedQuestion(entry.id);
        continue;
      }
      // As routeHelperQuestion: an owner that is stopping is skipped for the next one up.
      const skip = new Set([ownerId]);
      let taken = false;
      for (let attempt = 0; attempt < 4 && !taken; attempt++) {
        const next = await resolveHelperOwner(entry.helperId, skip);
        if (!next) break;
        const moved = { ...entry, ownerId: next.ownerId };
        putRoutedQuestion(moved);
        const outcome = await sendQuestion(moved, next).catch((err: unknown): SendOutcome => {
          // telemetry-exempt: logged; the question is that owner's now, so it waits for it
          logFailure('core:mcp', 'Could not send a helper question to the next owner up; keeping it for them', err, { helperId: entry.helperId, to: next.ownerId });
          keepForOwner(next.ownerId, questionDelivery(moved), mayHaveLanded(err));
          return 'queued';
        });
        appLog('core:mcp', 'info', 'Helper question passed to the next owner up', {
          meta: { helperId: entry.helperId, from: ownerId, to: next.ownerId, questionId: entry.id, outcome },
        });
        if (outcome === 'stopping') skip.add(next.ownerId);
        else taken = true;
      }
      if (!taken) {
        deleteRoutedQuestion(entry.id);
        await helperRuntime.escalateQuestion?.(entry.requestId, `The agent in charge of ${entry.helperName} ${why}, and nobody else can take it, so this question is yours.`);
      }
    } catch (err) {
      // telemetry-exempt: logged; the question stays open in the helper's chat
      logFailure('core:mcp', 'Could not pass a helper question up', err, { helperId: entry.helperId });
    }
  }
}

/** An owner that can't use Clubhouse tools can't answer: its open questions go up now. */
function onParentAccessChanged(parentId: string): void {
  if (mcpCallAccess(parentId, agentRegistry.get(parentId)?.projectPath) === 'open') return;
  void passQuestionsUp(parentId, 'can\'t use Clubhouse tools right now');
}

/**
 * Re-route any open routed questions for a transferred helper from its old
 * managing orchestrator to its new managing orchestrator (#5888). The old
 * manager (and any prior escalated owner) immediately loses answer authority
 * and stale queued inbox copies are removed; the new manager gets the question
 * directly only when running and currently able to answer, otherwise it is
 * queued in its owner inbox. Returns the number of open questions re-routed.
 */
export async function rerouteHelperQuestionsOnTransfer(
  helperId: string,
  oldOwnerId: string,
  newOwner: { ownerId: string; ownerName: string },
): Promise<number> {
  pruneRouted();
  let rerouted = 0;
  const queueForNewOwner = (moved: RoutedQuestionRecord, unconfirmed = false): void => { keepForOwner(newOwner.ownerId, questionDelivery(moved), unconfirmed); };
  const canDeliverDirectlyToNewOwner = (): boolean => {
    if (isDispatcherAgentId(newOwner.ownerId)) return true;
    const ownerRuntime = getAgentRuntime(newOwner.ownerId);
    if (!ownerRuntime?.isRunning()) return false;
    const ownerProject = agentRegistry.get(newOwner.ownerId)?.projectPath;
    if (mcpCallAccess(newOwner.ownerId, ownerProject) !== 'open') return false;
    return holdsGrant(newOwner.ownerId, 'agent.message', { kind: 'agent', relations: ['my_helper'] });
  };
  for (const entry of listRoutedQuestions()) {
    if (entry.helperId !== helperId) continue;
    const helperRuntime = getAgentRuntime(entry.helperId);
    if (helperRuntime?.isRunning() && helperRuntime.hasPendingQuestion?.(entry.requestId) === false) {
      deleteRoutedQuestion(entry.id);
      continue;
    }
    for (const priorOwnerId of new Set([oldOwnerId, entry.ownerId])) {
      const staleInboxIds = pendingForOwner(priorOwnerId)
        .filter((item) => item.questionId === entry.id)
        .map((item) => item.id);
      if (staleInboxIds.length > 0) removePending(staleInboxIds);
    }

    const moved: RoutedQuestionRecord = { ...entry, ownerId: newOwner.ownerId };
    putRoutedQuestion(moved);
    if (!canDeliverDirectlyToNewOwner()) {
      queueForNewOwner(moved);
      rerouted++;
      appLog('core:mcp', 'info', 'Helper question queued for new manager on transfer', {
        meta: { helperId, from: entry.ownerId, to: newOwner.ownerId, questionId: entry.id },
      });
      continue;
    }
    try {
      const outcome = await sendQuestion(moved, newOwner);
      if (outcome === 'stopping') queueForNewOwner(moved);
      rerouted++;
      appLog('core:mcp', 'info', 'Helper question re-routed on transfer', {
        meta: { helperId, from: entry.ownerId, to: newOwner.ownerId, questionId: entry.id, outcome },
      });
    } catch (err) {
      // telemetry-exempt: logged; ownerId is already moved and queued for the new manager
      queueForNewOwner(moved, mayHaveLanded(err));
      rerouted++;
      logFailure('core:mcp', 'Could not immediately deliver transferred helper question; queued for new manager', err, { helperId, to: newOwner.ownerId, questionId: entry.id });
    }
  }
  return rerouted;
}

/**
 * Questions that waited for a sleeping owner join the same lifecycle as ones
 * sent at once (owner-delivery's drain): an owner that wakes unable to answer
 * passes them up, and one that got them is watched, so they go up if it stops.
 */
const queuedQuestionLifecycle: QueuedQuestionLifecycle = {
  passUp: (ownerId, why) => passQuestionsUp(ownerId, why),
  watch(ownerId) {
    if (isDispatcherAgentId(ownerId)) return;
    const runtime = getAgentRuntime(ownerId);
    if (runtime?.isRunning()) watchParent(ownerId, runtime);
  },
};

/** Forget questions answered elsewhere (the person, in the helper's chat). A stopped helper's stay, so its owner still hears. */
function pruneRouted(): void {
  for (const entry of listRoutedQuestions()) {
    const runtime = getAgentRuntime(entry.helperId);
    if (runtime?.isRunning() && runtime.hasPendingQuestion && !runtime.hasPendingQuestion(entry.requestId)) deleteRoutedQuestion(entry.id);
  }
}

// ── Answers ──────────────────────────────────────────────────────────────

function answerValues(value: unknown, label: string): string[] {
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0 || !list.every((v) => typeof v === 'string' && v.trim())) {
    throw new McpArgError(`The answer to ${label} must be text, or a list of text for a pick-several question.`);
  }
  return (list as string[]).map((v) => v.trim());
}

/** One answer, matched to the question's options (by label, case-insensitive) where it can be. */
function answerFor(q: ChatQuestion, index: number, value: unknown): string | string[] {
  const label = `question ${index + 1}`;
  const values = answerValues(value, label);
  if (values.length > 1 && !q.multiSelect) throw new McpArgError(`Question ${index + 1} takes one answer.`);
  const matched = values.map((v) => {
    const lower = v.toLowerCase();
    const option = q.options?.find((o) => o.label.toLowerCase() === lower || o.id.toLowerCase() === lower);
    if (option) return option.id;
    if (q.options?.length && !q.allowFreeText) {
      throw new McpArgError(`${quote(v)} is not an option for ${label}. Pick one of: ${q.options.map((o) => quote(o.label)).join(', ')}.`);
    }
    return v;
  });
  return q.multiSelect ? matched : matched[0];
}

/**
 * The parent's answer as the helper's runtime takes it: answers keyed by
 * question id. `answer` is for a single question; `answers` is keyed by the
 * question's number (1, 2, ...), its id or its header.
 */
export function parseHelperAnswers(questions: ChatQuestion[], args: Record<string, unknown>): ChatQuestionAnswers {
  const out: ChatQuestionAnswers = {};
  if (args.answers !== undefined && args.answers !== null) {
    if (typeof args.answers !== 'object' || Array.isArray(args.answers)) {
      throw new McpArgError('answers must be an object keyed by question number, e.g. {"1": "Yes"}.');
    }
    for (const [key, value] of Object.entries(args.answers as Record<string, unknown>)) {
      const lower = key.trim().toLowerCase();
      const index = questions.findIndex((q, i) =>
        String(i + 1) === lower || q.id.toLowerCase() === lower || q.header?.toLowerCase() === lower);
      if (index === -1) throw new McpArgError(`Unknown question ${quote(key)}. Key answers by question number, 1 to ${questions.length}.`);
      out[questions[index].id] = answerFor(questions[index], index, value);
    }
  } else if (args.answer !== undefined && args.answer !== null) {
    if (questions.length !== 1) {
      throw new McpArgError(`There are ${questions.length} questions. Use answers, keyed by question number, e.g. {"1": "...", "2": "..."}.`);
    }
    out[questions[0].id] = answerFor(questions[0], 0, args.answer);
  } else {
    throw new McpArgError('Give answer (one question) or answers (keyed by question number), or escalate: true.');
  }
  const missing = questions.findIndex((q) => out[q.id] === undefined);
  if (missing !== -1) throw new McpArgError(`Missing an answer for question ${missing + 1}.`);
  return out;
}

async function answerHelperQuestion(agentId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const id = optionalString(args, 'requestId')?.trim();
  if (!id) throw new McpArgError('Missing required argument: requestId');
  const entry = getRoutedQuestion(id);
  if (!entry || entry.ownerId !== agentId) {
    throw new QuestionToolError(`No open helper question ${quote(id)}. It may have been answered already.`);
  }
  const runtime = getAgentRuntime(entry.helperId);
  if (!runtime?.isRunning()) {
    deleteRoutedQuestion(id);
    throw new QuestionToolError(`${entry.helperName} is not running any more, so its question ended. Wake it with wake_helper if it still has work to do.`);
  }
  if (!runtime.hasPendingQuestion?.(entry.requestId)) {
    deleteRoutedQuestion(id);
    throw new QuestionToolError(`${entry.helperName}'s question is no longer open. The user may have answered it.`);
  }

  if (args.escalate === true) {
    const ownerName = (await ownerNameOf(agentId)) ?? 'The agent in charge of it';
    const escalated = await runtime.escalateQuestion?.(entry.requestId, `${ownerName} passed this question to you.`);
    if (!escalated) throw new QuestionToolError(`${entry.helperName}'s question is already with the user.`);
    deleteRoutedQuestion(id);
    const told = await tellPersonThroughDispatcher(entry, ownerName);
    appLog('core:mcp', 'info', 'answer_helper_question: escalated to the user', { meta: { agentId, helperId: entry.helperId, questionId: id, told } });
    return textResult(told
      ? `Passed ${entry.helperName}'s question to the user through the Dispatcher's chat. They answer it in ${entry.helperName}'s chat, and ${entry.helperName} waits for them.`
      : `Passed ${entry.helperName}'s question to the user: it is in ${entry.helperName}'s chat. The Dispatcher is off, so tell them yourself (notify_user) that it is waiting.`);
  }

  // Spoken words, and Clubhouse's own notices such as a remote service's activity, never answer for the person:
  // a turn only they started passes the question on instead.
  if (startedOnlyByVoiceOrNotice(agentId)) {
    throw new QuestionToolError(
      `This turn came from voice or an automatic notice, and neither answers helper questions. Call answer_helper_question with escalate: true so the user answers ${entry.helperName} in Clubhouse.`,
    );
  }

  const answers = parseHelperAnswers(entry.questions, args);
  try { await runtime.answerQuestion(entry.requestId, answers); }
  catch (error) {
    if (error instanceof PendingChatRequestError) {
      deleteRoutedQuestion(id);
      throw new QuestionToolError(`${entry.helperName}'s question was already answered or has ended.`);
    }
    throw error;
  }
  deleteRoutedQuestion(id);
  appLog('core:mcp', 'info', 'answer_helper_question: answered', { meta: { agentId, helperId: entry.helperId, questionId: id } });
  return textResult(`Answered. ${entry.helperName} carries on.`);
}

/**
 * An escalated question reaches the person as a needs_user report in the
 * Dispatcher's chat, not as a Needs you row for the helper. False when the
 * Dispatcher is off or the chat couldn't take it.
 */
async function tellPersonThroughDispatcher(entry: RoutedQuestionRecord, ownerName: string): Promise<boolean> {
  if (!isDispatcherEnabled()) return false;
  // Loaded here: the Dispatcher's service imports agent-system, which reaches this module (chat-spawn).
  const [{ getDispatcherAgentId }, { deliverToChat }] = await Promise.all([
    import('../../dispatcher/dispatcher-service'), import('../../dispatcher/dispatcher-channel'),
  ]);
  const dispatcherId = getDispatcherAgentId();
  if (!dispatcherId) return false;
  const message = [
    `${ownerName} wants you to answer a question from its helper ${entry.helperName}. Answer it in ${entry.helperName}'s chat.`,
    ...formatQuestionLines(entry.questions),
  ].join('\n');
  try {
    const result = await deliverToChat(dispatcherId, { message, from: entry.helperName, kind: 'needs_user' });
    return result.outcome === 'delivered' || result.outcome === 'started';
  } catch (err) {
    // telemetry-exempt: logged; the question is still in the helper's chat for the person
    logFailure('core:mcp', 'Could not report an escalated helper question in the Dispatcher chat', err, { helperId: entry.helperId });
    return false;
  }
}

/** Every message the parent's running turn carries came from voice or from Clubhouse itself. */
function startedOnlyByVoiceOrNotice(agentId: string): boolean {
  const sources = getAgentRuntime(agentId)?.getCurrentTurnSources?.();
  return !!sources && sources.size > 0 && [...sources].every((source) => source === 'voice' || source === 'system');
}

async function ownerNameOf(agentId: string): Promise<string | undefined> {
  const projectPath = agentRegistry.get(agentId)?.projectPath;
  if (!projectPath) return undefined;
  return (await getDurableConfig(projectPath, agentId))?.name;
}

// ── Registration ─────────────────────────────────────────────────────────

let unwatchParentAccess: (() => void) | null = null;

// Chat startup imports the routing functions. Only tool setup needs the registry.
export function registerHelperQuestionTools(registerGlobalTool: typeof toolRegistry.registerGlobalTool): void {
  unwatchParentAccess ??= onOrchestrationGateChange(onParentAccessChanged);
  setQueuedQuestionLifecycle(queuedQuestionLifecycle);
  registerGlobalTool(
    'answer_helper_question',
    {
      description:
        'Answer a question one of your helpers asked. You are in charge of the helpers you start, so their ' +
        'questions come to you as "[QUESTION FROM HELPER:...]" messages with a requestId, and the helper ' +
        'waits until you answer. Give answer for a single question, or answers keyed by question number ' +
        'for several. For an option, give its label; for a pick-several question, a list. If the user ' +
        'should decide, set escalate: true and the question goes to them instead.',
      inputSchema: objectSchema({
        requestId: { type: 'string', description: 'The requestId from the question message.' },
        answer: { type: 'string', description: 'The answer, when there is one question that takes one answer.' },
        answers: {
          type: 'object',
          description:
            'Answers keyed by question number ("1", "2", ...), each text or, for a pick-several question, a list of text.',
        },
        escalate: { type: 'boolean', description: 'Pass the question to the user instead of answering it.' },
      }, ['requestId']),
    },
    (agentId, args) => guardedAnswer('answer_helper_question', agentId, () => answerHelperQuestion(agentId, args), { refusals: [McpArgError, QuestionToolError] }),
    { group: 'orchestration', grant: { actions: ['agent.message'], target: 'my_helpers' } },
  );
}

export function _resetHelperQuestionsForTesting(): void {
  unwatchParentAccess?.();
  unwatchParentAccess = null;
  setQueuedQuestionLifecycle(null);
  for (const entry of listRoutedQuestions()) deleteRoutedQuestion(entry.id);
  for (const unsubscribe of watchedParents.values()) unsubscribe();
  watchedParents.clear();
}
