import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { DispatcherState } from '../../shared/dispatcher-types';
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
import { booleanArg, objectArg, stringArg, withHostSender } from './validation';
import { handle } from './handle';
import { cleanCardEdit, type AgentCardFields } from '../../shared/dispatcher-agent-card';
import { onAgentCardChanged, readAgentCardView, saveAgentCardEdit } from '../services/dispatcher/dispatcher-agent-card-source';
import { isDispatcherBehavior } from '../../shared/dispatcher-behavior';
import { cleanSetupInput, cleanTryItOutRequest } from '../../shared/dispatcher-setup';
import { checkDispatcherBehavior, tryDispatcherPersonality } from '../services/dispatcher/dispatcher-setup';
import type { DispatcherTeaching } from '../../shared/dispatcher-teaching';
import { readDispatcherTeaching } from '../services/dispatcher/dispatcher-teaching';
import { answerFollowerApproval } from '../services/dispatcher-lead-approvals';
import type { AppUpdateMode } from '../../shared/app-update';
import { readCallLogForPerson } from '../services/dispatcher/dispatcher-voice-call-log';

import { getDispatcherPresence, onDispatcherPresenceChanged } from '../services/dispatcher-presence';
import type { DispatcherPresenceSnapshot } from '../../shared/dispatcher-presence';
import { registerDispatcherInspectorHandlers } from './dispatcher-inspector-handlers';

let registered = false;

export function registerDispatcherHandlers(): void {
  if (registered) return;
  registered = true;

  // The Dispatcher inspector (#3912): read-only, refused unless Dispatcher debug is on.
  registerDispatcherInspectorHandlers();

  ipcMain.handle(IPC.DISPATCHER.WAKE, withHostSender(() => dispatcher.wakeDispatcherController(), IPC.DISPATCHER.WAKE));
  ipcMain.handle(IPC.DISPATCHER.GET, withHostSender((): DispatcherState => dispatcher.getDispatcherState(), IPC.DISPATCHER.GET));
  handle(IPC.DISPATCHER.SET_ENABLED, [booleanArg()], dispatcher.setDispatcherEnabled);
  // A voice call card's View transcript: one page under calls/ (or archive/calls/), read-only.
  handle(IPC.DISPATCHER.READ_CALL_LOG, [stringArg({ maxLength: 300 })], readCallLogForPerson);
  handle(IPC.DISPATCHER.SET_BEHAVIOR, [stringArg()], async (level) => {
    if (!isDispatcherBehavior(level)) throw new Error(`Unknown Behavior: ${level}. Use light, standard or thorough.`);
    return dispatcher.setDispatcherBehavior(level);
  });
  // Choose models yourself (#3191): main checks the shape (cleanModelsUpdate), the provider and the model.
  handle(IPC.DISPATCHER.SET_MODELS, [objectArg()], dispatcher.setDispatcherModels);
  ipcMain.handle(IPC.DISPATCHER.CLEAR_CHAT, withHostSender((): Promise<ClearChatResult> => clearDispatcherChat(), IPC.DISPATCHER.CLEAR_CHAT));
  handle(IPC.DISPATCHER.START_FRESH, [stringArg()], async (scope) => {
    if (scope !== 'work' && scope !== 'both') throw new Error(`Unknown scope: ${scope}. Use work or both.`);
    return startDispatcherFresh(scope);
  });
  // A controller conversation that fails every turn starts fresh on its own (#3240).
  installDispatcherWorkHealth();
  // What it used today, conversations apart from background work (#3040).
  ipcMain.handle(IPC.DISPATCHER.GET_USAGE, withHostSender((): DispatcherUsageSplit => getDispatcherUsageSplit(), IPC.DISPATCHER.GET_USAGE));

  // Settings > Dispatcher (#3046).
  ipcMain.handle(IPC.DISPATCHER.FORGET_EVERYTHING, withHostSender((): Promise<ForgetEverythingResult> => forgetEverything(), IPC.DISPATCHER.FORGET_EVERYTHING));
  ipcMain.handle(IPC.DISPATCHER.LIST_CONNECTABLE_AGENTS, withHostSender((): Promise<ConnectableAgent[]> => listConnectableAgents(), IPC.DISPATCHER.LIST_CONNECTABLE_AGENTS));
  // Personality and first-run setup (#3047).
  handle(IPC.DISPATCHER.SET_PERSONALITY, [objectArg()], dispatcher.setDispatcherPersonality);
  handle(IPC.DISPATCHER.COMPLETE_SETUP, [objectArg()], async (input) => dispatcher.completeDispatcherSetup(cleanSetupInput(input)));
  handle(IPC.DISPATCHER.SET_SETUP_STATUS, [stringArg()], async (status) => {
    if (status !== 'later' && status !== 'done') throw new Error(`Unknown setup status: ${status}. Use later or done.`);
    return dispatcher.setDispatcherSetupStatus(status);
  });
  // Runs one prompt on a model and never touches an agent.
  handle(IPC.DISPATCHER.TRY_PERSONALITY, [objectArg()], async (req) => tryDispatcherPersonality(cleanTryItOutRequest(req)));
  handle(IPC.DISPATCHER.CHECK_BEHAVIOR, [stringArg({ maxLength: 200 }), stringArg()], async (provider, level) => {
    if (!isDispatcherBehavior(level)) throw new Error(`Unknown Behavior: ${level}. Use light, standard or thorough.`);
    return checkDispatcherBehavior(provider, level);
  });

  // Its chat is a group chat (#3043): what reaches it is triaged, and agents' news rewritten.
  installGroupChat();
  // Each request it is handed reaches the chat with its outcome, failed or stopped included (#3237).
  installRequestTracking();

  // An agent's card, for its Dispatcher card in Details (#3049).
  handle(IPC.DISPATCHER.GET_AGENT_CARD, [stringArg({ maxLength: 200 })], readAgentCardView);
  handle(IPC.DISPATCHER.SAVE_AGENT_CARD,
    [stringArg({ maxLength: 200 }), objectArg<Partial<AgentCardFields>>()],
    async (agentId, fields) => saveAgentCardEdit(agentId, cleanCardEdit(fields)));
  onAgentCardChanged((agentId) => broadcastToAllWindows(IPC.DISPATCHER.AGENT_CARD_CHANGED, agentId));

  // What its chat shows before the first message: the intro and suggestions (#3048).
  ipcMain.handle(IPC.DISPATCHER.GET_TEACHING, withHostSender((): Promise<DispatcherTeaching> => readDispatcherTeaching(), IPC.DISPATCHER.GET_TEACHING));

  // The Dispatchers on this person's other computers (#3349): read-only, pushed on a real change.
  ipcMain.handle(IPC.DISPATCHER.GET_PRESENCE, withHostSender((): DispatcherPresenceSnapshot => getDispatcherPresence(), IPC.DISPATCHER.GET_PRESENCE));
  onDispatcherPresenceChanged(() => broadcastToAllWindows(IPC.DISPATCHER.PRESENCE_CHANGED, getDispatcherPresence()));
  // Another computer's request (#3354): only a person's click in a window here reaches this. No tool, controller or message does.
  handle(IPC.DISPATCHER.ANSWER_REMOTE_APPROVAL,
    [stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 }), stringArg({ maxLength: 40 }), stringArg({ optional: true, maxLength: 64 }), stringArg({ optional: true, maxLength: 20 })],
    async (machine, requestId, answer, reviewedDigest, updateMode) => {
      if (updateMode !== undefined && updateMode !== 'now' && updateMode !== 'when_idle') throw new Error('Invalid update restart choice');
      return answerFollowerApproval(machine, requestId, answer, reviewedDigest, updateMode as AppUpdateMode | undefined);
    });
  let lastApplied = '';
  dispatcher.onDispatcherChanged((state) => {
    broadcastToAllWindows(IPC.DISPATCHER.CHANGED, state);
    // Rebuild its wires without a restart. Its agent starting or stopping moves none, and nor does Behavior or a voice call.
    const applied = JSON.stringify({ ...state, running: false, workRunning: false, requestsUnderWay: 0, voiceCallActive: false, behavior: null });
    if (state.enabled && applied !== lastApplied) void restorePersistedBindings();
    lastApplied = applied;
  });

  void dispatcher.initDispatcher();
}

/** For tests. */
export function _resetDispatcherHandlersForTesting(): void {
  registered = false;
}
