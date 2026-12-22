/** Main-owned adapter: resolves catalog pins and owner evidence, never renderer execution inputs. */
import { randomUUID } from 'node:crypto';
import type { InstallationOwner } from '../../../shared/mcp-installation';
import type { ManagedPluginMcpGovernanceStatus } from '../../../shared/managed-agents-types';
import { managedPluginSelections } from '../../../shared/managed-agents-types';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { currentSettingsOrigin } from '../settings-audit';
import { resolveManagedRuntimePreference } from './runtime-preference';
import type { LoadedPluginEntry } from './projection';
import type { ManagedAgentsDeps } from './service';
import { PluginMcpGovernance, type PluginMcpGovernanceInput } from './plugin-mcp-governance';

export function createPluginMcpHost(deps: ManagedAgentsDeps, readBundle: (id: string) => Promise<LoadedPluginEntry>) {
  const ledger = new PluginMcpGovernance();
  // A new host writer boot deliberately starts unapproved. Nothing is read from portable state.
  const boot = randomUUID();
  const owners = new Map<string, InstallationOwner>();
  const contexts = new Map<string, string>();
  const targetKey = (projectPath: string, agentId: string) => canonicalHash([projectPath, agentId]);
  const unavailable = () => new Error('Bundled MCP governance evidence is unavailable.');
  const human = () => { if (currentSettingsOrigin().surface !== 'ui') throw new Error('Bundled MCP review requires the host human window.'); };

  function retirePluginMcpTarget(projectPath: string, agentId: string): void {
    const owner = owners.get(targetKey(projectPath, agentId));
    if (owner) ledger.retire(owner);
  }

  async function inputs(projectPath: string, agentId: string, caller: string): Promise<PluginMcpGovernanceInput[]> {
    if (!/^renderer:[0-9]+$/.test(caller)) throw unavailable();
    try {
      const current = await deps.pluginConsumerFence?.();
      if (!current || !deps.listProjectsChecked || !deps.listAgentsChecked) throw unavailable();
      const projects = await deps.listProjectsChecked({ strict: true });
      const registrations = projects.projects.filter(entry => entry.path === projectPath);
      const project = registrations[0];
      if (!projects.readable || registrations.length !== 1 || !project?.id
        || projects.projects.filter(entry => entry.id === project.id).length !== 1) throw unavailable();
      const read = await deps.listAgentsChecked(projectPath, { strict: true });
      const matches = read.agents.filter(entry => entry.id === agentId && !entry.disposedAt);
      if (!read.readable || matches.length !== 1 || !matches[0].managed
        || ![1, 2].includes(matches[0].managed.version)) throw unavailable();
      const agent = matches[0];
      const owner: InstallationOwner = { hostInstance: boot, projectRegistration: project.id,
        agentIncarnation: canonicalHash([agent.id, agent.createdAt, agent.worktreePath ?? null]) };
      const key = targetKey(projectPath, agentId), previous = owners.get(key);
      if (previous && canonicalHash(previous) !== canonicalHash(owner)) ledger.retire(previous);
      owners.set(key, owner);
      const provider = await deps.resolveProvider?.(projectPath, agent.orchestrator) ?? agent.orchestrator;
      if (!provider) throw unavailable();
      const runtime = resolveManagedRuntimePreference(provider, agent.runtimeMode);
      const context = canonicalHash([provider, runtime.mode, runtime.driver ?? null, agent.lastSessionId ?? null, agent.managed!.plugins ?? []]);
      if (contexts.has(key) && contexts.get(key) !== context) ledger.retire(owner);
      contexts.set(key, context);
      const result: PluginMcpGovernanceInput[] = [];
      for (const selection of managedPluginSelections(agent.managed!.plugins)) {
        const bundle = await readBundle(selection.id);
        if ('missing' in bundle || 'corrupt' in bundle) throw unavailable();
        if (bundle.payload.scope.kind === 'project' && bundle.payload.scope.projectId !== project.id) throw unavailable();
        for (const child of bundle.children) {
          if ('corrupt' in child) throw unavailable();
          if (child.kind !== 'mcp') continue;
          result.push({ owner, agentId, session: `${boot}:${caller}`, provider, runtime: runtime.mode, driver: runtime.driver ?? null,
            // Includes execution policy and current owner settings; native current() also fences grants/defaults.
            authorizationDigest: canonicalHash({ agent, runtime }), pluginId: bundle.id, pluginRevision: bundle.revision,
            pluginSha256: canonicalHash(bundle.payload), constituentKey: child.constituent.key,
            childId: child.constituent.assetId, childRevision: child.constituent.revision, childSha256: child.constituent.sha256,
            definition: child.payload,
            // No bundled secret-setting route exists. Missing bindings are explicit and cannot imply permission.
            bindingVersions: Object.fromEntries((child.payload.envVars ?? []).map(name => [name, 'unbound'])),
            enabled: selection.enabled, excluded: selection.excludedConstituents.includes(child.constituent.key), current });
        }
      }
      current();
      return result;
    } catch { // telemetry-exempt: retire before returning a payload-free unavailable status
      retirePluginMcpTarget(projectPath, agentId);
      throw unavailable();
    }
  }

  async function selected(projectPath: string, agentId: string, pluginId: string, constituentKey: string, caller: string) {
    const rows = await inputs(projectPath, agentId, caller);
    const input = rows.find(row => row.pluginId === pluginId && row.constituentKey === constituentKey);
    if (!input) { retirePluginMcpTarget(projectPath, agentId); throw unavailable(); }
    return input;
  }

  return {
    retirePluginMcpTarget,
    retirePluginMcp: (pluginId: string) => ledger.retirePlugin(pluginId),
    invalidatePluginMcps: () => ledger.invalidate(),
    invalidatePluginMcp: (pluginId: string) => ledger.invalidate(pluginId),
    async listPluginMcpGovernance(projectPath: string, agentId: string, caller: string): Promise<ManagedPluginMcpGovernanceStatus[]> {
      return (await inputs(projectPath, agentId, caller)).map(input => ledger.status(input));
    },
    async proposePluginMcp(projectPath: string, agentId: string, pluginId: string, constituentKey: string, caller: string) {
      human(); return ledger.propose(await selected(projectPath, agentId, pluginId, constituentKey, caller));
    },
    async reviewPluginMcp(projectPath: string, agentId: string, pluginId: string, constituentKey: string, recordId: string, digest: string, caller: string) {
      human(); return ledger.review(await selected(projectPath, agentId, pluginId, constituentKey, caller), recordId, digest);
    },
    async revokePluginMcp(projectPath: string, agentId: string, pluginId: string, constituentKey: string, recordId: string, caller: string) {
      human(); return ledger.revoke(await selected(projectPath, agentId, pluginId, constituentKey, caller), recordId);
    },
  };
}
