import type { InstallationStatus } from '../../../../shared/mcp-installation';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { peekCachedDurableConfigs } from '../../agent-config';
import { resolveAgentConfigTarget, type AgentConfigTarget } from '../../agent-config-reader';
import { getAgentGrantRevision } from '../../agent-grants-store';
import { agentRegistry } from '../../agent-registry';
import { isDispatcherCoordinatorPath } from '../../dispatcher/dispatcher-paths';
import { projectRegistryMutationState } from '../../project-store';
import { captureRemoteManagementAuthority } from '../../remote-management-authority';
import {
  installationActions, installationReviews, installationSchema, parseInstallationCall,
  type EntrySurface, type InstallationReviews, type InstallationTool, type Preview, type Selection,
} from '../../mcp-installations/review';
import { resolvedAgentGrantTarget, type ArgTargets } from '../arg-targets';
import { bindingManager } from '../binding-manager';
import { dispatcherGateVersion, isDispatcherAgent } from '../dispatcher-gate';
import { checkToolGrant } from '../grant-check';
import { mcpCallAccess } from '../mcp-call-gate';
import type { ToolGrantDeclaration } from '../tool-grants';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';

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

interface Result {
  readonly status?: InstallationStatus;
  readonly rows?: readonly { part: string; status: InstallationStatus }[];
  readonly staged?: boolean;
  readonly deniedLocally?: boolean;
}

/** Main-owned immutable lookup. Resolve every reference within this assignment.
 * Bind the complete definition, settings, slot and grant to the revision. The host
 * advances epoch even for identical reattachments following abandonment. */
export interface InstallationToolHost {
  prepare(tool: InstallationTool, selection: Selection, target: AgentConfigTarget): {
    readonly tool: InstallationTool;
    readonly selection: Selection;
    readonly epoch: number;
    readonly revision: number;
    /** Approved display fields only. Never copy arguments or credential material. */
    readonly preview: Preview;
    readonly enter?: EntrySurface;
    current(): boolean;
    /** Check current under the lifecycle writer at each dispatch and publication.
     * Read operations consult cached evidence only. A revoke schedules the exact
     * installation job, preserving its request ID across eligible retries. */
    perform(current: () => boolean): Promise<Result>;
  } | undefined;
}

const disabled = 'Installation is not available for this CLI yet.';
const refused = 'Installation request unavailable. Check the selection and permissions.';

function reply(text: string, error = false): McpToolResult {
  return { content: [{ type: 'text', text }], ...(error && { isError: true }) };
}

function health(status: InstallationStatus | undefined) {
  if (!status) throw new Error(refused);
  const { configuration, transport, authority, provider, identity, revocation } = status;
  if (!['absent', 'staged', 'restart_required', 'current', 'blocked', 'unsupported'].includes(configuration)
    || !['offline', 'starting', 'connected', 'failed'].includes(transport)
    || !['disabled', 'needs_sign_in', 'ready', 'locked', 'quarantined', 'disconnected'].includes(authority)
    || !['pending', 'loaded', 'missing', 'not_confirmed'].includes(provider)
    || !['unknown', 'match', 'mismatch', 'stale'].includes(identity)
    || !['pending', 'confirmed', 'unconfirmed'].includes(revocation)) throw new Error(refused);
  return { configuration, transport, authority, provider, identity, revocation };
}

function projectResult(tool: InstallationTool, selection: Selection, parts: readonly string[], result: Result) {
  if (tool === 'list_mcp_installations') {
    if (!Array.isArray(result.rows)) throw new Error(refused);
    return result.rows.map(({ part, status }) => {
      if (!parts.includes(part) || !parseInstallationCall('get_mcp_install_status', { ...selection, part })) throw new Error(refused);
      return { part, ...health(status) };
    });
  }
  if (tool === 'propose_mcp_install' && result.staged === true) return { configuration: 'staged' };
  const status = health(result.status);
  if (tool === 'check_mcp_install_loaded') return { provider: status.provider };
  if (tool === 'verify_mcp_install') return { identity: status.identity };
  if (tool === 'disconnect_mcp_install') {
    return {
      local: result.deniedLocally === true ? 'denied' : 'unconfirmed',
      revocation: selection.mode === 'local' ? 'not_requested' : status.revocation,
    };
  }
  if (tool !== 'get_mcp_install_status') throw new Error(refused);
  return status;
}

async function handle(
  tool: InstallationTool, grant: ToolGrantDeclaration, caller: string, args: Record<string, unknown>,
  host: InstallationToolHost | undefined, reviews: InstallationReviews,
): Promise<McpToolResult> {
  try {
    const selection = parseInstallationCall(tool, args);
    if (!selection) return reply('Invalid installation selection.', true);
    const registration = agentRegistry.get(caller);
    const nonce = registration?.nonce;
    const local = () => !!nonce && !!registration && agentRegistry.get(caller) === registration
      && registration.nonce === nonce && isDispatcherAgent(caller) && isDispatcherCoordinatorPath(registration.projectPath)
      && !captureRemoteManagementAuthority() && mcpCallAccess(caller, registration.projectPath) === 'open';
    if (!local()) return reply(refused, true);
    const registry = projectRegistryMutationState();
    if (registry.pending) return reply(refused, true);
    const grants = getAgentGrantRevision(caller);
    const gate = dispatcherGateVersion();
    const bindings = bindingManager.getVersion();
    const target = await resolveAgentConfigTarget(selection.agent, selection.project, { strict: true });
    const { agent, project } = target;
    const parts = agent.managed?.mcps;
    if (!local() || project.id !== selection.project || agent.id !== selection.agent || !parts
      || isDisposedAgent(agent) || agent.creation?.state === 'creating'
      || new Set(parts).size !== parts.length || (selection.part && !parts.includes(selection.part))) return reply(refused, true);
    const inventory = peekCachedDurableConfigs(project.path);
    if (inventory.state === 'too_large') return reply(refused, true);
    const resolved = await resolvedAgentGrantTarget(caller, agent, project.path);
    if (resolved.kind !== 'agent' || resolved.agentId !== agent.id || resolved.projectPath !== project.path) return reply(refused, true);
    const targets: ArgTargets = new Map([[grant, [resolved]]]);
    const permission = () => {
      const state = projectRegistryMutationState();
      if (!local() || state.pending || state.generation !== registry.generation
        || gate !== dispatcherGateVersion() || grants !== getAgentGrantRevision(caller)
        || bindings !== bindingManager.getVersion() || !inventory.current()) return 'deny';
      const check = checkToolGrant(caller, grant, selection, undefined, targets);
      return check.ok === true ? 'allow' : check.reason === 'ask_first' ? 'ask' : 'deny';
    };
    const initial = permission();
    if (initial === 'deny') return reply(refused, true);
    const unsupported = tool === 'apply_mcp_install' || tool === 'reload_mcp_install';
    if (!host) return reply(disabled, true);
    const plan = host.prepare(tool, selection, target);
    if (!plan) return reply(unsupported ? disabled : refused, true);
    const { epoch, revision, enter } = plan;
    if (plan.tool !== tool || plan.selection !== selection || !Number.isSafeInteger(epoch) || epoch < 1
      || !Number.isSafeInteger(revision) || revision < 1 || (enter && !selection.secretRef)) return reply(refused, true);
    const current = () => plan.epoch === epoch && plan.revision === revision && plan.current() === true
      && permission() === initial;
    if (!current()) return reply(refused, true);
    if (initial === 'ask' || grant.actions.some(action => action !== 'agent.read')) {
      const preview = plan.preview;
      const notice = unsupported ? disabled : tool !== 'disconnect_mcp_install' ? undefined
        : selection.mode === 'local' ? 'Stop local use only.'
          : 'Stop local use and request revocation for this installation. Remote completion requires a verified receipt.';
      const decision = reviews.request({
        caller, selection, tool, enter, current,
        preview: notice ? { ...preview, changes: [...preview.changes, notice] } : preview,
        binding: [registration, nonce, grants, gate, bindings, initial, registry.generation, project.path,
          agent.createdAt, agent.managed?.updatedAt, agent.orchestrator, epoch, revision, ...parts],
      });
      if (decision === 'pending') return reply('Waiting for your review in Needs you. Retry the same selection after approval.');
      if (decision !== 'approved') return reply(refused, true);
    }
    if (!current()) return reply(refused, true);
    if (unsupported) return reply(disabled, true);
    const result = await plan.perform(current);
    if (!current()) return reply(refused, true);
    return reply(JSON.stringify(projectResult(tool, selection, parts, result)));
  } catch {
    // telemetry-exempt: no arguments, host exceptions or transport details in tool errors.
    return reply(refused, true);
  }
}

/** A host without an installation backend cannot stage changes or run a route. */
export function registerMcpInstallationTools(host?: InstallationToolHost, reviews = installationReviews): void {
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
    }, (caller, args) => handle(tool, grant, caller, args, host, reviews), { group: 'dispatcher', grant });
  }
}
