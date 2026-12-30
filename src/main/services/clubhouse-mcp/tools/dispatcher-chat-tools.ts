/**
 * The tools that join the Dispatcher's two agents (#3036), over
 * dispatcher-channel:
 *
 * - start_work, in the `dispatcherChat` group: the chat the user talks to hands
 *   a request to the Dispatcher, which acts on it. Its grant is
 *   `agent.message` on itself: one identity, two agents. Each request gets
 *   an id its outcome comes back under (#3237): success, failure, stopped or
 *   no outcome yet. A retry or follow-up names the id.
 * - read_memory, in both groups: reads recorded by dispatcher-memory-reader.
 * - write_memory, in `dispatcher` only: protected, versioned memory writes.
 * - list_abilities, in the `dispatcherChat` group: what the Dispatcher can do,
 *   built from its live grants (#3048), for "What else can you do?".
 * - tell_user, in the `dispatcher` group: the Dispatcher's report to the user.
 *   It says what kind of news it is, whose, and which request it is for, and
 *   the group chat (dispatcher-news) decides when it shows and how it reads.
 *   `done` notes the steps of that request already finished (#3241), so a
 *   retry resumes instead of repeating them.
 *
 * Descriptions speak to the agent as the Dispatcher, so neither agent learns
 * to describe a second one to the user.
 */

import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { appLog } from '../../log-service';
import { deliverToChat, handOffToDispatcher, presentToDispatcherChat, type ChannelResult, type HandOffResult } from '../../dispatcher/dispatcher-channel';
import { MemoryReadError, readDispatcherMemory } from '../../dispatcher/dispatcher-memory-reader';
import { MemoryWasResetError } from '../../dispatcher/dispatcher-memory-gate';
import { writeDispatcherMemory } from '../../dispatcher/dispatcher-memory-writer';
import { optionalString, requireString } from './validation';
import { NEWS_KINDS, isNewsKind, type NewsKind } from '../../dispatcher/dispatcher-triage';
import { readDispatcherAbilities } from '../../dispatcher/dispatcher-teaching';
import { noteRequestDone } from '../../dispatcher/dispatcher-requests';
import { capabilitiesText } from '../../../../shared/dispatcher-teaching';
import { errorText } from '../../../../shared/error-text';
import { guardedAnswer } from '../guarded-answer';
import { jsonResult, textResult } from '../tool-result';
import { enumField, objectSchema, stringField, stringListField } from '../input-schema';

const PRESENT_ARGS = ['present_url', 'present_artifact_id', 'present_artifact_version', 'present_artifact_path', 'present_title'];

/** One request or report: long enough for a plan, short enough to stay a message. */
export const MAX_CHANNEL_TEXT = 8_000;

function readText(args: Record<string, unknown>, key: string): string | McpToolResult {
  const value = requireString(args, key)?.trim();
  if (!value) return textResult(`Missing required argument: ${key}`, true);
  if (value.length > MAX_CHANNEL_TEXT) return textResult(`${key} is too long (${value.length} characters, at most ${MAX_CHANNEL_TEXT}). Keep it to what matters.`, true);
  return value;
}

function failure(result: ChannelResult): McpToolResult | null {
  if (result.outcome === 'delivered' || result.outcome === 'started') return null;
  return textResult(result.error ?? 'It could not be delivered.', true);
}

/** A request id an agent passed: short, or nothing. */
function readRequestId(args: Record<string, unknown>): string | undefined | McpToolResult {
  const id = optionalString(args, 'request_id')?.trim();
  if (!id) return undefined;
  return id.length > 100 ? textResult('request_id is not a request id. Use the one from the hand-off, or leave it out.', true) : id;
}

/** At most this many steps in one tell_user. */
const DONE_MAX = 10;

/** tell_user's `done`: finished steps, one line each, or an error to return. */
function readDone(args: Record<string, unknown>): string[] | McpToolResult {
  if (args.done === undefined) return [];
  const list = typeof args.done === 'string' ? [args.done] : args.done;
  if (!Array.isArray(list) || !list.every((d) => typeof d === 'string')) return textResult('done must be a list of short lines.', true);
  const steps = list.map((d) => d.trim()).filter(Boolean);
  if (steps.length > DONE_MAX) return textResult(`done has ${steps.length} steps; send at most ${DONE_MAX}, the ones that matter for a retry.`, true);
  return steps;
}

/** What start_work tells the chat about the request it went as. */
function underWay(result: HandOffResult): string {
  const id = result.requestId ?? 'it';
  const back = 'Its outcome will come back here as a message from Clubhouse, whether it worked, failed or was stopped.';
  if (result.reuse === 'already') return `Request ${id} is already under way, so it wasn't handed off twice. ${back}`;
  return `Request ${id} is under way${result.reuse === 'again' ? ' again' : ''}. ${back}`;
}

export function registerDispatcherChatTools(): void {
  registerGlobalTool(
    'start_work',
    {
      description:
        'Get something done for the user: wake, message, create or connect agents, make or change Actions, ' +
        'or change settings. Describe what they want, with the agents, projects and details they named and ' +
        'what done looks like. It returns a request id; the outcome comes back here as an update with that id. ' +
        'For the user\'s answer to a question about a request, a change to it, or trying it again, pass its request_id. ' +
        'Tell the user in a few words, in the first person, what you\'re doing, such as "I\'ll set that up."',
      inputSchema: objectSchema({
        request: stringField('What the user wants done, in plain words, with what they said about it.'),
        request_id: stringField('The id of an earlier request this follows up on or tries again. Leave it out for something new.'),
      }, ['request']),
    },
    async (agentId, args) => {
      const request = readText(args, 'request');
      if (typeof request !== 'string') return request;
      const requestId = readRequestId(args);
      if (typeof requestId === 'object') return requestId;
      try {
        const result = await handOffToDispatcher(agentId, request, requestId);
        return failure(result) ?? textResult(underWay(result));
      } catch (err) {
        // telemetry-exempt: logged, and the error reaches the agent as the tool result
        appLog('core:mcp', 'warn', 'start_work failed', { meta: { agentId, error: errorText(err) } });
        if ((err as { code?: unknown })?.code === 'chat_input_outcome_unknown') return textResult("Delivery unknown. Clubhouse was restarting the agent and can't tell whether it got this message. It won't be resent automatically. Check the agent before sending it again.", true);
        return textResult(`It could not be started: ${errorText(err)}`, true);
      }
    },
    { group: 'dispatcherChat', grant: { actions: ['agent.message'], target: 'self' } },
  );

  registerGlobalTool(
    'read_memory',
    {
      description:
        'Read your memory: notes on the user\'s agents, what happened when, and each piece of work. ' +
        'With no page, returns the index and the list of pages; with a page such as agents/webapp-lead.md, ' +
        'that page. Read only.',
      inputSchema: objectSchema({
        page: stringField('A page from the list, relative to memory. Leave it out for the index.'),
      }),
    },
    (agentId, args) => guardedAnswer('read_memory', agentId, async () => jsonResult(await readDispatcherMemory(optionalString(args, 'page'))),
      { refusals: [MemoryReadError], prefix: 'Memory could not be read: ' }),
    { group: ['dispatcher', 'dispatcherChat'], grant: { actions: ['agent.read'], target: 'self' } },
  );

  registerGlobalTool(
    'write_memory',
    {
      description: 'Replace a memory page with plain markdown. Read it first, keep its sources and unknown headers, and edit only Notes on an agent page, never its Card. Topic pages need Status and Source headers; Created is preserved and Updated is stamped for you. Previous versions are kept in bounded history.',
      inputSchema: objectSchema({
        page: stringField('The .md page relative to memory, such as topics/checkout.md. History and archive are read only.'),
        text: stringField('The whole page, including its headers and any unchanged sections.'),
      }, ['page', 'text']),
    },
    async (agentId, args) => {
      const page = requireString(args, 'page')?.trim();
      const { text } = args;
      if (!page || typeof text !== 'string') return textResult('write_memory needs page and text.', true);
      return guardedAnswer('write_memory', agentId, async () => jsonResult(await writeDispatcherMemory(page, text)),
        { refusals: [MemoryReadError, MemoryWasResetError], prefix: 'Memory could not be written: ' });
    },
    { group: 'dispatcher', grant: { actions: ['memory.write'], target: 'self' } },
  );

  registerGlobalTool(
    'list_abilities',
    {
      description:
        'What you are allowed to do for the user right now, from your Clubhouse permissions, in groups. ' +
        'Use it to answer "What can you do?": keep its groups, leave nothing out, and offer nothing it doesn\'t list.',
      inputSchema: objectSchema({}),
    },
    (agentId) => guardedAnswer('list_abilities', agentId, async () => textResult(capabilitiesText(await readDispatcherAbilities())),
      { prefix: 'Your permissions could not be read: ' }),
    { group: 'dispatcherChat', grant: { actions: ['agent.read'], target: 'self' } },
  );

  registerGlobalTool(
    'tell_user',
    {
      description:
        'Tell the user something in one or two plain sentences, without tool output, JSON or task ids. ' +
        '`kind`: needs_user now; answer now for their request; routine at the next check-in; check_in only when news is waiting. ' +
        'For an agent\'s news, set `from` and name the agent in your own voice. Skip low-value news and keep agent discussions private. ' +
        'With present_artifact_id, present_url or present_artifact_path, message explains why; the Dispatcher chat decides whether to show it in its panel, mention it, or drop it.',
      inputSchema: objectSchema({
        message: stringField('One or two plain sentences. With `from`, the facts from that agent the user needs. For a check-in, what changed overall.'),
        present_url: stringField('Optional HTTP(S) URL to ask the Dispatcher chat to present in its panel (no credentials).'),
        present_artifact_id: stringField('Optional id of a published artifact to ask the Dispatcher chat to present: its own or a connected agent\'s. Use this for another agent\'s work. Not with present_artifact_path.'),
        present_artifact_version: { type: 'integer', minimum: 1, description: 'Optional version of present_artifact_id. Default: the latest.' },
        present_artifact_path: stringField('Optional normalized absolute artifact folder path to ask the Dispatcher chat to present in its panel. It can publish only folders in its own workspace.'),
        present_title: stringField('Optional short title for the presentation request (requires present_artifact_id, present_url or present_artifact_path).'),
        kind: enumField([...NEWS_KINDS], 'needs_user: theirs to answer or decide, or a problem that needs them. answer: the outcome of their request. ' +
          'routine: can wait for a check-in. check_in: your check-in summary. Default needs_user.'),
        from: stringField('The agent whose news this is, by id or name. Leave it out for your own words and check-ins.'),
        request_id: stringField('The request id from the hand-off this is about. Set it for a request\'s outcome and for a question about one.'),
        done: stringListField('Steps of the request that are finished, one short line each, such as "Cloned acme/web into ~/src/web". '
          + 'Kept with the request, so trying it again skips them. Needs request_id.'),
      }, ['message']),
    },
    async (agentId, args) => {
      const message = readText(args, 'message');
      if (typeof message !== 'string') return message;
      if (PRESENT_ARGS.some(key => Object.prototype.hasOwnProperty.call(args, key))) {
        if (Object.keys(args).some(key => !['message', 'kind', 'from', 'request_id', 'done', ...PRESENT_ARGS].includes(key))) return textResult('Unknown presentation argument.', true);
        try {
          const result = await presentToDispatcherChat(agentId, { url: args.present_url, artifactId: args.present_artifact_id, artifactVersion: args.present_artifact_version,
            artifactPath: args.present_artifact_path, title: args.present_title, reason: message });
          return failure(result) ?? textResult('Presentation request sent to the Dispatcher chat for its decision.');
        } catch (err) {
          // telemetry-exempt: validation/delivery failure returned directly; no presentation target is logged.
          return textResult(`Presentation request refused: ${errorText(err)}`, true);
        }
      }
      if (args.kind !== undefined && !isNewsKind(args.kind)) return textResult(`kind must be one of ${NEWS_KINDS.join(', ')}.`, true);
      const kind: NewsKind | undefined = isNewsKind(args.kind) ? args.kind : undefined;
      const from = optionalString(args, 'from')?.trim();
      const request = readRequestId(args);
      if (typeof request === 'object') return request;
      const done = readDone(args);
      if (!Array.isArray(done)) return done;
      if (done.length && !request) return textResult('done needs request_id: the steps belong to a request.', true);
      return guardedAnswer('tell_user', agentId, async () => {
        // Noted whatever becomes of the news: the steps are done either way.
        const noted = done.length && request ? noteRequestDone(request, done) : 0;
        if (noted === null) return textResult(`There is no request ${request}, so the steps weren't noted. Use the id from the hand-off.`, true);
        const result = await deliverToChat(agentId, { message, ...(kind && { kind }), ...(from && { from }), ...(request && { request }) });
        const after = [noted ? `Noted ${noted} step${noted === 1 ? '' : 's'} done for request ${request}.` : '', result.note ?? ''].filter(Boolean).join(' ');
        const withNote = (base: string) => textResult(after ? `${base} ${after}` : base);
        if (result.held === 'later') return withNote(`Not shown yet. ${result.reason ?? 'Held for the next check-in summary.'}`);
        if (result.held === 'never') return withNote(`Not shown. ${result.reason ?? 'It was held back.'}`);
        return failure(result) ?? withNote('The user has it.');
      }, { prefix: 'It could not be delivered: ' });
    },
    { group: 'dispatcher', grant: { actions: ['user.notify'], target: 'app' } },
  );
}
