import { resolveLaunchPlan } from '../../../shared/agent-launch-plan';
import type { AgentRuntimeMode, ChatDriverId } from '../../../shared/chat';
import type { OrchestratorId } from '../../../shared/types';
import { getSettings, isChatEnabled } from '../chat-runtime-settings';

/**
 * The launch plan's Chat / CLI preference for a Dispatcher agent (#5462).
 * Plan refusals aren't weighed by its callers, so only the CLI and the saved
 * override go in and only the preference is read.
 */
export function dispatcherRuntimePreference(provider: OrchestratorId, runtimeMode: AgentRuntimeMode | undefined): { mode: AgentRuntimeMode; driver?: ChatDriverId } {
  const chatEnabled = isChatEnabled();
  const { runtime } = resolveLaunchPlan({ orchestrator: provider, runtimeMode }, {
    request: { kind: 'durable' },
    chatEnabled,
    providerRuntime: chatEnabled ? getSettings() : {}, // Not read with Chat off.
    legacyPermissionMode: 'auto', // Only decides access, which isn't read here.
  });
  return { mode: runtime.mode, driver: runtime.driver };
}
