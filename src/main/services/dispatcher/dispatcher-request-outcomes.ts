/**
 * Wires the user's requests (dispatcher-requests) to the running Dispatcher
 * (#3237): the coordinator's chat events say when a request's turn failed or
 * was stopped, and a request that ends with no answer is told to the chat,
 * so the user hears every outcome. The agents it reaches are noted in
 * agent-tools.
 */
import { onDispatcherRuntimeEvent } from './dispatcher-runtime-events';
import { logFailure } from '../log-failure';
import { appLog } from '../log-service';
import { CHAT_UPDATE_TAG, deliverUpdateToChat, type ChannelMessage } from './dispatcher-channel';
import {
  doneList,
  pendingRestartRequestNotice,
  acknowledgeRestartRequestNotice,
  noteWorkEvent,
  setRequestEndedHandler,
  type DispatcherRequest,
  type RequestEnding,
} from './dispatcher-requests';
import { isDispatcherAgentId, getDispatcherChatAgentId } from './dispatcher-service';
import { getAgentRuntime } from '../agent-runtime';

const NS = 'core:dispatcher';

/** What the chat is told when a request ends with no answer. */
export function requestEndedMessage(request: Pick<DispatcherRequest, 'id' | 'done'>, ending: RequestEnding, detail?: string): ChannelMessage {
  const { id } = request;
  // Part of it may be done (#3241): the user hears that, and a retry carries on from there.
  const done = doneList(request);
  const retry = `Tell the user in a few words that it didn't get done, and offer to try again. To try again, call start_work with request_id ${id}.`;
  let what: string;
  let shown: string;
  switch (ending) {
    case 'failed':
      what = `Request ${id} stopped with an error${detail ? `: ${detail}` : ''}. ${retry}`;
      shown = 'The request stopped with an error.';
      break;
    case 'cancelled':
      what = `Request ${id} was stopped before it finished. ${retry}`;
      shown = 'The request was stopped before it finished.';
      break;
    case 'timed_out':
      what = `Request ${id} has had no outcome for a while. `
        + 'Tell the user in a few words that you don\'t have the outcome yet, and offer to check on it or try again. '
        + `To do either, call start_work with request_id ${id}.`;
      shown = 'The request has no outcome yet.';
      break;
  }
  const partly = done ? `\n\nThese parts are done, and a retry won't repeat them:\n${done}` : '';
  return { text: `${CHAT_UPDATE_TAG} ${what}${partly}`, routed: [{ fromClubhouse: true, text: shown }] };
}

function tellChat(request: DispatcherRequest, ending: RequestEnding, detail?: string): void {
  void deliverUpdateToChat(requestEndedMessage(request, ending, detail)).then((result) => {
    if (result.outcome !== 'delivered' && result.outcome !== 'started') {
      appLog(NS, 'warn', 'A request\'s outcome did not reach the chat', { meta: { request: request.id, ending, outcome: result.outcome } });
    }
  }, (err: unknown) => {
    // telemetry-exempt: logged; the request is ended and stays so
    logFailure(NS, 'A request\'s outcome did not reach the chat', err, { request: request.id, ending });
  });
}

let reportingRestartRequests = false;
async function reportRestartRequests(): Promise<void> {
  if (reportingRestartRequests) return;
  const pending = pendingRestartRequestNotice();
  const chatId = getDispatcherChatAgentId();
  const chat = chatId ? getAgentRuntime(chatId) : undefined;
  if (!pending.length || !chat?.isRunning() || !chat.addNotice) return;
  reportingRestartRequests = true;
  try {
    const describe = (request: DispatcherRequest) => `${request.remote?.agentName ? `${request.remote.agentName}: ` : ''}“${request.text.replace(/\s+/g, ' ').slice(0, 100)}” (${request.id})`;
    const unsent = pending.filter(request => !request.outcomeUnknown).map(describe);
    const unknown = pending.filter(request => request.outcomeUnknown).map(describe);
    const parts = ['Some messages were waiting when Clubhouse closed.'];
    if (unsent.length) parts.push(`These requests were never sent: ${unsent.join(', ')}.`);
    if (unknown.length) parts.push(`These requests may have been sent: ${unknown.join(', ')}. Check what happened before trying again.`);
    parts.push('Nothing was sent again automatically. Send the waiting messages again if needed.');
    await chat.addNotice({ level: 'warn', code: 'dispatcher_held_requests_lost', message: parts.join(' ') });
    if (chat.isRunning() && getAgentRuntime(chatId!) === chat) acknowledgeRestartRequestNotice(pending.map(request => request.id));
  } catch (error) {
    // telemetry-exempt: the held requests stay pending and the failure is logged; the notice is best effort
    appLog(NS, 'warn', 'Held request notice could not be recorded', { meta: { error: String(error) } });
  } finally { reportingRestartRequests = false; }
}

let stop: (() => void) | null = null;

/** Start following the Dispatcher's turns and telling the chat how requests end. Returns a stop function. */
export function installRequestTracking(): () => void {
  stop?.();
  setRequestEndedHandler(tellChat);
  const report = () => { void reportRestartRequests().catch(error => appLog(NS, 'warn', 'Held request notice could not be prepared', { meta: { error: String(error) } })); };
  report();
  const unsubscribe = onDispatcherRuntimeEvent(id => isDispatcherAgentId(id) || id === getDispatcherChatAgentId(), (event) => {
    if (isDispatcherAgentId(event.agentId)) noteWorkEvent(event);
    if (event.agentId === getDispatcherChatAgentId() && event.type === 'session_started') report();
  });
  stop = () => {
    unsubscribe();
    // Also stops the timeout timer.
    setRequestEndedHandler(null);
    stop = null;
  };
  return stop;
}
