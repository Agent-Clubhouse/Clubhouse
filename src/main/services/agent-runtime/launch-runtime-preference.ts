import type { AgentRuntimeMode } from '../../../shared/chat';
import { resolveLaunchPlan } from '../../../shared/agent-launch-plan';
import { getSettings, isChatEnabled, type ResolvedRuntimeMode } from '../chat-runtime-settings';

/**
 * The launch plan's Chat / CLI preference for this CLI (#5462). Plan refusals
 * aren't weighed, so only the CLI and the saved override go in.
 *
 * Callers hash the result: keep the key order, and no `driver` key when there
 * is none. Pass a real CLI id; with an empty one the plan would use the app
 * default's saved mode and driver.
 */
export function resolveLaunchRuntimePreference(providerId: string, agentOverride?: AgentRuntimeMode): ResolvedRuntimeMode {
  const chatEnabled = isChatEnabled();
  const { mode, driver } = resolveLaunchPlan({ orchestrator: providerId, runtimeMode: agentOverride }, {
    // Durable for interactive quick agents too: they follow the same setting, and
    // the plan reads a saved override only for a durable request.
    request: { kind: 'durable', orchestrator: providerId },
    chatEnabled,
    providerRuntime: chatEnabled ? getSettings() : {}, // Not read with Chat off.
    legacyPermissionMode: 'auto', // Only decides access, which isn't read here.
  }).runtime;
  return driver ? { mode, driver } : { mode };
}
