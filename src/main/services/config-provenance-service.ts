import type { ProjectAgentDefaults, ProjectAgentDefaultsPatch, ProjectConfigBreakdown, ProvenancedConfigItem, ConfigProvenance } from '../../shared/types';
import * as agentSettings from './agent-settings-service';
import { listOrphanedPluginIds } from './plugin-discovery';

const PLUGIN_INSTRUCTION_REGEX = /<!-- plugin:([^:]+):start -->([\s\S]*?)<!-- plugin:\1:end -->/g;
const PLUGIN_PERM_REGEX = /\/\* plugin:([^ ]+) \*\//;
/**
 * Parse plugin ID from a `plugin-{id}-{name}` prefixed string.
 * Returns the plugin ID or null if not plugin-prefixed.
 */
export function parsePluginPrefix(name: string): string | null {
  // The id may itself contain hyphens, which can't be told apart from the item's
  // name here, so this is the id's first part.
  return name.match(/^plugin-([^-]*)-./s)?.[1] ?? null;
}

const provenanceOf = (name: string): ConfigProvenance => {
  const pluginId = parsePluginPrefix(name);
  return pluginId ? { source: 'plugin', pluginId } : { source: 'user' };
};

const sourceFolderItem = (kind: string, { name, path }: { name: string; path: string }): ProvenancedConfigItem =>
  ({ id: `${kind}:${name}`, label: name, value: path, provenance: provenanceOf(name) });

/**
 * Build a structured provenance breakdown of all project agent default configs.
 * This powers the project's Default agent settings page.
 */
export async function getProjectConfigBreakdown(
  projectPath: string,
  knownPluginIds: string[],
): Promise<ProjectConfigBreakdown> {
  const defaults = await agentSettings.readProjectAgentDefaults(projectPath);
  const allSkills = await agentSettings.listSourceSkills(projectPath);
  const allTemplates = await agentSettings.listSourceAgentTemplates(projectPath);

  // ── Instructions ──────────────────────────────────────────────────────
  const pluginInstructionBlocks: ProvenancedConfigItem[] = [];
  let userInstructions = defaults.instructions || '';

  // Extract plugin instruction blocks
  const instructionMatches = [...(defaults.instructions || '').matchAll(PLUGIN_INSTRUCTION_REGEX)];
  for (const match of instructionMatches) {
    const pluginId = match[1];
    const content = match[2].trim();
    pluginInstructionBlocks.push({
      id: `instructions:plugin:${pluginId}`,
      label: `Instructions from ${pluginId}`,
      value: content,
      provenance: { source: 'plugin', pluginId },
    });
    // Remove the block from user instructions
    userInstructions = userInstructions.replace(match[0], '');
  }
  userInstructions = userInstructions.replace(/\n{3,}/g, '\n\n').trim();

  // ── Permissions ───────────────────────────────────────────────────────
  const allowRules = parsePermissionRules(defaults.permissions?.allow || [], 'allow');
  const denyRules = parsePermissionRules(defaults.permissions?.deny || [], 'deny');

  // ── Skills and agent templates ────────────────────────────────────────
  const skills = allSkills.map((skill) => sourceFolderItem('skill', skill));
  const agentTemplates = allTemplates.map((tpl) => sourceFolderItem('agent-template', tpl));

  // ── MCP servers ───────────────────────────────────────────────────────
  const mcpServers: ProvenancedConfigItem[] = [];
  if (defaults.mcpJson) {
    try {
      const parsed = JSON.parse(defaults.mcpJson);
      const servers = (parsed.mcpServers as Record<string, unknown>) || {};
      for (const [name, config] of Object.entries(servers)) {
        mcpServers.push({
          id: `mcp:${name}`,
          label: name,
          value: JSON.stringify(config, null, 2),
          provenance: provenanceOf(name),
        });
      }
    } catch { /* telemetry-exempt: an invalid MCP config file has no servers to list; provenance shows none */ }
  }

  // ── Orphans ───────────────────────────────────────────────────────────
  const orphanedPluginIds = await listOrphanedPluginIds(projectPath, knownPluginIds);

  return {
    userInstructions,
    pluginInstructionBlocks,
    allowRules,
    denyRules,
    skills,
    agentTemplates,
    mcpServers,
    orphanedPluginIds,
  };
}

/** The keys the settings page edits, with the values each may have; `null` removes one. */
const ENVIRONMENT_VALUES: Record<keyof ProjectAgentDefaultsPatch, (value: unknown) => boolean> = {
  commandPrefix: (value) => typeof value === 'string',
  helperAuto: (value) => value === 'off',
  sourceControlProvider: (value) => value === 'github' || value === 'azure-devops',
  // Retired (#2761): it can only be cleared.
  freeAgentMode: () => false,
};

/**
 * Save the project's agent environment (#3244). Only the fields in `patch` change.
 * Anything else from the renderer is refused rather than copied into the defaults (#3262).
 */
export async function saveProjectUserDefaults(
  projectPath: string,
  patch: ProjectAgentDefaultsPatch,
): Promise<void> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Default agent settings must be an object.');
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.keys(ENVIRONMENT_VALUES).includes(key)) throw new Error(`Unknown default agent setting: ${key}`);
    if (value !== null && !ENVIRONMENT_VALUES[key as keyof ProjectAgentDefaultsPatch](value)) {
      throw new Error(`Invalid value for the default agent setting ${key}.`);
    }
  }
  await agentSettings.updateProjectAgentDefaults(projectPath, (current) => {
    const next: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === '') delete next[key];
      else next[key] = value;
    }
    return next as ProjectAgentDefaults;
  });
}

// ── Helpers ──────────────────────────────────────────────────────────────

function parsePermissionRules(
  rules: string[],
  kind: 'allow' | 'deny',
): ProvenancedConfigItem[] {
  return rules.map((rule, index) => {
    const pluginMatch = rule.match(PLUGIN_PERM_REGEX);
    const provenance: ConfigProvenance = pluginMatch
      ? { source: 'plugin', pluginId: pluginMatch[1] }
      : { source: 'user' };
    // Strip the plugin tag from the display label
    const label = pluginMatch
      ? rule.replace(PLUGIN_PERM_REGEX, '').trim()
      : rule;
    return {
      id: `${kind}-rule:${index}`,
      label,
      value: rule,
      provenance,
    };
  });
}
