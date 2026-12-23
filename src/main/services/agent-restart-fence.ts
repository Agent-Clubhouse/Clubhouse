/** What every stop-and-start of an agent (runtime switch, session resume, managed restart) pins and compares. */
import type { AgentRuntime } from '../../shared/chat';
import type { DurableAgentConfig } from '../../shared/types';
import * as agentConfig from './agent-config';
import { getAgentRuntime } from './agent-runtime';
import { processIdentity } from './pty-manager';

/** How often a start or stop prepares again after the settings cache was reloaded under it. */
export const RELOAD_RETRIES = 3;

/** The chat runtime or terminal process that owns the agent now. */
export function runtimeIdentity(agentId: string): AgentRuntime | string | undefined {
  const runtime = getAgentRuntime(agentId);
  return runtime?.kind === 'chat' ? runtime : processIdentity(agentId);
}

/**
 * The loaded cache record, reloading a dropped entry first (#4728). The
 * agents.json watcher drops a clean cache entry on every write, the app's own
 * flushes included, and launch reads go to disk without reloading it. An
 * unloaded cache is not a change, so it must not read as one.
 */
export async function loadedDurableConfig(projectPath: string, agentId: string): Promise<Readonly<DurableAgentConfig> | null> {
  const cached = agentConfig.peekCachedDurableConfig(projectPath, agentId);
  if (cached) return cached;
  await agentConfig.initializeDurableProject(projectPath);
  return agentConfig.peekCachedDurableConfig(projectPath, agentId);
}

/** The settings without the exit annotation a start clears. */
export function withoutSleep(config: Readonly<DurableAgentConfig>): DurableAgentConfig {
  const copy = { ...config };
  delete copy.lastSleep;
  return copy;
}
