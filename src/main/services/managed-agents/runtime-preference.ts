import type { AgentRuntimeMode } from '../../../shared/chat';
import { resolveLaunchPlan } from '../../../shared/agent-launch-plan';
import { getSettings, isChatEnabled, type ResolvedRuntimeMode } from '../chat-runtime-settings';

/**
 * The launch plan's Chat / CLI preference for a managed agent on this CLI
 * (#5462). Callers hash the result, so `driver` is left out when there is none.
 */
export function resolveManagedRuntimePreference(provider: string, runtimeMode?: AgentRuntimeMode): ResolvedRuntimeMode {
  const chatEnabled = isChatEnabled();
  const { mode, driver } = resolveLaunchPlan({ runtimeMode }, {
    request: { kind: 'durable', orchestrator: provider },
    chatEnabled,
    providerRuntime: chatEnabled ? getSettings() : {}, // Not read with Chat off.
    legacyPermissionMode: 'auto', // Only decides access, which isn't read here.
  }).runtime;
  return driver ? { mode, driver } : { mode };
}
