/** What an agent's setup comes to for the CLI it runs on: its instructions, skills, MCP servers and settings. */
import { accessLevelsFor, isAccessLevel, startableAccess } from '../../../shared/agent-access';
import {
  CLUBHOUSE_MCP_PART_ID, type ExecutionPlanDigest, GRANT_GATED_SKILL_IDS, type ManagedAgentSetup, type ManagedMcpContent,
  type ManagedPluginProjectionSummary, type ManagedSettingsRow, type ManagedSkillContent,
} from '../../../shared/managed-agents-types';
import { managedSettingsSummary } from '../../../shared/managed-settings-summary';
import { resolveOrchestrationPolicy } from '../../../shared/orchestration-policy';
import { skillsFolderOf } from '../../../shared/skills-folder';
import type { DurableAgentConfig, McpServerDef } from '../../../shared/types';
import { replaceManagedWildcards } from '../../../shared/wildcard-replacer';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { resolveLaunchRuntimePreference } from '../agent-runtime/launch-runtime-preference';
import { buildWildcardContext } from '../agent-wildcards';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { composeInstructions } from '../asset-catalog/composer';
import { agentAccess } from '../free-agent-settings';
import { withCodexHelperNote } from './codex-helper-note';
import { instructionsFileRel } from './delivery-files';
import { helperTemplateFor } from './helpers';
import { ManagedError } from './managed-errors';
import { type LoadedPluginEntry, loadStandaloneParts, planManagedPluginProjection } from './projection';
import type { ManagedAgentsService } from './service';
import { withClubhouseSetup } from './setup-lists';
import { ManagedStartRefused } from './start-refused';

export interface Resolved {
  blocks: Array<{ id: string; name: string; builtin: boolean; revision: number; content: string; pluginId?: string; constituentKey?: string }>;
  /** `retiredCopy`: the person's copy of a retired built-in (D99), which a project's own folder still wins over (D74). */
  skills: Array<{ id: string; name: string; revision: number; builtin: boolean; retiredCopy?: true; content: ManagedSkillContent; pluginId?: string; constituentKey?: string; contributors?: string[] }>;
  /** `droppedEnvValues`: env names the part stored literal values for, which now come from the environment (D46). */
  mcps: Array<{ id: string; name: string; revision: number; builtin: boolean; content: ManagedMcpContent; droppedEnvValues: string[] }>;
  missing: string[];
  /**
   * Grant-gated built-ins not delivered because a skill the person chose
   * installs to the same folder (#3344, like D75): the person's skill wins.
   */
  grantedSkipped?: Array<{ name: string; folder: string; keptName: string }>;
  /** Canonical desired projection, including known-empty plugin selections (#6004). */
  pluginProjection?: ManagedPluginProjectionSummary;
  /** Content-addressed digest of the resolved canonical projection plan. */
  executionPlanDigest?: ExecutionPlanDigest;
  /** Opaque plan digest hex string included in setupFingerprint when any plugin is enabled. */
  pluginPlan?: string;
}

/**
 * Built-in skills an agent gets from what it may do, never from its setup
 * (#3344): prepare-handoff while it holds handoff.offer. Set at startup from
 * the grants; none until then, and none without an agent (a template).
 */
let grantedSkills: (agent: DurableAgentConfig) => readonly string[] = () => [];
/** Synchronous final-boundary check; delivery still resolves these normally. */
export function managedGrantedSkillIds(agent: DurableAgentConfig): readonly string[] { return grantedSkills(agent); }
export function setGrantedSkills(provider: (agent: DurableAgentConfig) => readonly string[]): () => void {
  grantedSkills = provider;
  return () => { if (grantedSkills === provider) grantedSkills = () => []; };
}

/** "<A> uses <folder>/, so the built-in <B> isn't delivered. Rename one to get both." */
export function grantedSkippedNote(skipped: { name: string; folder: string; keptName: string }): string {
  return `${skipped.keptName} uses ${skipped.folder}/, so the built-in ${skipped.name} skill isn't delivered. Rename one to get both.`;
}

export async function resolveSetup(
  service: ManagedAgentsService,
  saved: ManagedAgentSetup,
  agent?: DurableAgentConfig,
  opts?: { projectPath?: string; provider?: OrchestratorProvider },
): Promise<Resolved> {
  // Both sides of the delivery fingerprint (delivered and current) resolve here,
  // so a setup saved before the Clubhouse part was required fingerprints the same.
  const base = withClubhouseSetup(saved);
  // A setup never chooses a grant-gated skill: what the agent may do decides it, after the person's own skills.
  const setup = { ...base, skills: base.skills.filter((id) => !GRANT_GATED_SKILL_IDS.includes(id)) };
  const granted = agent ? grantedSkills(agent).filter((id) => GRANT_GATED_SKILL_IDS.includes(id)) : [];
  const out: Resolved = await loadStandaloneParts(setup, (id) => service.headContent(id));
  const plugins = setup.plugins ?? [];
  // A resolved managed setup has known desired evidence even after its final plugin is removed.
  const loadedPlugins = new Map<string, LoadedPluginEntry>();
  for (const selection of plugins) {
    if (!loadedPlugins.has(selection.id)) {
      loadedPlugins.set(selection.id, service.readPluginBundle ? await service.readPluginBundle(selection.id) : { missing: true });
    }
  }
  const projectId = service.projectIdForPath
    ? await service.projectIdForPath(opts?.projectPath ?? '', agent?.worktreePath)
    : undefined;
  const targetProvider = opts?.provider?.id ?? agent?.orchestrator ?? 'claude-code';
  const renderInstructions = opts?.projectPath && agent
    ? (raw: string) => withCodexHelperNote(replaceManagedWildcards(raw, wildcardContextFor(opts.projectPath!, agent)), agent, targetProvider)
    : undefined;
  const conventions = opts?.provider?.conventions;
  const completeProjectionConventions = conventions && typeof conventions.configDir === 'string'
    && typeof conventions.legacyInstructionsFile === 'string'
    && (typeof conventions.skillsRoot === 'string' || typeof conventions.skillsDir === 'string');
  if (opts?.provider && !completeProjectionConventions && plugins.length > 0) {
    throw new ManagedStartRefused('plugin_projection_blocked', 'Managed plugin delivery requires complete provider projection conventions.');
  }
  // A plugin setup from a newer app may mean something this one can't read, so it is never delivered in part.
  if (plugins.length > 0 && opts?.projectPath && agent?.managed && agent.managed.version !== 1 && agent.managed.version !== 2) {
    throw new ManagedError('invalid', 'This managed setup version is unsupported.');
  }
  const plan = planManagedPluginProjection({
    standaloneBlocks: out.blocks,
    standaloneSkills: out.skills,
    standaloneMcps: out.mcps,
    selections: plugins,
    loadedPlugins,
    target: {
      provider: targetProvider,
      runtime: resolveLaunchRuntimePreference(targetProvider, agent?.runtimeMode).mode,
      ...(opts?.provider && completeProjectionConventions && {
        conventions: {
          instructionsFile: instructionsFileRel(opts.provider),
          skillsRoot: skillsFolderOf(opts.provider.conventions),
        },
      }),
    },
    projectId,
    ...(renderInstructions && { renderInstructions }),
  });
  out.blocks = plan.blocks;
  out.skills = plan.skills;
  // Bundled plugin MCPs never enter out.mcps in Phase 1B.
  out.mcps = plan.mcps;
  out.pluginProjection = plan.summary;
  out.executionPlanDigest = plan.executionPlanDigest;
  // Canonical plugin plan identity independent of worktree wildcard expansion or provider conventions,
  // so deliverManagedSetup and statusFor/resolveSetupForStatus always compute identical fingerprints (#6004).
  const enabledPlugins = plan.summary.plugins.filter((p) => p.enabled);
  if (enabledPlugins.length > 0) {
    out.pluginPlan = canonicalHash(enabledPlugins.map((p) => ({
      id: p.id,
      revision: p.revision,
      bundleSha256: p.bundleSha256,
      excludedConstituents: p.excludedConstituents,
      constituents: plan.summary.constituents
        .filter((c) => c.pluginId === p.id)
        .map((c) => ({
          key: c.constituentKey,
          assetId: c.constituentAssetId,
          revision: c.constituentRevision,
          sha256: c.sha256,
          selected: c.selected,
        })),
    })));
  }
  for (const id of granted) {
    const head = await service.headContent(id);
    if (!head || head.content.kind !== 'skill') { out.missing.push(id); continue; }
    const folder = head.content.skillName;
    // Two skills never share a folder (D75). The person's standalone or plugin skill wins; the built-in steps aside.
    const kept = out.skills.find((s) => s.content.skillName.toLowerCase() === folder.toLowerCase());
    if (kept) { (out.grantedSkipped ??= []).push({ name: head.entry.name, folder, keptName: kept.name }); continue; }
    out.skills.push({ id, name: head.entry.name, revision: head.entry.headRevision, builtin: true, content: head.content });
  }
  return out;
}

/**
 * The wildcard context for a managed agent's text, the same for delivery and
 * Preview. Only @@AgentName, @@StandbyBranch, @@Path and @@ScratchPath are filled
 * (MANAGED_WILDCARDS): @@SourceControlProvider, @@BuildCommand, @@TestCommand
 * and @@LintCommand stay as written (#2902), like @@If blocks (D10) and
 * @@Mission and @@Persona (D60).
 */
export function wildcardContextFor(projectPath: string, agent: DurableAgentConfig) {
  return buildWildcardContext(agent, projectPath);
}

/** The blocks joined in order, wildcards as written. */
export function composeManagedText(resolved: Resolved): string {
  const composed = composeInstructions(resolved.blocks.map((b) => ({ content: b.content })));
  if (composed.ok === false) throw new Error(composed.code);
  return composed.text;
}

/**
 * What the setup renders to, with wildcards filled in for this agent. A Codex
 * helper also gets its tool-access note (#3781). `providerId` is the CLI it
 * starts on; left out, its saved CLI decides.
 */
export async function renderManagedInstructions(projectPath: string, agent: DurableAgentConfig, resolved: Resolved, providerId?: string): Promise<string> {
  return withCodexHelperNote(replaceManagedWildcards(composeManagedText(resolved), wildcardContextFor(projectPath, agent)), agent, providerId);
}

/**
 * Preview's settings summary for an agent: CLI, model, effort, Access,
 * orchestration and helpers. The helper template is named only when
 * it orchestrates; a template that can't be read is left out.
 */
export async function managedSettingsRows(service: ManagedAgentsService, agent: DurableAgentConfig, provider: OrchestratorProvider | undefined, projectPath?: string): Promise<ManagedSettingsRow[]> {
  const helper = !!agent.parentAgentId;
  let helperTemplateName: string | undefined;
  if (resolveOrchestrationPolicy(agent.orchestration, { helper }).orchestrate) {
    try {
      const { templateId } = await helperTemplateFor(service, agent.helperTemplateId);
      helperTemplateName = (await service.getTemplate(templateId)).name;
    } catch {
      // telemetry-exempt: the summary leaves the helper template out.
    }
  }
  // The level the start uses (#3004), as the spawn does: in the terminal the nearest lower level its
  // CLI has a start flag for; in chat the driver's (one without the level asks first). A record saved
  // before #2761 starts as it always did, so it gets no note.
  const access = agentAccess(agent, projectPath);
  const runtime = provider && isAccessLevel(agent.access) ? resolveLaunchRuntimePreference(provider.id, agent.runtimeMode ?? undefined).mode : undefined;
  const startsAt = !provider || !runtime ? access
    : runtime === 'terminal' ? startableAccess(access, provider.id, 'terminal')
      : accessLevelsFor(provider.id, 'chat').includes(access) ? access : 'ask';
  return managedSettingsSummary({
    cliName: provider?.displayName ?? agent.orchestrator,
    model: agent.model,
    effort: agent.effort,
    contextWindow: agent.contextWindow,
    access,
    isolateMcps: agent.isolateMcps,
    ...(agent.sandbox && { sandbox: agent.sandbox }),
    ...(agent.approvalPolicy && { approvalPolicy: agent.approvalPolicy }),
    ...(startsAt !== access && { accessStartsAt: { level: startsAt, runtime: runtime! } }),
    orchestration: agent.orchestration,
    helperTemplateName,
    helper,
  });
}

/** The MCP servers a managed agent gets, as the providers' launch code takes them. The Clubhouse bridge is separate. */
export function mcpServersOf(resolved: Resolved): Record<string, McpServerDef> {
  const servers: Record<string, McpServerDef> = {};
  for (const mcp of resolved.mcps) {
    if (mcp.id === CLUBHOUSE_MCP_PART_ID || mcp.content.serverKey === 'clubhouse') continue;
    const c = mcp.content;
    const def: McpServerDef = c.transport === 'stdio'
      ? { command: c.command, ...(c.args && c.args.length > 0 && { args: [...c.args] }) }
      : { type: c.transport, url: c.url };
    // Names only: values come from the signed-in environment, never from Clubhouse (D46).
    if (c.envVars && c.envVars.length > 0) def.env_vars = [...c.envVars];
    servers[c.serverKey] = def;
  }
  return servers;
}
