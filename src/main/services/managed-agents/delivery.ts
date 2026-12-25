import { compatibilityReceipt } from './compatibility';
import { beginClubhouseDelivery } from '../clubhouse-owned-files';
import { delivered, failedDeliveries } from './delivery-records';
import { managedPluginSelections } from '../../../shared/managed-agents-types';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
import { hasExecutionPolicy } from '../../../shared/execution-policy';
/**
 * Delivery for Clubhouse-managed agents (#2896). At each session start the
 * agent gets exactly its setup: its instruction blocks joined in order, its
 * skills copied into its own folder, and its MCP servers. Clubhouse adds no
 * instruction text of its own.
 *
 * Works for every CLI and both runtimes because it writes where each CLI
 * already reads (the provider's instructions file, skills folder and MCP
 * file) and hands the MCP servers to the existing launch merge points.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { replaceManagedWildcards } from '../../../shared/wildcard-replacer';
import { appLog } from '../log-service';
import { MAX_QUICK_RUN_CHANGES, type DurableAgentConfig, type McpServerDef, type QuickRunChanges } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import {
  CLUBHOUSE_MCP_PART_ID, GRANT_GATED_SKILL_IDS, type ManagedAgentSetup, type ManagedNativeInputPreflightReport, type ManagedPluginProjectionSummary,
  type ManagedPreview, type ManagedRunningSnapshot,
} from '../../../shared/managed-agents-types';
import { builtinPart, ManagedError, withClubhouseSetup, type ManagedAgentsService } from './service';
import { BUILTIN_BLOCK_IDS, withWorkingIdentity } from './builtins';
import { skillsFolderOf } from '../../../shared/skills-folder';
import { ANTIGRAVITY_PATHS } from '../../../shared/providers/antigravity';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import {
  commitAntigravityInstructions, planAntigravityInstructions, removeAntigravityInstructionsBlock, type AntigravityInstructionsReceipt,
} from './antigravity-instructions';
import { isManagedStartRefused, ManagedStartRefused } from './start-refused';
import { blockingErrorMessage, materializeProjectionSummary } from './projection';
import { enforceNativeInputPreflight, inspectNativeInputs } from './native-preflight';
import { CLAUDE_CODE_ID, COPILOT_ID, copilotRepoInstructions, displayPath, forwardSlashes, instructionsFileRel, isTrackedFile } from './delivery-files';
import {
  composeManagedText, grantedSkippedNote, managedSettingsRows, mcpServersOf, renderManagedInstructions, type Resolved, resolveSetup,
  wildcardContextFor,
} from './resolved-setup';
import { excludePatterns, localSettingsPath, parentInstructionFiles, readLocalSettings, removeManagedClaudeExcludes, writeClaudeExcludes } from './claude-excludes';
import { deliveredBefore, otherSkillFolders, projectOwnSkillNote, projectOwnSkills, writeSkills } from './deliver-skills';
import { mergeAntigravityMcp, planAntigravityMcpMerge, writeMcpFile } from './deliver-mcp';

export { SKILLS_MANIFEST, _setSkillsDeliveryRaceHooksForTesting, managedSkillExcludes, projectOwnSkillNote } from './deliver-skills';
export type { SkillsDeliveryRaceHooks } from './deliver-skills';

export { instructionsFileRel, rootFileCandidates, rootFileExcludes } from './delivery-files';
export { grantedSkippedNote, managedGrantedSkillIds, managedSettingsRows, mcpServersOf, renderManagedInstructions, setGrantedSkills } from './resolved-setup';
export { EXCLUDES_MANIFEST, isSameFolder, parentInstructionFiles, removeManagedClaudeExcludes } from './claude-excludes';
export type { ParentInstructionFile } from './claude-excludes';

// ── Instruction files the CLI reads besides Clubhouse's ────────────────

export interface DeliveryRecord {
  fingerprint: string;
  /** What the session started with, for Preview's "Running now" (D9). Set by a delivery, not by a fingerprint of the current setup. */
  snapshot?: Omit<ManagedRunningSnapshot, 'changes'>;
  /** Parts the setup lists that no longer exist, skipped this start. */
  missing?: number;
  deliveredAt: string;
  /** Skill ids actually written, excluding folders left to the project's own copy. */
  deliveredSkillIds?: string[];
  /** The effective provider actually used, including a project-default provider. */
  provider?: string;
  orchestrator?: string;
  parts: Record<string, { name: string; revision: number }>;
  order: string[];
  /** The launch settings the session started with, to name which one changed. */
  launch?: LaunchSettings;
  /** Antigravity (#3792): the instructions file was within its per-file limit. The aggregate rules budget isn't checked. */
  instructionsLimit?: AntigravityInstructionsReceipt;
  /** Canonical plugin projection receipt, including named inert exclusions/diagnostics (#6004). */
  pluginProjection?: ManagedPluginProjectionSummary;
  /** Native executable-input preflight report recorded for this launch/resume (#6004). */
  nativeInputPreflight?: ManagedNativeInputPreflightReport;
}

/** Settings only a start delivers: launch flags, or the chat session's options. */
interface LaunchSettings {
  /** Omitted on older receipts; null means this launch captured CLI default. */
  contextWindow?: string | null;
  sandbox?: string;
  approvalPolicy?: string;
  model: string | null;
  effort: string | null;
  access: string | null;
  freeAgentMode: boolean | null;
}

/**
 * A stable fingerprint of what a session gets only when it starts: parts,
 * revisions, order, the CLI and the launch settings. Orchestration is left
 * out: the gate and the helper tools read it live (#3197).
 */
export function setupFingerprint(agent: DurableAgentConfig, resolved: ResolvedSetupMetadata): DeliveryRecord {
  const parts: DeliveryRecord['parts'] = {};
  for (const p of [...resolved.blocks, ...resolved.skills, ...resolved.mcps]) parts[p.id] = { name: p.name, revision: p.revision };
  const order = [...resolved.blocks.map((b) => b.id), '|', ...resolved.skills.map((s) => s.id), '|', ...resolved.mcps.map((m) => m.id)];
  const launch: LaunchSettings = {
    ...(agent.sandbox && { sandbox: agent.sandbox }),
    ...(agent.approvalPolicy && { approvalPolicy: agent.approvalPolicy }),
    model: agent.model ?? null, effort: agent.effort ?? null,
    // Access (#2761). Ask first and unset start the same way.
    access: agent.access !== undefined && agent.access !== 'ask' ? agent.access : null,
    freeAgentMode: agent.freeAgentMode ?? null,
  };
  const pluginPlan = resolved.pluginPlan;
  // Preserve fingerprints for default-context launches captured before this field existed.
  const fingerprint = canonicalHash({
    parts,
    order,
    orchestrator: agent.orchestrator ?? null,
    ...launch,
    ...(agent.contextWindow && { contextWindow: agent.contextWindow }),
    ...(pluginPlan && { pluginPlan }),
  });
  launch.contextWindow = agent.contextWindow ?? null;
  return { fingerprint, deliveredAt: new Date().toISOString(), ...(agent.orchestrator && { orchestrator: agent.orchestrator }), parts, order, launch };
}

/** Current grant-gated skills, with evidence only for a current successful delivery. */
export function builtinSkillStatus(resolved: ResolvedSetupMetadata, record?: DeliveryRecord) {
  return resolved.skills.filter((skill) => GRANT_GATED_SKILL_IDS.includes(skill.id)).map((skill) => ({
    id: skill.id,
    name: skill.name,
    ...(record?.deliveredSkillIds?.includes(skill.id) && record.parts[skill.id]?.revision === skill.revision
      && { deliveredAt: record.deliveredAt }),
  }));
}

/**
 * Write a managed agent's setup into its folder before a session starts.
 * Missing parts are skipped and logged, never fatal: a running setup is
 * better than none, and the builder shows what's missing.
 */
export async function deliverManagedSetup(params: {
  service: ManagedAgentsService;
  projectPath: string;
  agent: DurableAgentConfig;
  provider: OrchestratorProvider;
  /** Where a skill folder Clubhouse didn't write is moved before a managed one replaces it. */
  backupRoot?: string;
}): Promise<DeliveryRecord | null> {
  const { service, projectPath, agent, provider } = params;
  if (!agent.managed || !agent.worktreePath) return null;
  const resolved = await resolveSetup(service, agent.managed, agent, { projectPath, provider });
  if (resolved.pluginProjection?.blocked) {
    const nonBudget = resolved.pluginProjection.reasons.filter((r) => r.code !== 'antigravity_instructions_too_large');
    if (nonBudget.length > 0) {
      throw new ManagedStartRefused('plugin_projection_blocked', blockingErrorMessage({ reasons: nonBudget }));
    }
  }
  const servers = mcpServersOf(resolved);
  if (resolved.missing.length > 0) {
    appLog('core:managed', 'warn', 'Managed setup lists parts that no longer exist; skipped', { meta: { agentId: agent.id, missing: resolved.missing.length } });
  }
  const dropped = [...new Set(resolved.mcps.flatMap((m) => m.droppedEnvValues))];
  if (dropped.length > 0) {
    // Names only, never values (D46).
    appLog('core:managed', 'warn', 'MCP parts were stored with env values Clubhouse no longer uses; set these in the environment', { meta: { agentId: agent.id, names: dropped } });
  }
  const instructions = await renderManagedInstructions(projectPath, agent, resolved, provider.id);
  const worktree = agent.worktreePath;
  const antigravity = providerDescriptor(provider.id)?.managedMcpMergeModel === 'shared_user_file';
  const hasPlugins = (agent.managed.plugins?.length ?? 0) > 0;
  const preflightOpts = {
    admittedMcpServers: servers,
    allowUntrackedAntigravityUserMcp: antigravity && !hasPlugins,
  };
  // ALL read-only admission checks run BEFORE any mutating isolation or file write, so ANY refusal
  // (Antigravity 24,001-byte overflow, unisolatable ambient input, or Antigravity MCP ownership conflict)
  // leaves the worktree and backup directory 100% untouched (#3792, #6004).
  const agyInstructions = antigravity ? await planAntigravityInstructions(worktree, instructions) : null;
  const preflightPreview = await inspectNativeInputs(worktree, provider.id, params.backupRoot, preflightOpts);
  if (preflightPreview.status === 'refused') {
    throw new ManagedStartRefused('native_input_unisolated', preflightPreview.refusalMessage ?? 'Unreviewed ambient native executable inputs could not be isolated.');
  }
  if (antigravity) await planAntigravityMcpMerge(worktree, servers);
  // Recorded before the first change to the folder: a start that can't record what it writes
  // changes nothing, and one that fails part way leaves these unverified.
  const writesMcpFile = !antigravity && provider.conventions.settingsFormat !== 'toml';
  const { mcpConfigFile } = provider.conventions;
  const delivery = await beginClubhouseDelivery(worktree, [
    ...(agyInstructions ? [] : [instructionsFileRel(provider)]),
    ...(writesMcpFile && mcpConfigFile ? [forwardSlashes(mcpConfigFile)] : []),
  ]);
  await delivery.verify();
  const nativeInputPreflight = preflightPreview.findings.length > 0
    ? await enforceNativeInputPreflight(worktree, provider.id, params.backupRoot, { ...preflightOpts, beforeRemove: () => delivery.verify() })
    : preflightPreview;
  // Antigravity's MCP file holds the person's servers too: the managed ones are merged in, never written over it.
  // The merge checks before it writes, so it runs before anything else is written.
  if (antigravity) {
    await delivery.verify();
    await mergeAntigravityMcp(worktree, servers);
  }
  let projectOwn: string[];
  try {
    await delivery.verify();
    if (agyInstructions) await commitAntigravityInstructions(agyInstructions);
    else {
      assertRemoteManagementAuthority();
      await provider.writeInstructions(worktree, instructions);
      // So the dispose checks don't count this as the agent's uncommitted work.
      await delivery.record(instructionsFileRel(provider), instructions);
    }
    projectOwn = await writeSkills(worktree, provider, resolved.skills, params.backupRoot);
    for (const skipped of resolved.grantedSkipped ?? []) {
      // Part names and a folder name only.
      appLog('core:managed', 'info', grantedSkippedNote(skipped), { meta: { agentId: agent.id, folder: skipped.folder } });
    }
    for (const folder of projectOwn) {
      // A built-in skill folder name, never project content.
      appLog('core:managed', 'info', `${projectOwnSkillNote(folder)}; its built-in isn't delivered`, { meta: { agentId: agent.id, folder } });
    }
    if (!antigravity) await writeMcpFile(worktree, provider, servers, delivery);
    if (providerDescriptor(provider.id)?.usesClaudeGitExcludes) await writeClaudeExcludes(worktree, provider);
    // Another CLI doesn't read them, so the entries Clubhouse added for Claude Code come out.
    else await removeManagedClaudeExcludes(worktree);
    // The servers Clubhouse merged into Antigravity's MCP file for an earlier start come out, by its receipt; the person's stay.
    if (!antigravity && await fsp.lstat(path.join(worktree, ANTIGRAVITY_PATHS.mcpConfig)).then(() => true, () => false)) {
      const { mergeAntigravityMcpServers } = await import('../../orchestrators/antigravity/mcp-config');
      await mergeAntigravityMcpServers(worktree, {}).catch((err: unknown) => {
        // telemetry-exempt: logged; this CLI's start goes ahead as it did before #3792.
        appLog('core:managed', 'warn', 'Could not take Clubhouse\'s servers out of the Antigravity MCP file', { meta: { agentId: agent.id, error: err instanceof Error ? err.message : String(err) } });
      });
    }
    // Another CLI that doesn't use AGENTS.md cleans up a stale untracked managed AGENTS.md (or strips any legacy Antigravity block from a tracked one). Codex replaces AGENTS.md whole.
    if (!providerDescriptor(provider.id)?.usesAgentsMdInstructions) {
      await removeAntigravityInstructionsBlock(worktree, (rel) => isTrackedFile(worktree, rel)).catch((err: unknown) => {
        // telemetry-exempt: logged; this CLI's start goes ahead as it did before #3792.
        appLog('core:managed', 'warn', 'Could not clean up AGENTS.md from an earlier Antigravity start', { meta: { agentId: agent.id, error: err instanceof Error ? err.message : String(err) } });
      });
    }
  } catch (err) {
    if (!antigravity || isManagedStartRefused(err)) throw err;
    // Part of the setup may be on disk: the start doesn't go ahead on it.
    throw new ManagedStartRefused('antigravity_delivery_incomplete',
      `The agent's setup couldn't be written in full (${err instanceof Error ? err.message : String(err)}), so it did not start. Wake it again.`, { cause: err });
  }
  const record = setupFingerprint(agent, resolved);
  const deliveredSkillFolders = new Set(resolved.skills.filter((sk) => !projectOwn.includes(sk.content.skillName)).map((sk) => sk.content.skillName));
  return {
    ...record,
    provider: provider.id,
    deliveredSkillIds: resolved.skills.filter((sk) => !projectOwn.includes(sk.content.skillName)).map((sk) => sk.id),
    snapshot: {
      deliveredAt: record.deliveredAt,
      instructions,
      rawInstructions: composeManagedText(resolved),
      skills: resolved.skills.map((sk) => sk.name),
      mcps: resolved.mcps.map((m) => m.name),
      settings: await managedSettingsRows(service, agent, provider, params.projectPath),
    },
    ...(resolved.missing.length > 0 && { missing: resolved.missing.length }),
    ...(agyInstructions && { instructionsLimit: agyInstructions.receipt }),
    ...(resolved.pluginProjection && { pluginProjection: materializeProjectionSummary(resolved.pluginProjection, deliveredSkillFolders) }),
    nativeInputPreflight,
  };
}

/** What a quick agent gets from a template (#2893, D25). */
export interface QuickManagedLaunch {
  templateId: string;
  /** The template's blocks, joined and filled in for this quick agent. Goes in the system prompt. */
  instructions: string;
  /** The template's MCP servers, for the launch flags. The Clubhouse bridge is separate, and always added. */
  servers: Record<string, McpServerDef>;
  /** Skills in the template. Not delivered: a quick agent's folder is the project's or another agent's. */
  skippedSkills: number;
  /** Parts the template lists that no longer exist. */
  missing: number;
  /** What this launch added to or left out of the template (#2928). Empty lists when it changed nothing. */
  changes: QuickRunChanges;
}

/**
 * A quick launch's setup: the template's, as a quick agent gets it (the
 * working Identity), with this launch's parts added and left out (#2928,
 * D102). Only parts a person could put in a setup themselves: library parts
 * that exist and aren't retired, never the Clubhouse MCP part left out, and
 * the result passes the checks a saved setup does. No skill is added (a quick
 * agent gets none) and no MCP server for a CLI that takes none at launch.
 * Leaving out a part the template no longer has is nothing to do. Throws
 * before anything starts. The template is only read.
 */
export async function quickRunSetup(
  service: ManagedAgentsService,
  working: Pick<ManagedAgentSetup, 'blocks' | 'skills' | 'mcps' | 'plugins'>,
  choice: { addParts?: string[]; removeParts?: string[] },
  opts: { mcpLaunchFlags?: boolean } = {},
): Promise<{ setup: { blocks: string[]; skills: string[]; mcps: string[] }; changes: QuickRunChanges }> {
  if (managedPluginSelections(working.plugins).length) throw new ManagedError('not_permitted', 'Managed plugins are unsupported for quick runs in Phase 1A. Choose a template without plugin selections.');
  const add = choice.addParts ?? [];
  const remove = choice.removeParts ?? [];
  if (add.length === 0 && remove.length === 0) return { setup: working, changes: { added: [], removed: [] } };
  if (add.length > MAX_QUICK_RUN_CHANGES || remove.length > MAX_QUICK_RUN_CHANGES) {
    throw new ManagedError('invalid', `A quick launch adds or leaves out at most ${MAX_QUICK_RUN_CHANGES} parts.`);
  }
  const live = await service.liveEntries();
  // Either Identity id names the one the quick agent gets.
  const asWorking = (id: string) => (id === BUILTIN_BLOCK_IDS.identity ? BUILTIN_BLOCK_IDS.identityHelper : id);
  const inTemplate = new Set([...working.blocks, ...working.skills, ...working.mcps]);
  if (remove.map(asWorking).includes(CLUBHOUSE_MCP_PART_ID)) throw new ManagedError('invalid', 'The Clubhouse MCP part stays in every setup.');
  // A part the template no longer has (deleted, or taken out since the form opened) is already left out.
  const drop = new Set(remove.map(asWorking).filter((id) => inTemplate.has(id)));
  const setup = {
    blocks: working.blocks.filter((id) => !drop.has(id)),
    skills: working.skills.filter((id) => !drop.has(id)),
    mcps: working.mcps.filter((id) => !drop.has(id)),
  };
  const added: string[] = [];
  for (const raw of add) {
    const id = asWorking(raw);
    const entry = live[id];
    // What a person can add to a setup: a part in the library, not one an app update retired.
    if (!entry || entry.owner.kind !== 'library' || builtinPart(id)?.retired) throw new ManagedError('not_found', 'A part to add isn\'t in the library.');
    if (entry.kind === 'skill') throw new ManagedError('invalid', 'A quick agent gets no skills, since it has no folder of its own.');
    if (entry.kind === 'mcp' && opts.mcpLaunchFlags === false) throw new ManagedError('invalid', 'This CLI reads MCP servers only from the folder\'s own MCP file, so a quick agent can\'t get one added.');
    const list = entry.kind === 'block' ? setup.blocks : entry.kind === 'mcp' ? setup.mcps : null;
    if (!list) throw new ManagedError('not_found', 'A part to add isn\'t in the library.');
    if (!list.includes(id)) list.push(id);
    if ((!inTemplate.has(id) || drop.has(id)) && !added.includes(id)) added.push(id);
  }
  // Left out and added back is no change either way.
  const changes = { added: added.filter((id) => !drop.has(id)), removed: [...drop].filter((id) => !added.includes(id)) };
  // The checks a saved setup passes (parts that exist), so a launch can't do what a save couldn't. Skills
  // aren't checked: a quick agent gets none, and the launch without changes doesn't check them either.
  const checked = await service.checkSetup({ ...setup, skills: [] });
  return { setup: { blocks: checked.blocks, skills: setup.skills, mcps: checked.mcps }, changes };
}

/**
 * Build a quick agent from a template. Nothing is written anywhere: a quick
 * agent runs in the project folder or a durable agent's worktree, whose
 * instruction, skill and MCP files belong to someone else. The instructions
 * reach it through the system prompt every CLI already takes, and the MCP
 * servers through the launch flags, for the CLIs that have them.
 */
export async function quickManagedLaunch(params: {
  service: ManagedAgentsService;
  projectPath: string;
  cwd: string;
  agentId: string;
  agentName: string;
  templateId: string;
  /** The branch checked out in `cwd`, when there is one. */
  branch?: string | null;
  /** This launch's part changes (#2928). */
  addParts?: string[];
  removeParts?: string[];
  /** The CLI takes MCP servers at launch. False: none can be added. */
  mcpLaunchFlags?: boolean;
}): Promise<QuickManagedLaunch> {
  // setupFromTemplate keeps only the parts that still exist, so what it dropped
  // is what's missing: the template's own list minus what came back.
  const template = await params.service.getTemplate(params.templateId);
  if (hasExecutionPolicy(template.settings)) {
    throw new Error('Independent execution settings in a template require a durable agent. Quick templates currently deliver parts only.');
  }
  if (managedPluginSelections(template.setup.plugins).length) throw new ManagedError('not_permitted', 'Managed plugins are unsupported for quick runs in Phase 1A. Choose a template without plugin selections.');
  const { setup: fromTemplate } = await params.service.setupFromTemplate(params.templateId);
  const { setup, changes } = await quickRunSetup(params.service, withWorkingIdentity(fromTemplate), params, { mcpLaunchFlags: params.mcpLaunchFlags });
  const resolved = await resolveSetup(params.service, { version: 1, ...setup });
  const partCount = (s: { blocks: string[]; skills: string[]; mcps: string[] }) => s.blocks.length + s.skills.length + s.mcps.length;
  const dropped = partCount(template.setup) - partCount(fromTemplate);
  const agent: DurableAgentConfig = {
    id: params.agentId, name: params.agentName, color: 'gray', createdAt: new Date().toISOString(),
    worktreePath: params.cwd, ...(params.branch && { branch: params.branch }),
  };
  const text = composeManagedText(resolved);
  const ctx = wildcardContextFor(params.projectPath, agent);
  const rel = path.relative(params.projectPath, params.cwd).replace(/\\/g, '/');
  ctx.agentPath = rel ? `${rel}/` : './';
  if (!params.branch) ctx.standbyBranch = 'the checked-out branch';
  return {
    templateId: params.templateId,
    instructions: replaceManagedWildcards(text, ctx),
    servers: mcpServersOf(resolved),
    skippedSkills: resolved.skills.length,
    missing: dropped + resolved.missing.length,
    changes,
  };
}

/** The exact result an agent gets at its next start, for the builder's Preview. */
export async function previewManagedSetup(params: {
  service: ManagedAgentsService;
  projectPath: string;
  agent: DurableAgentConfig;
  provider: OrchestratorProvider | undefined;
  setup?: ManagedAgentSetup;
  /**
   * An agent with no folder yet (a New agent draft): the checkout its worktree
   * will come from, so Preview can say which built-in skills the project's
   * own committed copy replaces.
   */
  projectOwnFrom?: string;
}): Promise<ManagedPreview> {
  const setup = params.setup ?? params.agent.managed;
  if (!setup) return { instructions: '', blocks: [], skills: [], mcps: [], missing: [] };
  // What it may do decides prepare-handoff (#3344), as at delivery.
  const resolved = await resolveSetup(params.service, setup, params.agent, { projectPath: params.projectPath, provider: params.provider });
  const rawInstructions = composeManagedText(resolved);
  // The same render delivery writes, so Preview matches the file byte for byte.
  const instructions = await renderManagedInstructions(params.projectPath, params.agent, resolved, params.provider?.id);
  const ctx = wildcardContextFor(params.projectPath, params.agent);
  const usage = new Map<string, number>();
  for (const b of resolved.blocks) {
    usage.set(b.id, b.pluginId ? 0 : (await params.service.consumers(b.id)).length);
  }
  let line = 1;
  let rawLine = 1;
  const blocks = resolved.blocks.map((b) => {
    const lines = replaceManagedWildcards(b.content, ctx).split('\n').length;
    const rawLines = b.content.split('\n').length;
    const entry = {
      id: b.id, name: b.name, builtin: b.builtin, usedBy: usage.get(b.id) ?? 0,
      startLine: line, endLine: line + lines - 1,
      rawStartLine: rawLine, rawEndLine: rawLine + rawLines - 1,
    };
    line += lines + 1;
    rawLine += rawLines + 1;
    return entry;
  });
  const conv = params.provider?.conventions;
  const folderRoot = conv ? skillsFolderOf(conv) : 'skills';
  const extra = await outsideTheSetup(params.projectPath, params.agent, params.provider, resolved.skills.map((s) => s.content.skillName));
  const worktree = params.agent.worktreePath;
  const projectOwn = worktree && params.provider
    ? await projectOwnSkills(worktree, params.provider, resolved.skills, await deliveredBefore(path.join(worktree, skillsFolderOf(params.provider.conventions))))
    // Clubhouse never delivers into the project's checkout, so nothing there is its own.
    : params.projectOwnFrom && params.provider
      ? await projectOwnSkills(params.projectOwnFrom, params.provider, resolved.skills, [])
      : new Set<string>();
  const antigravityBudget = providerDescriptor(params.provider?.id)?.managedMcpMergeModel === 'shared_user_file'
    ? resolved.pluginProjection?.antigravityBudget
    : undefined;
  const previewServers = mcpServersOf(resolved);
  const nativeInputPreflight = worktree && params.provider
    ? await inspectNativeInputs(worktree, params.provider.id, undefined, {
        admittedMcpServers: previewServers,
        allowUntrackedAntigravityUserMcp: providerDescriptor(params.provider.id)?.managedMcpMergeModel === 'shared_user_file' && !(setup.plugins?.length),
      })
    : undefined;
  return {
    ...extra,
    instructions,
    rawInstructions,
    settings: await managedSettingsRows(params.service, params.agent, params.provider, params.projectPath),
    blocks,
    skills: resolved.skills.map((s) => ({
      id: s.id, name: s.name, skillName: s.content.skillName, files: s.content.files.length, folder: `${folderRoot}/${s.content.skillName}`.replace(/\\/g, '/'),
      ...(projectOwn.has(s.content.skillName) && { projectOwn: projectOwnSkillNote(s.content.skillName) }),
    })),
    mcps: resolved.mcps.map((m) => ({ id: m.id, name: m.name, serverKey: m.content.serverKey, builtin: m.builtin, ...(m.droppedEnvValues.length > 0 && { droppedEnvValues: m.droppedEnvValues }) })),
    missing: resolved.missing,
    ...(resolved.grantedSkipped?.length && { grantedSkipped: resolved.grantedSkipped.map(grantedSkippedNote) }),
    compatibility: compatibilityReceipt({ desired: resolved.pluginProjection, materialized: delivered.get(params.agent.id)?.pluginProjection,
      running: params.service.isRunning?.(params.agent.id), deliveryFailed: failedDeliveries.has(params.agent.id) }),
    ...(resolved.pluginProjection && { pluginProjection: resolved.pluginProjection }),
    ...(antigravityBudget && { antigravityBudget }),
    ...(nativeInputPreflight && nativeInputPreflight.findings.length > 0 && { nativeInputPreflight }),
  };
}

/**
 * What the CLI reads besides the setup, for Preview: skill folders git tracks
 * (Clubhouse can't move them), parent CLAUDE.md files Claude Code is told
 * not to read, and other instruction files the CLI reads anyway.
 */
type OutsideTheSetup = Pick<ManagedPreview, 'repoSkills' | 'keptSkills' | 'keptSkillsReason' | 'notRead' | 'alsoRead' | 'cliName'>;

async function outsideTheSetup(projectPath: string, agent: DurableAgentConfig, provider: OrchestratorProvider | undefined, skillNames: string[]): Promise<OutsideTheSetup> {
  const worktree = agent.worktreePath;
  if (!worktree || !provider) return {};
  const conv = provider.conventions;
  const folderRoot = skillsFolderOf(conv);
  const { tracked, kept, keptReason } = await otherSkillFolders(worktree, provider, skillNames);
  const out: OutsideTheSetup = { cliName: provider.displayName };
  if (tracked.length > 0) out.repoSkills = tracked.map((n) => `${folderRoot}/${n}`);
  if (kept.length > 0 && keptReason) {
    out.keptSkills = kept.map((n) => `${folderRoot}/${n}`);
    out.keptSkillsReason = keptReason;
  }
  if (provider.id === CLAUDE_CODE_ID) {
    const files = await parentInstructionFiles(worktree);
    const settings = await readLocalSettings(localSettingsPath(worktree, provider));
    const { unmatched } = excludePatterns(files);
    const read = settings ? unmatched : files;
    const excluded = files.filter((f) => !read.includes(f));
    if (excluded.length > 0) out.notRead = excluded.map((f) => displayPath(projectPath, f.path, f.folder));
    if (read.length > 0) out.alsoRead = read.map((f) => displayPath(projectPath, f.path, f.folder));
  } else if (provider.id === COPILOT_ID) {
    const read = await copilotRepoInstructions(worktree, provider);
    if (read.length > 0) out.alsoRead = read;
  }
  return out;
}

export type { Resolved as ResolvedManagedSetup };
export { resolveSetup as resolveManagedSetup };

/** Metadata shape deliberately has no instruction/config/skill-file content. Never pass to delivery. */
export interface ResolvedSetupMetadata {
  blocks: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  skills: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  mcps: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  missing: string[];
  grantedSkipped?: Array<{ name: string; folder: string; keptName: string }>;
  /** Opaque canonical plugin projection digest when any plugin is enabled. */
  pluginPlan?: string;
}

/** Recorded index metadata only; payload integrity and provider loading are not verified. */
export async function resolveManagedSetupForDisplay(service: ManagedAgentsService, agent: DurableAgentConfig, grantedIds: readonly string[], options: { receipts?: import('../display-settings').DisplayReceipt[]; inputs?: import('../display-settings').DisplayInput[] } = {}): Promise<ResolvedSetupMetadata> {
  const setup = agent.managed;
  if (!setup || setup.version !== 1 || !Array.isArray(grantedIds) || grantedIds.length > GRANT_GATED_SKILL_IDS.length
    || !grantedIds.every((id) => GRANT_GATED_SKILL_IDS.includes(id))) throw new Error('Managed display evidence is unavailable.');
  if (![setup.blocks, setup.skills, setup.mcps].every((list) => Array.isArray(list) && list.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 2048))) throw new Error('Managed display setup is unreadable.');
  const base = withClubhouseSetup(setup), desiredSkills = base.skills.filter((id) => !GRANT_GATED_SKILL_IDS.includes(id)), granted = [...new Set(grantedIds)];
  if (base.blocks.length + desiredSkills.length + base.mcps.length + granted.length > 100) throw new Error('Managed display setup exceeds the part limit.');
  const reader = await service.openSetupMetadataForDisplay();
  const out: ResolvedSetupMetadata = { blocks: [], skills: [], mcps: [], missing: [] };
  const folders = new Map<string, string>();
  for (const id of base.blocks) { const head = await reader.head(id); if (!head || head.kind !== 'block') out.missing.push(id); else out.blocks.push(head); }
  for (const id of desiredSkills) { const head = await reader.head(id); if (!head || head.kind !== 'skill') out.missing.push(id); else { out.skills.push(head); folders.set(id, head.skillName!); } }
  for (const id of granted) {
    const head = await reader.head(id);
    if (!head || head.kind !== 'skill') { out.missing.push(id); continue; }
    const folder = head.skillName!, kept = out.skills.find((skill) => folders.get(skill.id)?.toLowerCase() === folder.toLowerCase());
    if (kept) (out.grantedSkipped ??= []).push({ name: head.name, folder, keptName: kept.name });
    else { out.skills.push({ ...head, builtin: true }); folders.set(id, folder); }
  }
  for (const id of base.mcps) { const head = await reader.head(id); if (!head || head.kind !== 'mcp') out.missing.push(id); else out.mcps.push(head); }
  if (!reader.receipt.current()) throw new Error('Managed display library metadata changed while reading.');
  options.receipts?.push(reader.receipt);
  options.inputs?.push({ field: 'Recorded library heads; revision payloads not verified', source: reader.source, observedAt: reader.observedAt });
  return out;
}
