/** The setup of a quick agent started from a template. */
import * as path from 'path';
import { hasExecutionPolicy } from '../../../shared/execution-policy';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup, managedPluginSelections } from '../../../shared/managed-agents-types';
import { type DurableAgentConfig, MAX_QUICK_RUN_CHANGES, type McpServerDef, type QuickRunChanges } from '../../../shared/types';
import { replaceManagedWildcards } from '../../../shared/wildcard-replacer';
import { BUILTIN_BLOCK_IDS, withWorkingIdentity } from './builtins';
import { composeManagedText, mcpServersOf, resolveSetup, wildcardContextFor } from './resolved-setup';
import { builtinPart } from './builtin-index';
import { ManagedError } from './managed-errors';
import type { ManagedAgentsService } from './service';

/** What a quick agent gets from a template (#2893, D25). */
export interface QuickManagedLaunch {
  templateId: string;
  isolateMcps: boolean;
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
    isolateMcps: template.settings.isolateMcps !== false,
    instructions: replaceManagedWildcards(text, ctx),
    servers: mcpServersOf(resolved),
    skippedSkills: resolved.skills.length,
    missing: dropped + resolved.missing.length,
    changes,
  };
}
