/** Ordinary existing provider skill files of an agent, listed and changed from another computer. */
import { captureAgentProviderSkillFile, captureAgentProviderSkills } from './agent-provider-skills-files';
import { HostOperationError } from './annex-host-operations';
import { agentFileHost, readProjects, replaceExistingFile, requireStopped, type AgentFileProjects } from './annex-agent-file-host';
import { isAgentProviderSkillsChange, isAgentProviderSkillsTarget, isAgentProviderSkillsView,
  isAgentProviderSkillsAgent, isAgentProviderSkillsInventory, AGENT_PROVIDER_SKILLS_ERROR_PREFIX as PREFIX,
  type AgentProviderSkillsAgent, type AgentProviderSkillsInventory, type AgentProviderSkillsTarget,
  type AgentProviderSkillsView, type AgentProviderSkillsSummary, type AgentProviderSkillsResult } from '../../shared/remote-agent-provider-skills';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const defaults = { projects: readProjects as AgentFileProjects, capture: captureAgentProviderSkillFile, inventory: captureAgentProviderSkills };

export function createAnnexAgentProviderSkills(overrides: Partial<typeof defaults> = {}) {
  const deps = { ...defaults, ...overrides };
  const { read, operations, inProject } = agentFileHost<AgentProviderSkillsTarget, AgentProviderSkillsView, AgentProviderSkillsSummary, AgentProviderSkillsResult, Awaited<ReturnType<typeof deps.capture>>>({
    prefix: PREFIX, projects: deps.projects, readOnly: 'agent_running',
    open: (projectPath, target, current) => deps.capture(projectPath, target.agentId, target.name, current),
    isTarget: isAgentProviderSkillsTarget, isChange: isAgentProviderSkillsChange, isView: isAgentProviderSkillsView,
    check: source => requireStopped(PREFIX, source),
    write: (source, content, fence) => replaceExistingFile(PREFIX, source, content, fence),
  });
  /** The names in the skill folder. They say nothing about what an agent loaded or used. */
  async function inventory(target: AgentProviderSkillsAgent, owner: string, current: () => void) {
    if (!owner) return reject('authorization_revoked');
    current();
    if (!isAgentProviderSkillsAgent(target)) return reject('invalid');
    const source = await inProject(target, current, projectPath => deps.inventory(projectPath, target.agentId, current));
    try {
      const data: AgentProviderSkillsInventory = { version: 1, target: structuredClone(target), provider: source.provider,
        relative: source.relative, scope: source.scope, rows: source.rows, total: source.total, omitted: source.omitted };
      if (!isAgentProviderSkillsInventory(data, target)) return reject('unavailable');
      return { data, assertRecoveryCurrent: source.current };
    } finally { await source.close(); }
  }
  return { read, inventory, operations };
}
