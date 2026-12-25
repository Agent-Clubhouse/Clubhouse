/** What an agent would get at its next start, for a person to read. */
import * as path from 'path';
import type { ManagedAgentSetup, ManagedPreview } from '../../../shared/managed-agents-types';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { skillsFolderOf } from '../../../shared/skills-folder';
import type { DurableAgentConfig } from '../../../shared/types';
import { replaceManagedWildcards } from '../../../shared/wildcard-replacer';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { excludePatterns, localSettingsPath, parentInstructionFiles, readLocalSettings } from './claude-excludes';
import { compatibilityReceipt } from './compatibility';
import { deliveredBefore, otherSkillFolders, projectOwnSkillNote, projectOwnSkills } from './deliver-skills';
import { CLAUDE_CODE_ID, COPILOT_ID, copilotRepoInstructions, displayPath } from './delivery-files';
import { delivered, failedDeliveries } from './delivery-records';
import { inspectNativeInputs } from './native-preflight';
import { composeManagedText, grantedSkippedNote, managedSettingsRows, mcpServersOf, renderManagedInstructions, resolveSetup, wildcardContextFor } from './resolved-setup';
import type { ManagedAgentsService } from './service';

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
