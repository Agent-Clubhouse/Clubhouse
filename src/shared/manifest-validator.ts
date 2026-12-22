import type { PluginManifest } from './plugin-types';
import { ALL_PLUGIN_PERMISSIONS, PERMISSION_HIERARCHY } from './plugin-types';
import { SUPPORTED_PLUGIN_API_VERSIONS, DEPRECATED_PLUGIN_API_VERSIONS, unsupportedPluginApiMessage } from './marketplace-types';
import { isRetiredPlugin, retiredPluginMessage } from './retired-plugins';
import { REMOVED_PLUGIN_KIND, REMOVED_PLUGIN_PERMISSIONS, removedFeaturesWarning } from './removed-plugin-features';

export { DEPRECATED_PLUGIN_API_VERSIONS };

const PLUGIN_ID_REGEX = /^[a-z0-9-]+$/;

/**
 * App view ids the app itself provides in the sidebar's app row (#3544). They
 * open at `plugin:app:<id>`, so a plugin using one would be shadowed by, or
 * shadow, the core view: no manifest may claim them. A validation rule, not
 * plugin API surface.
 */
export const RESERVED_APP_VIEW_IDS: readonly string[] = ['group-projects', 'canvas-hub'];

/**
 * Ids of the plugins bundled with the app. An external manifest may not use
 * one. Listed here because the shared layer can't import the renderer's
 * built-in registry; builtin-manifest-ids.test.ts keeps the two in step.
 */
export const RESERVED_BUILTIN_PLUGIN_IDS: readonly string[] = [
  'terminal', 'files', 'browser', 'git', 'canvas', 'group-project', 'sticky-note', 'goobers',
];

/**
 * True when `id` is a well-formed plugin id. The allowlist (lowercase
 * alphanumerics and hyphens) also guarantees the id is a single, safe path
 * segment — no separators, `..`, or absolute paths — so it can be used to
 * name a directory under the plugins root.
 */
export function isValidPluginId(id: unknown): id is string {
  return typeof id === 'string' && PLUGIN_ID_REGEX.test(id);
}

/** Why an external plugin can't use `id`, or null when the app doesn't reserve it. */
export function reservedPluginIdError(id: string): string | null {
  if (RESERVED_APP_VIEW_IDS.includes(id)) return `Plugin id "${id}" is reserved for a built-in app view`;
  if (RESERVED_BUILTIN_PLUGIN_IDS.includes(id)) return `Plugin id "${id}" is reserved for a built-in plugin`;
  return null;
}

interface ValidationResult {
  valid: boolean;
  manifest?: PluginManifest;
  errors: string[];
  warnings: string[];
}

/** Validate an external (community or marketplace) plugin's manifest. */
export function validateManifest(raw: unknown): ValidationResult {
  return validateManifestFields(raw, false);
}

/** Validate the manifest of a plugin bundled with the app, which may use its own reserved id. */
export function validateBuiltinManifest(raw: unknown): ValidationResult {
  return validateManifestFields(raw, true);
}

function validateManifestFields(raw: unknown, bundled: boolean): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!raw || typeof raw !== 'object') {
    return { valid: false, errors: ['Manifest must be a JSON object'], warnings: [] };
  }

  const m = raw as Record<string, unknown>;

  // A retired Workshop plugin (#2756) is refused by id, whatever else the
  // manifest says, with one message that says why and where its data went.
  if (typeof m.id === 'string' && isRetiredPlugin(m.id)) {
    return { valid: false, errors: [retiredPluginMessage(m.id)], warnings: [] };
  }

  // Required fields
  if (typeof m.id !== 'string' || !m.id) {
    errors.push('Missing required field: id');
  } else if (!PLUGIN_ID_REGEX.test(m.id)) {
    errors.push(`Invalid plugin id "${m.id}": must match /^[a-z0-9-]+$/`);
  } else if (!bundled || !RESERVED_BUILTIN_PLUGIN_IDS.includes(m.id)) {
    const reserved = reservedPluginIdError(m.id);
    if (reserved) errors.push(reserved);
  }

  if (typeof m.name !== 'string' || !m.name) {
    errors.push('Missing required field: name');
  }

  if (typeof m.version !== 'string' || !m.version) {
    errors.push('Missing required field: version');
  }

  // Engine check
  if (!m.engine || typeof m.engine !== 'object') {
    errors.push('Missing required field: engine');
  } else {
    const engine = m.engine as Record<string, unknown>;
    if (typeof engine.api !== 'number') {
      errors.push('engine.api must be a number');
    } else if (!SUPPORTED_PLUGIN_API_VERSIONS.includes(engine.api)) {
      // One clear refusal that names the version; nothing else about an
      // unloadable manifest helps the person.
      return { valid: false, errors: [unsupportedPluginApiMessage(engine.api)], warnings: [] };
    }
  }

  // Deprecation warning for an API version that still loads but is going away
  {
    const engObj = m.engine as Record<string, unknown> | undefined;
    const ver = engObj && typeof engObj.api === 'number' ? engObj.api : 0;
    const removalTarget = DEPRECATED_PLUGIN_API_VERSIONS[ver];
    if (removalTarget) {
      warnings.push(`API version ${ver} is deprecated and will be removed in ${removalTarget}. Please migrate to a newer API version.`);
    }
  }

  // Kind validation. The oldest loadable API is 0.7, so gates below it are
  // gone; the ones left tell 0.7, 0.8 and 0.9 apart.
  const engineObj = m.engine as Record<string, unknown> | undefined;
  const apiVersion = engineObj && typeof engineObj.api === 'number' ? engineObj.api : 0;
  const isPack = m.kind === 'pack';

  if (m.kind !== undefined) {
    if (m.kind !== 'plugin' && m.kind !== 'pack' && m.kind !== REMOVED_PLUGIN_KIND) {
      errors.push(`Invalid kind: "${String(m.kind)}". Must be "plugin" or "pack"`);
    }
  }

  // Pack-specific validation
  if (isPack) {
    if (m.main !== undefined) {
      errors.push('Pack plugins must not specify a "main" entry');
    }
    if (m.settingsPanel !== undefined) {
      errors.push('Pack plugins must not specify a "settingsPanel"');
    }
  }

  // Scope check
  if (m.scope !== 'project' && m.scope !== 'app' && m.scope !== 'dual') {
    errors.push(`Invalid scope: "${String(m.scope)}". Must be "project", "app", or "dual"`);
  }

  // Scope/contributes consistency
  if (m.contributes && typeof m.contributes === 'object') {
    const contrib = m.contributes as Record<string, unknown>;
    if (m.scope === 'project' && contrib.railItem) {
      errors.push('Project-scoped plugins cannot contribute railItem (use tab instead)');
    }
    if (m.scope === 'app' && contrib.tab) {
      errors.push('App-scoped plugins cannot contribute tab (use railItem instead)');
    }
    // Pack plugins must not have UI contributions
    if (isPack) {
      if (contrib.tab) {
        errors.push('Pack plugins cannot contribute a tab');
      }
      if (contrib.railItem) {
        errors.push('Pack plugins cannot contribute a railItem');
      }
      if (contrib.globalDialog) {
        errors.push('Pack plugins cannot contribute a globalDialog');
      }
    }
    // Dual-scoped plugins can have both tab and railItem — no restriction
  }

  // Plugins require contributes.help (packs get a pass — help is optional for packs)
  if (!isPack) {
    const contrib = m.contributes as Record<string, unknown> | undefined;
    if (!contrib || typeof contrib.help !== 'object' || contrib.help === null) {
      errors.push('Plugins must include contributes.help');
    } else {
      const help = contrib.help as Record<string, unknown>;
      if (help.topics !== undefined) {
        if (!Array.isArray(help.topics)) {
          errors.push('contributes.help.topics must be an array');
        } else {
          for (let i = 0; i < help.topics.length; i++) {
            const topic = help.topics[i] as Record<string, unknown>;
            if (!topic || typeof topic !== 'object') {
              errors.push(`contributes.help.topics[${i}] must be an object`);
            } else {
              if (typeof topic.id !== 'string' || !topic.id) {
                errors.push(`contributes.help.topics[${i}].id must be a non-empty string`);
              }
              if (typeof topic.title !== 'string' || !topic.title) {
                errors.push(`contributes.help.topics[${i}].title must be a non-empty string`);
              }
              if (typeof topic.content !== 'string' || !topic.content) {
                errors.push(`contributes.help.topics[${i}].content must be a non-empty string`);
              }
            }
          }
        }
      }
    }
  }

  // Permission validation (packs don't require permissions array)
  if (!isPack) {
    if (!Array.isArray(m.permissions)) {
      errors.push('Plugins must include a permissions array');
    }
  }

  // Validate permission entries if present (for both plugins and packs)
  if (Array.isArray(m.permissions)) {
    const seen = new Set<string>();
    for (let i = 0; i < m.permissions.length; i++) {
      const perm = m.permissions[i];
      if (typeof perm !== 'string') {
        errors.push(`permissions[${i}] must be a string`);
        continue;
      }
      if ((REMOVED_PLUGIN_PERMISSIONS as readonly string[]).includes(perm)) continue;
      if (!(ALL_PLUGIN_PERMISSIONS as readonly string[]).includes(perm)) {
        errors.push(`permissions[${i}]: unknown permission "${perm}"`);
        continue;
      }
      if (seen.has(perm)) {
        errors.push(`permissions[${i}]: duplicate permission "${perm}"`);
      }
      seen.add(perm);
    }

    const permissions = m.permissions as string[];
    const hasExternalPerm = permissions.includes('files.external');
    const hasExternalRoots = Array.isArray(m.externalRoots) && m.externalRoots.length > 0;

    if (hasExternalRoots && !hasExternalPerm) {
      errors.push('externalRoots requires the "files.external" permission');
    }
    if (hasExternalPerm && !hasExternalRoots) {
      errors.push('"files.external" permission requires at least one externalRoots entry');
    }

    if (Array.isArray(m.externalRoots)) {
      for (let i = 0; i < m.externalRoots.length; i++) {
        const root = m.externalRoots[i] as Record<string, unknown>;
        if (!root || typeof root !== 'object') {
          errors.push(`externalRoots[${i}] must be an object`);
        } else {
          if (typeof root.settingKey !== 'string' || !root.settingKey) {
            errors.push(`externalRoots[${i}].settingKey must be a non-empty string`);
          }
          if (typeof root.root !== 'string' || !root.root) {
            errors.push(`externalRoots[${i}].root must be a non-empty string`);
          }
        }
      }
    }

    // allowedCommands / process permission validation
    const hasProcessPerm = permissions.includes('process');
    const hasAllowedCommands = Array.isArray(m.allowedCommands) && m.allowedCommands.length > 0;

    if (hasProcessPerm && !hasAllowedCommands) {
      errors.push('"process" permission requires at least one allowedCommands entry');
    }
    if (hasAllowedCommands && !hasProcessPerm) {
      errors.push('allowedCommands requires the "process" permission');
    }

    if (Array.isArray(m.allowedCommands)) {
      for (let i = 0; i < m.allowedCommands.length; i++) {
        const cmd = m.allowedCommands[i];
        if (typeof cmd !== 'string' || !cmd) {
          errors.push(`allowedCommands[${i}] must be a non-empty string`);
        } else if (cmd.includes('/') || cmd.includes('\\') || cmd.includes('..')) {
          errors.push(`allowedCommands[${i}]: "${cmd}" must not contain path separators`);
        }
      }
    }

    // Enforce parent-child permission hierarchy from PERMISSION_HIERARCHY
    for (const [child, parent] of Object.entries(PERMISSION_HIERARCHY)) {
      if (permissions.includes(child) && !permissions.includes(parent)) {
        errors.push(`"${child}" requires the base "${parent}" permission`);
      }
    }

    // Canvas permission requires API >= 0.8
    if (permissions.includes('canvas') && apiVersion < 0.8) {
      errors.push('Canvas permission requires API >= 0.8');
    }

    // Annex permission requires API >= 0.8
    if (permissions.includes('annex') && apiVersion < 0.8) {
      errors.push('Annex permission requires API >= 0.8');
    }
  }

  // Validate command declarations
  if (m.contributes && typeof m.contributes === 'object') {
    const contrib = m.contributes as Record<string, unknown>;
    if (Array.isArray(contrib.commands)) {
      for (let i = 0; i < contrib.commands.length; i++) {
        const cmd = contrib.commands[i] as Record<string, unknown>;
        if (cmd && typeof cmd === 'object') {
          if (cmd.defaultBinding !== undefined) {
            if (typeof cmd.defaultBinding !== 'string') {
              errors.push(`contributes.commands[${i}].defaultBinding must be a string`);
            }
          }
          if (cmd.global !== undefined && typeof cmd.global !== 'boolean') {
            errors.push(`contributes.commands[${i}].global must be a boolean`);
          }
        }
      }
    }

    // contributes.themes validation
    if (contrib.themes !== undefined) {
      if (!Array.isArray(contrib.themes)) {
        errors.push('contributes.themes must be an array');
      } else {
        for (let i = 0; i < contrib.themes.length; i++) {
          const theme = contrib.themes[i] as Record<string, unknown>;
          if (!theme || typeof theme !== 'object') {
            errors.push(`contributes.themes[${i}] must be an object`);
          } else {
            if (typeof theme.id !== 'string' || !theme.id) {
              errors.push(`contributes.themes[${i}].id must be a non-empty string`);
            }
            if (typeof theme.name !== 'string' || !theme.name) {
              errors.push(`contributes.themes[${i}].name must be a non-empty string`);
            }
            if (theme.type !== 'dark' && theme.type !== 'light') {
              errors.push(`contributes.themes[${i}].type must be "dark" or "light"`);
            }
            if (!theme.colors || typeof theme.colors !== 'object') {
              errors.push(`contributes.themes[${i}].colors must be an object`);
            }
            if (!theme.hljs || typeof theme.hljs !== 'object') {
              errors.push(`contributes.themes[${i}].hljs must be an object`);
            }
            if (!theme.terminal || typeof theme.terminal !== 'object') {
              errors.push(`contributes.themes[${i}].terminal must be an object`);
            }
            // Optional fonts/gradients validation
            if (theme.fonts !== undefined) {
              if (typeof theme.fonts !== 'object' || theme.fonts === null) {
                errors.push(`contributes.themes[${i}].fonts must be an object`);
              } else {
                const fonts = theme.fonts as Record<string, unknown>;
                if (fonts.ui !== undefined && typeof fonts.ui !== 'string') {
                  errors.push(`contributes.themes[${i}].fonts.ui must be a string`);
                }
                if (fonts.mono !== undefined && typeof fonts.mono !== 'string') {
                  errors.push(`contributes.themes[${i}].fonts.mono must be a string`);
                }
              }
            }
            if (theme.gradients !== undefined) {
              if (typeof theme.gradients !== 'object' || theme.gradients === null) {
                errors.push(`contributes.themes[${i}].gradients must be an object`);
              } else {
                const gradients = theme.gradients as Record<string, unknown>;
                if (gradients.background !== undefined && typeof gradients.background !== 'string') {
                  errors.push(`contributes.themes[${i}].gradients.background must be a string`);
                }
                if (gradients.surface !== undefined && typeof gradients.surface !== 'string') {
                  errors.push(`contributes.themes[${i}].gradients.surface must be a string`);
                }
                if (gradients.accent !== undefined && typeof gradients.accent !== 'string') {
                  errors.push(`contributes.themes[${i}].gradients.accent must be a string`);
                }
              }
            }
          }
        }
      }
    }

    // contributes.agentConfig validation
    if (contrib.agentConfig !== undefined) {
      if (!contrib.agentConfig || typeof contrib.agentConfig !== 'object') {
        errors.push('contributes.agentConfig must be an object');
      } else {
        const ac = contrib.agentConfig as Record<string, unknown>;
        if (ac.skills !== undefined && (typeof ac.skills !== 'object' || ac.skills === null)) {
          errors.push('contributes.agentConfig.skills must be an object');
        }
        if (ac.mcpServers !== undefined && (typeof ac.mcpServers !== 'object' || ac.mcpServers === null)) {
          errors.push('contributes.agentConfig.mcpServers must be an object');
        }
        if (ac.agentTemplates !== undefined && (typeof ac.agentTemplates !== 'object' || ac.agentTemplates === null)) {
          errors.push('contributes.agentConfig.agentTemplates must be an object');
        }
      }
    }

    // contributes.globalDialog validation
    if (contrib.globalDialog !== undefined) {
      if (!contrib.globalDialog || typeof contrib.globalDialog !== 'object') {
        errors.push('contributes.globalDialog must be an object');
      } else {
        const gd = contrib.globalDialog as Record<string, unknown>;
        if (typeof gd.label !== 'string' || !gd.label) {
          errors.push('contributes.globalDialog.label must be a non-empty string');
        }
        if (gd.icon !== undefined && typeof gd.icon !== 'string') {
          errors.push('contributes.globalDialog.icon must be a string');
        }
        if (gd.defaultBinding !== undefined && typeof gd.defaultBinding !== 'string') {
          errors.push('contributes.globalDialog.defaultBinding must be a string');
        }
        if (gd.commandId !== undefined && typeof gd.commandId !== 'string') {
          errors.push('contributes.globalDialog.commandId must be a string');
        }
      }
    }

    // v0.8+ contributes.tab.title / contributes.railItem.title validation
    if (contrib.tab && typeof contrib.tab === 'object') {
      const tab = contrib.tab as Record<string, unknown>;
      if (tab.title !== undefined) {
        if (apiVersion < 0.8) {
          errors.push('contributes.tab.title requires API >= 0.8');
        } else if (typeof tab.title !== 'string' || !tab.title) {
          errors.push('contributes.tab.title must be a non-empty string');
        }
      }
    }
    if (contrib.railItem && typeof contrib.railItem === 'object') {
      const rail = contrib.railItem as Record<string, unknown>;
      if (rail.title !== undefined) {
        if (apiVersion < 0.8) {
          errors.push('contributes.railItem.title requires API >= 0.8');
        } else if (typeof rail.title !== 'string' || !rail.title) {
          errors.push('contributes.railItem.title must be a non-empty string');
        }
      }
    }

    // v0.8+ contributes.canvasWidgets validation
    if (contrib.canvasWidgets !== undefined) {
      if (apiVersion < 0.8) {
        errors.push('contributes.canvasWidgets requires API >= 0.8');
      } else if (!Array.isArray(contrib.canvasWidgets)) {
        errors.push('contributes.canvasWidgets must be an array');
      } else {
        const seenIds = new Set<string>();
        for (let i = 0; i < contrib.canvasWidgets.length; i++) {
          const widget = contrib.canvasWidgets[i] as Record<string, unknown>;
          if (!widget || typeof widget !== 'object') {
            errors.push(`contributes.canvasWidgets[${i}] must be an object`);
          } else {
            if (typeof widget.id !== 'string' || !widget.id) {
              errors.push(`contributes.canvasWidgets[${i}].id must be a non-empty string`);
            } else if (seenIds.has(widget.id as string)) {
              errors.push(`contributes.canvasWidgets[${i}].id "${widget.id}" is a duplicate`);
            } else {
              seenIds.add(widget.id as string);
            }
            if (typeof widget.label !== 'string' || !widget.label) {
              errors.push(`contributes.canvasWidgets[${i}].label must be a non-empty string`);
            }
            if (widget.icon !== undefined && typeof widget.icon !== 'string') {
              errors.push(`contributes.canvasWidgets[${i}].icon must be a string`);
            }
            if (widget.defaultSize !== undefined) {
              if (!widget.defaultSize || typeof widget.defaultSize !== 'object') {
                errors.push(`contributes.canvasWidgets[${i}].defaultSize must be an object`);
              } else {
                const ds = widget.defaultSize as Record<string, unknown>;
                if (typeof ds.width !== 'number' || ds.width <= 0) {
                  errors.push(`contributes.canvasWidgets[${i}].defaultSize.width must be a positive number`);
                }
                if (typeof ds.height !== 'number' || ds.height <= 0) {
                  errors.push(`contributes.canvasWidgets[${i}].defaultSize.height must be a positive number`);
                }
              }
            }
            if (widget.metadataKeys !== undefined) {
              if (!Array.isArray(widget.metadataKeys)) {
                errors.push(`contributes.canvasWidgets[${i}].metadataKeys must be an array`);
              } else {
                for (let j = 0; j < (widget.metadataKeys as unknown[]).length; j++) {
                  if (typeof (widget.metadataKeys as unknown[])[j] !== 'string') {
                    errors.push(`contributes.canvasWidgets[${i}].metadataKeys[${j}] must be a string`);
                  }
                }
              }
            }
            if (widget.pinnableToControls !== undefined) {
              if (typeof widget.pinnableToControls !== 'boolean') {
                errors.push(`contributes.canvasWidgets[${i}].pinnableToControls must be a boolean`);
              } else if (widget.pinnableToControls && apiVersion < 0.9) {
                errors.push(`contributes.canvasWidgets[${i}].pinnableToControls requires API >= 0.9`);
              }
            }
          }
        }
      }

      // canvasWidgets requires the 'canvas' permission
      if (Array.isArray(m.permissions) && !(m.permissions as string[]).includes('canvas')) {
        errors.push('contributes.canvasWidgets requires the "canvas" permission');
      }
    }
  }

  // Pack plugins must have at least one pack contribution
  if (isPack && m.contributes && typeof m.contributes === 'object') {
    const contrib = m.contributes as Record<string, unknown>;
    const hasPackContribution = contrib.sounds || contrib.themes || contrib.agentConfig;
    if (!hasPackContribution) {
      errors.push('Pack plugins must contribute at least one of: sounds, themes, agentConfig');
    }
  } else if (isPack && !m.contributes) {
    errors.push('Pack plugins must contribute at least one of: sounds, themes, agentConfig');
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings };
  }

  return {
    valid: true,
    manifest: withoutRemovedFeatures(m, warnings),
    errors: [],
    warnings,
  };
}

/**
 * Companion agents, the `workspace` plugin kind and `mcp.tools` were removed
 * in Clubhouse 1.0. A manifest that still declares them loads without them,
 * with a warning that the loader logs.
 */
function withoutRemovedFeatures(m: Record<string, unknown>, warnings: string[]): PluginManifest {
  const removed: string[] = [];
  const out: Record<string, unknown> = { ...m };
  if (Array.isArray(m.permissions)) {
    const declared = (m.permissions as string[]).filter((p) => (REMOVED_PLUGIN_PERMISSIONS as readonly string[]).includes(p));
    if (declared.length > 0) {
      removed.push(...declared.map((p) => `the "${p}" permission`));
      out.permissions = (m.permissions as string[]).filter((p) => !declared.includes(p));
    }
  }
  if (m.kind === REMOVED_PLUGIN_KIND) {
    removed.push('the "workspace" plugin kind');
    out.kind = 'plugin';
  }
  if (m.companion !== undefined) {
    removed.push('companion config');
    delete out.companion;
  }
  if (removed.length > 0) warnings.push(removedFeaturesWarning(removed));
  return out as unknown as PluginManifest;
}
