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
  // Plugin prefixes are `plugin-{pluginId}-` where pluginId may itself contain hyphens.
  // We rely on the skill/template listing from plugin-discovery which uses a known prefix.
  // Simple heuristic: match `plugin-` then scan for known patterns.
  if (!name.startsWith('plugin-')) return null;

  // The name format is `plugin-{pluginId}-{itemName}`.
  // pluginId itself can contain hyphens (e.g., "buddy-system").
  // We can't perfectly parse this without knowing the pluginId, but we can use
  // a reasonable heuristic: split on `-` and try progressively longer plugin IDs.
  const rest = name.slice('plugin-'.length);
  const parts = rest.split('-');

  // Try from shortest to longest, the item name is at least 1 part
  for (let i = 1; i < parts.length; i++) {
    const candidateId = parts.slice(0, i).join('-');
    const itemName = parts.slice(i).join('-');
    if (itemName.length > 0) {
      return candidateId;
    }
  }
  return null;
}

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

  // ── Skills ────────────────────────────────────────────────────────────
  const skills: ProvenancedConfigItem[] = allSkills.map((skill) => {
    const pluginId = parsePluginPrefix(skill.name);
    let provenance: ConfigProvenance;
    if (pluginId) {
      provenance = { source: 'plugin', pluginId };
    } else {
      provenance = { source: 'user' };
    }
    return {
      id: `skill:${skill.name}`,
      label: skill.name,
      value: skill.path,
      provenance,
    };
  });

  // ── Agent templates ───────────────────────────────────────────────────
  const agentTemplates: ProvenancedConfigItem[] = allTemplates.map((tpl) => {
    const pluginId = parsePluginPrefix(tpl.name);
    let provenance: ConfigProvenance;
    if (pluginId) {
      provenance = { source: 'plugin', pluginId };
    } else {
      provenance = { source: 'user' };
    }
    return {
      id: `agent-template:${tpl.name}`,
      label: tpl.name,
      value: tpl.path,
      provenance,
    };
  });

  // ── MCP servers ───────────────────────────────────────────────────────
  const mcpServers: ProvenancedConfigItem[] = [];
  if (defaults.mcpJson) {
    try {
      const parsed = JSON.parse(defaults.mcpJson);
      const servers = (parsed.mcpServers as Record<string, unknown>) || {};
      for (const [name, config] of Object.entries(servers)) {
        const pluginId = parsePluginPrefix(name);
        mcpServers.push({
          id: `mcp:${name}`,
          label: name,
          value: JSON.stringify(config, null, 2),
          provenance: pluginId
            ? { source: 'plugin', pluginId }
            : { source: 'user' },
        });
      }
    } catch { /* ignore invalid JSON */ }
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
