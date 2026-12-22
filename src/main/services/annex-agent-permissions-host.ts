/** An agent's permission rules, changed from another computer. */
import { isPermissionRules } from '../../shared/permission-rules';
import { captureAgentPermissions } from './agent-permissions-source';
import { agentFileHost, readProjects, type AgentFileProjects } from './annex-agent-file-host';
import { AGENT_PERMISSIONS_ERROR_PREFIX as PREFIX, isAgentPermissionsChange, isAgentPermissionsTarget, isAgentPermissionsView, permissionsMessageFits,
  type AgentPermissionsTarget, type AgentPermissionsView, type AgentPermissionsSummary, type AgentPermissionsResult } from '../../shared/remote-agent-permissions';

function areRules(content: string): boolean {
  try { return isPermissionRules(JSON.parse(content)); } catch { return false; /* telemetry-exempt: text that is not JSON is refused as invalid rules. */ }
}

export function createAnnexAgentPermissions(overrides: { projects?: AgentFileProjects; capture?: typeof captureAgentPermissions } = {}) {
  const open = overrides.capture ?? captureAgentPermissions;
  const { read, operations } = agentFileHost<AgentPermissionsTarget, AgentPermissionsView, AgentPermissionsSummary, AgentPermissionsResult, Awaited<ReturnType<typeof open>>>({
    prefix: PREFIX, projects: overrides.projects ?? readProjects, readOnly: 'unsupported',
    open: (projectPath, target, current) => open(projectPath, target.agentId, current),
    isTarget: isAgentPermissionsTarget, isChange: isAgentPermissionsChange, isView: isAgentPermissionsView,
    fits: permissionsMessageFits, refuseText: content => areRules(content) ? undefined : 'invalid_rules',
    // Rules may change while the agent runs. What its provider supports is for the source to say.
    check: (source, content) => { source.validate(content); },
    write: (source, content, fence) => source.replace(content, fence),
  });
  return { read, operations };
}
