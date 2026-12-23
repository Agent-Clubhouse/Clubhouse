import type { HostOperationAdmission, HostOperationReceipt } from './remote-host-operation';
import { isRecord, onlyKeys } from './records';
import { agentFileContract, isAgentFileSource, isAgentFileTarget, isBoundedText, isNamedAgentFileTarget, sameAgentFileTarget,
  type AgentFileChange, type AgentFileSource, type AgentFileSummary, type AgentFileTarget, type AgentFileView } from './remote-agent-file';

/** Full ordinary existing SKILL.md only. */
export const AGENT_PROVIDER_SKILLS_LIMITS = { textBytes: 32 * 1024, encodedBytes: 256 * 1024 } as const;
export type AgentProviderSkillsAgent = AgentFileTarget;
export interface AgentProviderSkillsTarget extends AgentProviderSkillsAgent { name: string }
export type AgentProviderSkillsSource = AgentFileSource;
export type AgentProviderSkillsView = AgentFileView<AgentProviderSkillsTarget, AgentProviderSkillsSource, 'agent_running'>;
export type AgentProviderSkillsChange = AgentFileChange<AgentProviderSkillsTarget>;
/** Controller IPC only. The document proof never belongs in a host HTTP body. */
export type LocalAgentProviderSkillsView = AgentProviderSkillsView & { readProof: string };
export type LocalAgentProviderSkillsChange = AgentProviderSkillsChange & { readProof: string };
export type AgentProviderSkillsSummary = AgentFileSummary<AgentProviderSkillsSource>;
export interface AgentProviderSkillsResult { saved: true }
export type AgentProviderSkillsAdmission = HostOperationAdmission<AgentProviderSkillsSummary>;
export type AgentProviderSkillsReceipt = HostOperationReceipt<AgentProviderSkillsTarget, AgentProviderSkillsResult>;

export const isProviderSkillName = (value: unknown): value is string => typeof value === 'string'
  && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$/.test(value) && !/[. ]$/.test(value) && value !== '.' && value !== '..';
const isSkillTarget = (value: unknown): value is AgentProviderSkillsTarget => isNamedAgentFileTarget(value, isProviderSkillName);
const sameSkillTarget = (a: AgentProviderSkillsTarget, b: AgentProviderSkillsTarget): boolean => sameAgentFileTarget(a, b) && a.name === b.name;
export const AGENT_PROVIDER_SKILLS = agentFileContract<AgentProviderSkillsTarget, AgentProviderSkillsSource, 'agent_running', AgentProviderSkillsResult>({
  prefix: 'agent_provider_skills', bytes: AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes,
  isTarget: isSkillTarget, sameTarget: sameSkillTarget,
  isText: (value): value is string => isBoundedText(value, AGENT_PROVIDER_SKILLS_LIMITS.textBytes), readOnly: 'agent_running',
  isPathOf: (relative, { name }) => relative.replace(/\\/g, '/').endsWith(`/${name}/SKILL.md`),
});

/** Names in the selected provider's disk folder; these do not attest loading/use. */
export interface AgentProviderSkillsInventory {
  version: 1; target: AgentProviderSkillsAgent; provider: string; relative: string; scope: 'agent-worktree' | 'shared-project-root';
  rows: Array<{ name: string; managed: boolean }>; total: number; omitted: number;
}
export function isAgentProviderSkillsInventory(value: unknown, target: AgentProviderSkillsAgent): value is AgentProviderSkillsInventory {
  if (!isRecord(value) || !onlyKeys(value, ['version', 'target', 'provider', 'relative', 'scope', 'rows', 'total', 'omitted']) || value.version !== 1
    || !isAgentFileTarget(value.target) || !sameAgentFileTarget(value.target, target)
    || !isAgentFileSource(value) || !Array.isArray(value.rows) || value.rows.length > 200 || !Number.isSafeInteger(value.total) || Number(value.total) < 0 || Number(value.total) > 4096
    || value.rows.length > Number(value.total) || value.omitted !== Number(value.total) - value.rows.length) return false;
  return value.rows.every(row => isRecord(row) && onlyKeys(row, ['name', 'managed']) && isProviderSkillName(row.name) && typeof row.managed === 'boolean')
    && new Set(value.rows.map(row => row.name)).size === value.rows.length;
}
