import { beginClubhouseDelivery } from '../clubhouse-owned-files';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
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
import { appLog } from '../log-service';
import { type DurableAgentConfig } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { type ManagedAgentsService } from './service';
import { ANTIGRAVITY_PATHS } from '../../../shared/providers/antigravity';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { commitAntigravityInstructions, planAntigravityInstructions, removeAntigravityInstructionsBlock } from './antigravity-instructions';
import { isManagedStartRefused, ManagedStartRefused } from './start-refused';
import { blockingErrorMessage, materializeProjectionSummary } from './projection';
import { enforceNativeInputPreflight, inspectNativeInputs } from './native-preflight';
import { forwardSlashes, instructionsFileRel, isTrackedFile } from './delivery-files';
import { composeManagedText, grantedSkippedNote, managedSettingsRows, mcpServersOf, renderManagedInstructions, type Resolved, resolveSetup } from './resolved-setup';
import { removeManagedClaudeExcludes, writeClaudeExcludes } from './claude-excludes';
import { projectOwnSkillNote, writeSkills } from './deliver-skills';
import { mergeAntigravityMcp, planAntigravityMcpMerge, writeMcpFile } from './deliver-mcp';
import { isCopilotWorkspaceMcpPath } from '../workspace-config-path';
import { type DeliveryRecord, setupFingerprint } from './setup-fingerprint';

export { builtinSkillStatus, resolveManagedSetupForDisplay, setupFingerprint } from './setup-fingerprint';
export type { DeliveryRecord, ResolvedSetupMetadata } from './setup-fingerprint';
export { quickManagedLaunch, quickRunSetup } from './quick-launch';
export type { QuickManagedLaunch } from './quick-launch';
export { previewManagedSetup } from './setup-preview';

export { SKILLS_MANIFEST, _setSkillsDeliveryRaceHooksForTesting, managedSkillExcludes, projectOwnSkillNote } from './deliver-skills';
export type { SkillsDeliveryRaceHooks } from './deliver-skills';

export { instructionsFileRel, rootFileCandidates, rootFileExcludes } from './delivery-files';
export { grantedSkippedNote, managedGrantedSkillIds, managedSettingsRows, mcpServersOf, renderManagedInstructions, setGrantedSkills } from './resolved-setup';
export { EXCLUDES_MANIFEST, isSameFolder, parentInstructionFiles, removeManagedClaudeExcludes } from './claude-excludes';
export type { ParentInstructionFile } from './claude-excludes';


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
  const { mcpConfigFile } = provider.conventions;
  const writesMcpFile = !antigravity && provider.conventions.settingsFormat !== 'toml' && !isCopilotWorkspaceMcpPath(mcpConfigFile);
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
    projectOwn = await writeSkills(worktree, provider, resolved.skills, params.backupRoot, { plainFolder: !agent.branch });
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

export type { Resolved as ResolvedManagedSetup };
export { resolveSetup as resolveManagedSetup };
