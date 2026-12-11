import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { DispatcherState, StartFreshResult } from '../../shared/dispatcher-types';
import * as dispatcher from '../services/dispatcher/dispatcher-service';
import { clearDispatcherChat, startDispatcherFresh, type ClearChatResult } from '../services/dispatcher/dispatcher-clear-chat';
import { installDispatcherWorkHealth } from '../services/dispatcher/dispatcher-work-health';
import { installGroupChat } from '../services/dispatcher/dispatcher-news';
import { installRequestTracking } from '../services/dispatcher/dispatcher-request-outcomes';
import { forgetEverything } from '../services/dispatcher/dispatcher-forget';
import { listConnectableAgents } from '../services/dispatcher/dispatcher-connected-agents';
import type { ConnectableAgent, ForgetEverythingResult } from '../../shared/dispatcher-settings-page';
import { getDispatcherUsageSplit } from '../services/dispatcher/dispatcher-usage';
import type { DispatcherUsageSplit } from '../../shared/dispatcher-usage';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { restorePersistedBindings } from './mcp-binding-handlers';
import { booleanArg, objectArg, stringArg, withHostSender, withHostValidatedArgs } from './validation';
import { cleanCardEdit, type AgentCardFields, type AgentCardView } from '../../shared/dispatcher-agent-card';
import { onAgentCardChanged, readAgentCardView, saveAgentCardEdit } from '../services/dispatcher/dispatcher-agent-card-source';
import { isDispatcherBehavior, type DispatcherBehaviorAuto } from '../../shared/dispatcher-behavior';
import { cleanSetupInput, cleanTryItOutRequest, type TryItOutResult } from '../../shared/dispatcher-setup';
import { checkDispatcherBehavior, tryDispatcherPersonality } from '../services/dispatcher/dispatcher-setup';
import type { DispatcherTeaching } from '../../shared/dispatcher-teaching';
import { readDispatcherTeaching } from '../services/dispatcher/dispatcher-teaching';
import { answerFollowerApproval } from '../services/dispatcher-lead-approvals';
import { chooseLead, followLeadAgain, getLeadState, onLeadChanged, takeBackFromLead } from '../services/dispatcher-federation-lead';
import { discardHeldLeadMessage, dismissLeadOutboxNotice, leadOutboxState, onLeadOutboxChanged, queueForLead, sendHeldLeadMessage } from '../services/dispatcher-lead-outbox';
import { humanRoleWindow } from '../services/human-role-window';
import { dismissLocalNews, localNewsLatest, localNewsState, onLocalNewsChanged } from '../services/dispatcher-follower-news';
import { LEAD_OUTBOX_MAX, type DispatcherLeadState, type LeadNoticeShown } from '../../shared/dispatcher-lead';
import type { AppUpdateMode } from '../../shared/app-update';
import { readCallLogForPerson } from '../services/dispatcher/dispatcher-voice-call-log';
import type { CallLogRead } from '../../shared/chat/events';

/** A machine id, or null for "no lead". */
const nullableMachineArg = (value: unknown, argName: string): string | null => {
  if (value === null) return null;
  if (typeof value !== 'string' || !value || value.length > 200) throw new Error(`${argName} must be a computer's id or null`);
  return value;
};
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const record = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));

/** What a Dismiss button was showing (#5064), with nothing else in it. */
const shownNoticeArg = (value: unknown, argName: string): LeadNoticeShown => {
  const refuse = (): never => { throw new Error(`${argName} must be the notice that was shown`); };
  if (!record(value, ['outbox', 'localNews'])) return refuse();
  const { outbox, localNews } = value;
  if (outbox === undefined && localNews === undefined) return refuse();
  if (localNews !== undefined && !count(localNews)) return refuse();
  if (outbox !== undefined && !(record(outbox, ['category', 'ids', 'expired'])
    && (outbox.category === 'failed' || outbox.category === 'uncertain' || outbox.category === 'expired')
    // One more than waits at most: a refusal's message is no longer among them.
    && Array.isArray(outbox.ids) && outbox.ids.length <= LEAD_OUTBOX_MAX + 1
    && outbox.ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 200)
    && count(outbox.expired))) return refuse();
  return value as LeadNoticeShown;
};
import { getDispatcherPresence, onDispatcherPresenceChanged } from '../services/dispatcher-presence';
import type { DispatcherPresenceSnapshot } from '../../shared/dispatcher-presence';
import { registerDispatcherInspectorHandlers } from './dispatcher-inspector-handlers';

/** The lead as Settings and the follower pane show it, with what waits for it. */
function leadView(): DispatcherLeadState {
  const state = getLeadState();
  const news = localNewsState();
  return { ...state, outbox: leadOutboxState(state.lead?.machine ?? null), localNews: news.count > 0 ? { ...news, latest: localNewsLatest() } : news };
}

let registered = false;

export function registerDispatcherHandlers(): void {
  if (registered) return;
  registered = true;

  // The Dispatcher inspector (#3912): read-only, refused unless Dispatcher debug is on.
  registerDispatcherInspectorHandlers();

  ipcMain.handle(IPC.DISPATCHER.WAKE, withHostSender(() => dispatcher.wakeDispatcherController(), IPC.DISPATCHER.WAKE));
  ipcMain.handle(IPC.DISPATCHER.GET, withHostSender((): DispatcherState => dispatcher.getDispatcherState(), IPC.DISPATCHER.GET));
  ipcMain.handle(IPC.DISPATCHER.SET_ENABLED, withHostValidatedArgs(
    [booleanArg()],
    async (_event, on): Promise<DispatcherState> => dispatcher.setDispatcherEnabled(on), IPC.DISPATCHER.SET_ENABLED,
  ));
  // A voice call card's View transcript: one page under calls/ (or archive/calls/), read-only.
  ipcMain.handle(IPC.DISPATCHER.READ_CALL_LOG, withHostValidatedArgs(
    [stringArg({ maxLength: 300 })],
    async (_event, page): Promise<CallLogRead> => readCallLogForPerson(page),
    IPC.DISPATCHER.READ_CALL_LOG,
  ));
  ipcMain.handle(IPC.DISPATCHER.SET_BEHAVIOR, withHostValidatedArgs(
    [stringArg()],
    async (_event, level): Promise<DispatcherState> => {
      if (!isDispatcherBehavior(level)) throw new Error(`Unknown Behavior: ${level}. Use light, standard or thorough.`);
      return dispatcher.setDispatcherBehavior(level);
    }, IPC.DISPATCHER.SET_BEHAVIOR,
  ));
  // Choose models yourself (#3191): main checks the shape (cleanModelsUpdate), the provider and the model.
  ipcMain.handle(IPC.DISPATCHER.SET_MODELS, withHostValidatedArgs(
    [objectArg()],
    async (_event, update): Promise<DispatcherState> => dispatcher.setDispatcherModels(update), IPC.DISPATCHER.SET_MODELS,
  ));
  ipcMain.handle(IPC.DISPATCHER.CLEAR_CHAT, withHostSender((): Promise<ClearChatResult> => clearDispatcherChat(), IPC.DISPATCHER.CLEAR_CHAT));
  ipcMain.handle(IPC.DISPATCHER.START_FRESH, withHostValidatedArgs(
    [stringArg()],
    async (_event, scope): Promise<StartFreshResult> => {
      if (scope !== 'work' && scope !== 'both') throw new Error(`Unknown scope: ${scope}. Use work or both.`);
      return startDispatcherFresh(scope);
    }, IPC.DISPATCHER.START_FRESH,
  ));
  // A controller conversation that fails every turn starts fresh on its own (#3240).
  installDispatcherWorkHealth();
  // What it used today, conversations apart from background work (#3040).
  ipcMain.handle(IPC.DISPATCHER.GET_USAGE, withHostSender((): DispatcherUsageSplit => getDispatcherUsageSplit(), IPC.DISPATCHER.GET_USAGE));

  // Settings > Dispatcher (#3046).
  ipcMain.handle(IPC.DISPATCHER.FORGET_EVERYTHING, withHostSender((): Promise<ForgetEverythingResult> => forgetEverything(), IPC.DISPATCHER.FORGET_EVERYTHING));
  ipcMain.handle(IPC.DISPATCHER.LIST_CONNECTABLE_AGENTS, withHostSender((): Promise<ConnectableAgent[]> => listConnectableAgents(), IPC.DISPATCHER.LIST_CONNECTABLE_AGENTS));
  // Personality and first-run setup (#3047).
  ipcMain.handle(IPC.DISPATCHER.SET_PERSONALITY, withHostValidatedArgs(
    [objectArg()],
    async (_event, personality): Promise<DispatcherState> => dispatcher.setDispatcherPersonality(personality), IPC.DISPATCHER.SET_PERSONALITY,
  ));
  ipcMain.handle(IPC.DISPATCHER.COMPLETE_SETUP, withHostValidatedArgs(
    [objectArg()],
    async (_event, input): Promise<DispatcherState> => dispatcher.completeDispatcherSetup(cleanSetupInput(input)), IPC.DISPATCHER.COMPLETE_SETUP,
  ));
  ipcMain.handle(IPC.DISPATCHER.SET_SETUP_STATUS, withHostValidatedArgs(
    [stringArg()],
    async (_event, status): Promise<DispatcherState> => {
      if (status !== 'later' && status !== 'done') throw new Error(`Unknown setup status: ${status}. Use later or done.`);
      return dispatcher.setDispatcherSetupStatus(status);
    }, IPC.DISPATCHER.SET_SETUP_STATUS,
  ));
  // Runs one prompt on a model and never touches an agent.
  ipcMain.handle(IPC.DISPATCHER.TRY_PERSONALITY, withHostValidatedArgs(
    [objectArg()],
    async (_event, req): Promise<TryItOutResult> => tryDispatcherPersonality(cleanTryItOutRequest(req)), IPC.DISPATCHER.TRY_PERSONALITY,
  ));
  ipcMain.handle(IPC.DISPATCHER.CHECK_BEHAVIOR, withHostValidatedArgs(
    [stringArg({ maxLength: 200 }), stringArg()],
    async (_event, provider, level): Promise<DispatcherBehaviorAuto> => {
      if (!isDispatcherBehavior(level)) throw new Error(`Unknown Behavior: ${level}. Use light, standard or thorough.`);
      return checkDispatcherBehavior(provider, level);
    }, IPC.DISPATCHER.CHECK_BEHAVIOR,
  ));

  // Its chat is a group chat (#3043): what reaches it is triaged, and agents' news rewritten.
  installGroupChat();
  // Each request it is handed reaches the chat with its outcome, failed or stopped included (#3237).
  installRequestTracking();

  // An agent's card, for its Dispatcher card in Details (#3049).
  ipcMain.handle(IPC.DISPATCHER.GET_AGENT_CARD, withHostValidatedArgs(
    [stringArg({ maxLength: 200 })],
    async (_event, agentId): Promise<AgentCardView | null> => readAgentCardView(agentId), IPC.DISPATCHER.GET_AGENT_CARD,
  ));
  ipcMain.handle(IPC.DISPATCHER.SAVE_AGENT_CARD, withHostValidatedArgs(
    [stringArg({ maxLength: 200 }), objectArg<Partial<AgentCardFields>>()],
    async (_event, agentId, fields): Promise<AgentCardView> => saveAgentCardEdit(agentId, cleanCardEdit(fields)), IPC.DISPATCHER.SAVE_AGENT_CARD,
  ));
  onAgentCardChanged((agentId) => broadcastToAllWindows(IPC.DISPATCHER.AGENT_CARD_CHANGED, agentId));

  // What its chat shows before the first message: the intro and suggestions (#3048).
  ipcMain.handle(IPC.DISPATCHER.GET_TEACHING, withHostSender((): Promise<DispatcherTeaching> => readDispatcherTeaching(), IPC.DISPATCHER.GET_TEACHING));

  // The network-wide lead (#3351). Only Settings sets it: no tool or grant reaches these.
  ipcMain.handle(IPC.DISPATCHER.GET_LEAD, withHostSender((): DispatcherLeadState => leadView(), IPC.DISPATCHER.GET_LEAD));
  ipcMain.handle(IPC.DISPATCHER.SET_LEAD, withHostValidatedArgs(
    [nullableMachineArg],
    async (_event, machine): Promise<DispatcherLeadState> => { await chooseLead(machine); return leadView(); }, IPC.DISPATCHER.SET_LEAD,
  ));
  // The Dispatchers on this person's other computers (#3349): read-only, pushed on a real change.
  ipcMain.handle(IPC.DISPATCHER.GET_PRESENCE, withHostSender((): DispatcherPresenceSnapshot => getDispatcherPresence(), IPC.DISPATCHER.GET_PRESENCE));
  onDispatcherPresenceChanged(() => broadcastToAllWindows(IPC.DISPATCHER.PRESENCE_CHANGED, getDispatcherPresence()));
  // Following (#3352, #3353): Take back and follow again are a person's, from the pane and Settings.
  ipcMain.handle(IPC.DISPATCHER.TAKE_BACK, withHostSender(async (): Promise<DispatcherLeadState> => { await takeBackFromLead(); return leadView(); }, IPC.DISPATCHER.TAKE_BACK));
  ipcMain.handle(IPC.DISPATCHER.FOLLOW_AGAIN, withHostSender(async (): Promise<DispatcherLeadState> => { await followLeadAgain(); return leadView(); }, IPC.DISPATCHER.FOLLOW_AGAIN));
  ipcMain.handle(IPC.DISPATCHER.QUEUE_FOR_LEAD, withHostValidatedArgs(
    [stringArg({ maxLength: 64_000 })],
    async (_event, text): Promise<{ id: string }> => {
      const lead = getLeadState().lead;
      if (!lead || !getLeadState().following) throw new Error('This computer isn’t following another computer’s Dispatcher.');
      return queueForLead(lead.machine, text);
    }, IPC.DISPATCHER.QUEUE_FOR_LEAD,
  ));
  ipcMain.handle(IPC.DISPATCHER.DISMISS_LEAD_NOTICE, withHostValidatedArgs(
    [shownNoticeArg],
    async (_event, shown): Promise<DispatcherLeadState> => {
      const outbox = shown.outbox ? await dismissLeadOutboxNotice(shown.outbox) : true;
      const news = shown.localNews === undefined ? true : dismissLocalNews(shown.localNews);
      // Nothing matched, so what the window showed is out of date: send it what's here.
      if (!outbox || !news) broadcastToAllWindows(IPC.DISPATCHER.LEAD_CHANGED, leadView());
      return leadView();
    }, IPC.DISPATCHER.DISMISS_LEAD_NOTICE,
  ));
  // A held message (its computer was removed or paired again) is only a person's to send or discard, from this computer's own window.
  ipcMain.handle(IPC.DISPATCHER.SEND_HELD_LEAD_MESSAGE, withHostValidatedArgs([stringArg({ maxLength: 200 })], async (event, id): Promise<DispatcherLeadState> => {
    humanRoleWindow(event).current();
    await sendHeldLeadMessage(id as string);
    return leadView();
  }, IPC.DISPATCHER.SEND_HELD_LEAD_MESSAGE));
  ipcMain.handle(IPC.DISPATCHER.DISCARD_HELD_LEAD_MESSAGE, withHostValidatedArgs([stringArg({ maxLength: 200 })], async (event, id): Promise<DispatcherLeadState> => {
    humanRoleWindow(event).current();
    await discardHeldLeadMessage(id as string);
    return leadView();
  }, IPC.DISPATCHER.DISCARD_HELD_LEAD_MESSAGE));
  // On the lead (#3354): only a person's click in its chat reaches this. No tool, controller or message does.
  ipcMain.handle(IPC.DISPATCHER.ANSWER_REMOTE_APPROVAL, withHostValidatedArgs(
    [stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 }), stringArg({ maxLength: 40 }), stringArg({ optional: true, maxLength: 64 }), stringArg({ optional: true, maxLength: 20 })],
    async (_event, machine, requestId, answer, reviewedDigest, updateMode): Promise<void> => {
      if (updateMode !== undefined && updateMode !== 'now' && updateMode !== 'when_idle') throw new Error('Invalid update restart choice');
      return answerFollowerApproval(machine, requestId, answer, reviewedDigest, updateMode as AppUpdateMode | undefined);
    }, IPC.DISPATCHER.ANSWER_REMOTE_APPROVAL,
  ));
  const broadcastLead = () => broadcastToAllWindows(IPC.DISPATCHER.LEAD_CHANGED, leadView());
  onLeadChanged(broadcastLead);
  onLeadOutboxChanged(broadcastLead);
  onLocalNewsChanged(broadcastLead);

  let lastApplied = '';
  dispatcher.onDispatcherChanged((state) => {
    broadcastToAllWindows(IPC.DISPATCHER.CHANGED, state);
    // Rebuild its wires without a restart. Its agent starting or stopping moves none, and nor do Behavior or recovery status.
    const applied = JSON.stringify({ ...state, running: false, workRunning: false, requestsUnderWay: 0, behavior: null, controllerRecovery: undefined });
    if (state.enabled && applied !== lastApplied) void restorePersistedBindings();
    lastApplied = applied;
  });

  void dispatcher.initDispatcher();
}

/** For tests. */
export function _resetDispatcherHandlersForTesting(): void {
  registered = false;
}
