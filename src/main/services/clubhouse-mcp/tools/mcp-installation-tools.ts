import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { peekCachedDurableConfigs } from '../../agent-config';
import { resolveAgentConfigTarget } from '../../agent-config-reader';
import { getAgentGrantRevision } from '../../agent-grants-store';
import { agentRegistry } from '../../agent-registry';
import { isDispatcherCoordinatorPath } from '../../dispatcher/dispatcher-paths';
import { projectRegistryMutationState } from '../../project-store';
import { captureRemoteManagementAuthority } from '../../remote-management-authority';
import { installationActions, installationSchema, parseInstallationCall, type InstallationTool } from '../../mcp-installations/selection';
import { resolvedAgentGrantTarget, type ArgTargets } from '../arg-targets';
import { bindingManager } from '../binding-manager';
import { dispatcherGateVersion, isDispatcherAgent } from '../dispatcher-gate';
import { checkToolGrant } from '../grant-check';
import { mcpCallAccess } from '../mcp-call-gate';
import type { ToolGrantDeclaration } from '../tool-grants';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { textResult } from '../tool-result';

const actions: Record<InstallationTool, ToolGrantDeclaration['actions']> = {
  list_mcp_installations: ['agent.read'],
  get_mcp_install_status: ['agent.read'],
  propose_mcp_install: ['agent.configure', 'agent.grant'],
  apply_mcp_install: ['agent.configure', 'agent.grant'],
  check_mcp_install_loaded: ['agent.read'],
  verify_mcp_install: ['agent.read', 'agent.configure'],
  disconnect_mcp_install: ['agent.configure', 'agent.grant'],
  reload_mcp_install: ['agent.restart', 'agent.sleep'],
};

const disabled = 'Installation is not available for this CLI yet.';
const refused = 'Installation request unavailable. Check the selection and permissions.';

async function handle(
  tool: InstallationTool, grant: ToolGrantDeclaration, caller: string, args: Record<string, unknown>,
): Promise<McpToolResult> {
  try {
    const selection = parseInstallationCall(tool, args);
    if (!selection) return textResult('Invalid installation selection.', true);
    const registration = agentRegistry.get(caller);
    const nonce = registration?.nonce;
    const local = () => !!nonce && !!registration && agentRegistry.get(caller) === registration
      && registration.nonce === nonce && isDispatcherAgent(caller) && isDispatcherCoordinatorPath(registration.projectPath)
      && !captureRemoteManagementAuthority() && mcpCallAccess(caller, registration.projectPath) === 'open';
    if (!local()) return textResult(refused, true);
    const registry = projectRegistryMutationState();
    if (registry.pending) return textResult(refused, true);
    const grants = getAgentGrantRevision(caller);
    const gate = dispatcherGateVersion();
    const bindings = bindingManager.getVersion();
    const target = await resolveAgentConfigTarget(selection.agent, selection.project, { strict: true });
    const { agent, project } = target;
    const parts = agent.managed?.mcps;
    if (!local() || project.id !== selection.project || agent.id !== selection.agent || !parts
      || isDisposedAgent(agent) || agent.creation?.state === 'creating'
      || new Set(parts).size !== parts.length || (selection.part && !parts.includes(selection.part))) return textResult(refused, true);
    const inventory = peekCachedDurableConfigs(project.path);
    if (inventory.state === 'too_large') return textResult(refused, true);
    const resolved = await resolvedAgentGrantTarget(caller, agent, project.path);
    if (resolved.kind !== 'agent' || resolved.agentId !== agent.id || resolved.projectPath !== project.path) return textResult(refused, true);
    const targets: ArgTargets = new Map([[grant, [resolved]]]);
    const state = projectRegistryMutationState();
    if (!local() || state.pending || state.generation !== registry.generation
      || gate !== dispatcherGateVersion() || grants !== getAgentGrantRevision(caller)
      || bindings !== bindingManager.getVersion() || !inventory.current()) return textResult(refused, true);
    const check = checkToolGrant(caller, grant, selection, undefined, targets);
    return textResult(check.ok === true || check.reason === 'ask_first' ? disabled : refused, true);
  } catch {
    // telemetry-exempt: no arguments or exceptions in tool errors.
    return textResult(refused, true);
  }
}

/** No CLI can take an installation: a call that passes every check still answers that. */
export function registerMcpInstallationTools(): void {
  for (const tool of Object.keys(installationActions) as InstallationTool[]) {
    const grant: ToolGrantDeclaration = {
      actions: actions[tool], target: 'agent_arg', strictTargets: true,
      from: { args: ['agent'], project: 'project', names: 'registered' },
    };
    const readOnlyHint = grant.actions.every(action => action === 'agent.read');
    const destructiveHint = ['apply_mcp_install', 'disconnect_mcp_install', 'reload_mcp_install'].includes(tool);
    const openWorldHint = ['apply_mcp_install', 'verify_mcp_install', 'disconnect_mcp_install'].includes(tool);
    registerGlobalTool(tool, {
      description: installationActions[tool] + '. Local Dispatcher only. Use exact registered IDs and host-issued references only. '
        + (readOnlyHint ? 'Reads cached evidence.' : 'Requires personal approval in Needs you.')
        + (tool === 'disconnect_mcp_install' ? ' Choose local denial alone or also request revocation of this installation.' : ''),
      annotations: { readOnlyHint, destructiveHint, openWorldHint },
      inputSchema: installationSchema(tool),
    }, (caller, args) => handle(tool, grant, caller, args), { group: 'dispatcher', grant });
  }
}
