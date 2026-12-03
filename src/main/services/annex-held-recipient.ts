import { canonical } from '../../shared/canonical';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { peekProjects } from './project-store';
import { peekCachedDurableConfig, peekDurableConfigs } from './agent-config';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { agentInputReadiness } from './clubhouse-mcp/tools/agent-lifecycle';
import { isDispatcherTarget } from './clubhouse-mcp/tools/dispatcher-delivery';
import { onAgentInputReady } from './agent-input-ready';
import { heldAgentIdentityKey, readHeldAgentIdentity, type HeldAgentIdentity } from './held-agent-identity';

export type HeldMessageTarget = HeldAgentIdentity;
export interface HeldMessageRecipient {
  inspect(agentId: string): Promise<HeldMessageTarget | null>;
  current(agentId: string, target: HeldMessageTarget, forInput?: boolean): boolean;
  ready(agentId: string): boolean;
  onReady(listener: (agentId: string) => void): () => void;
}
export const nativeHeldMessageRecipient: HeldMessageRecipient = {
  async inspect(agentId) {
    if (isDispatcherTarget(agentId)) return null;
    for (const project of await peekProjects()) {
      const config = (await peekDurableConfigs(project.path)).find(config => config.id === agentId && !isDisposedAgent(config));
      if (config) { try { return readHeldAgentIdentity(project.path, agentId); } catch { /* telemetry-exempt: unreadable native primary refuses this target without repair. */ return null; } }
    }
    return null;
  },
  current(agentId, target, forInput = true) {
    try {
      if (isDispatcherTarget(agentId)) return false;
      const cached = peekCachedDurableConfig(target.projectPath, agentId), registration = agentRegistry.get(agentId);
      if (cached && heldAgentIdentityKey(cached) !== target.identity || registration && registration.projectPath !== target.projectPath) return false;
      // A passive sleeping scan cannot deliver. Full primary evidence is read
      // for admission, after readiness, and at every native input fence.
      if (!forInput) return true;
      const primary = readHeldAgentIdentity(target.projectPath, agentId);
      return !!primary && canonical(primary) === canonical(target);
    } catch { /* telemetry-exempt: stale or unreadable target evidence refuses input. */ return false; }
  },
  ready(agentId) {
    if (isDispatcherTarget(agentId)) return false;
    const runtime = getAgentRuntime(agentId);
    return agentInputReadiness(agentId) === 'running' && !!runtime?.isRunning()
      && (runtime.kind !== 'chat' || !['starting', 'sleeping', 'error'].includes(runtime.getState()));
  },
  onReady: onAgentInputReady,
};
