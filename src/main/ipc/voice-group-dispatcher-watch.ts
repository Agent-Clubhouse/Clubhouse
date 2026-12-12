/**
 * A group call with this computer's leg in it ends when this computer's
 * Dispatcher is turned off or its chat stops (#5189). The coordinator checks
 * on its own; this module only tells it when to look. It applies however the
 * call was started: here, or from a phone against this computer.
 *
 * The group call service is loaded on use: a Dispatcher change before any
 * group call was ever made costs nothing.
 */
import { checkGroupDispatcher } from '../services/voice/group/group-call-lifecycle';
import { onAgentExit } from '../services/agent-exit-broadcast';
import { getDispatcherChatAgentId, onDispatcherChanged } from '../services/dispatcher/dispatcher-service';
import { appLog } from '../services/log-service';

const NS = 'voice:group';

let installed: (() => void) | null = null;

async function check(): Promise<void> {
  try {
    await checkGroupDispatcher();
  } catch (err) {
    appLog(NS, 'warn', 'Could not check the group call after a Dispatcher change', {
      meta: { errorType: err instanceof Error ? err.name : typeof err },
    });
  }
}

export function watchDispatcherForGroupCalls(): void {
  if (installed) return;
  const offChanged = onDispatcherChanged((state) => {
    if (!state.enabled || !state.running) void check();
  });
  const offExit = onAgentExit((agentId) => {
    if (agentId === getDispatcherChatAgentId()) void check();
  });
  installed = () => { offChanged(); offExit(); };
}

/** Tests only. */
export function _unwatchDispatcherForGroupCallsForTesting(): void {
  installed?.();
  installed = null;
}
