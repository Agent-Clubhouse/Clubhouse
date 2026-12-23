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
  'terminal', 'files', 'browser', 'git', 'canvas', 'group-project', 'sticky-note',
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

/** What a manifest field must hold, checked by `checkValue`. */
interface FieldRule {
  accepts(value: unknown): boolean;
  /** The error for a value that isn't accepted, after the field's path. */
  expected: string;
  /** Leaving the field out is fine. */
  optional?: boolean;
  /** Rules for the fields of an accepted object. */
  fields?: FieldTable;
  /** The rule for each entry of an accepted array. */
  items?: FieldRule;
}

/** Rules by field name, in the order their errors are reported. */
type FieldTable = Readonly<Record<string, FieldRule>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function checkValue(value: unknown, path: string, rule: FieldRule, errors: string[]): void {
  if (rule.optional && value === undefined) return;
  if (!rule.accepts(value)) {
    errors.push(`${path} ${rule.expected}`);
    return;
  }
  if (rule.fields) checkFields(value as Record<string, unknown>, path, rule.fields, errors);
  if (rule.items) {
    const entries = value as unknown[];
    for (let i = 0; i < entries.length; i++) {
      checkValue(entries[i], `${path}[${i}]`, rule.items, errors);
    }
  }
}

function checkFields(owner: Record<string, unknown>, path: string, fields: FieldTable, errors: string[]): void {
  for (const [name, rule] of Object.entries(fields)) {
    checkValue(owner[name], `${path}.${name}`, rule, errors);
  }
}

const TEXT: FieldRule = { accepts: (v) => typeof v === 'string' && v !== '', expected: 'must be a non-empty string' };
const STRING: FieldRule = { accepts: (v) => typeof v === 'string', expected: 'must be a string' };
const BOOLEAN: FieldRule = { accepts: (v) => typeof v === 'boolean', expected: 'must be a boolean' };
const POSITIVE_NUMBER: FieldRule = { accepts: (v) => typeof v === 'number' && !(v <= 0), expected: 'must be a positive number' };
const OBJECT: FieldRule = { accepts: isObject, expected: 'must be an object' };

const optional = (rule: FieldRule): FieldRule => ({ ...rule, optional: true });
const objectOf = (fields: FieldTable): FieldRule => ({ ...OBJECT, fields });
const listOf = (items: FieldRule): FieldRule => ({ accepts: Array.isArray, expected: 'must be an array', items });

const HELP_FIELDS: FieldTable = {
  topics: optional(listOf(objectOf({ id: TEXT, title: TEXT, content: TEXT }))),
};

const EXTERNAL_ROOTS = listOf(objectOf({ settingKey: TEXT, root: TEXT }));

const COMMAND_FIELDS: FieldTable = { defaultBinding: optional(STRING), global: optional(BOOLEAN) };

/** Contributions whose rules depend on nothing else in the manifest. */
const CONTRIBUTION_FIELDS: FieldTable = {
  themes: optional(listOf(objectOf({
    id: TEXT,
    name: TEXT,
    type: { accepts: (v) => v === 'dark' || v === 'light', expected: 'must be "dark" or "light"' },
    colors: OBJECT,
    hljs: OBJECT,
    terminal: OBJECT,
    fonts: optional(objectOf({ ui: optional(STRING), mono: optional(STRING) })),
    gradients: optional(objectOf({
      background: optional(STRING),
      surface: optional(STRING),
      accent: optional(STRING),
    })),
  }))),
  agentConfig: optional(objectOf({
    skills: optional(OBJECT),
    mcpServers: optional(OBJECT),
    agentTemplates: optional(OBJECT),
  })),
  globalDialog: optional(objectOf({
    label: TEXT,
    icon: optional(STRING),
    defaultBinding: optional(STRING),
    commandId: optional(STRING),
  })),
};

const CANVAS_WIDGET = objectOf({
  id: TEXT,
  label: TEXT,
  icon: optional(STRING),
  defaultSize: optional(objectOf({ width: POSITIVE_NUMBER, height: POSITIVE_NUMBER })),
  metadataKeys: optional(listOf(STRING)),
  pinnableToControls: optional(BOOLEAN),
});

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
    const help = (m.contributes as Record<string, unknown> | undefined)?.help;
    if (!isObject(help)) {
      errors.push('Plugins must include contributes.help');
    } else {
      checkFields(help, 'contributes.help', HELP_FIELDS, errors);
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
      checkValue(m.externalRoots, 'externalRoots', EXTERNAL_ROOTS, errors);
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
        const cmd: unknown = contrib.commands[i];
        if (isObject(cmd)) checkFields(cmd, `contributes.commands[${i}]`, COMMAND_FIELDS, errors);
      }
    }

    checkFields(contrib, 'contributes', CONTRIBUTION_FIELDS, errors);

    // v0.8+ contributes.tab.title / contributes.railItem.title validation
    for (const slot of ['tab', 'railItem']) {
      const item = contrib[slot];
      if (!isObject(item) || item.title === undefined) continue;
      if (apiVersion < 0.8) {
        errors.push(`contributes.${slot}.title requires API >= 0.8`);
      } else {
        checkValue(item.title, `contributes.${slot}.title`, TEXT, errors);
      }
    }

    // v0.8+ contributes.canvasWidgets validation
    if (contrib.canvasWidgets !== undefined) {
      if (apiVersion < 0.8) {
        errors.push('contributes.canvasWidgets requires API >= 0.8');
      } else if (!Array.isArray(contrib.canvasWidgets)) {
        errors.push('contributes.canvasWidgets must be an array');
      } else {
        const seenIds = new Set<unknown>();
        for (let i = 0; i < contrib.canvasWidgets.length; i++) {
          const widget: unknown = contrib.canvasWidgets[i];
          const path = `contributes.canvasWidgets[${i}]`;
          if (isObject(widget) && TEXT.accepts(widget.id)) {
            if (seenIds.has(widget.id)) errors.push(`${path}.id "${widget.id}" is a duplicate`);
            seenIds.add(widget.id);
          }
          checkValue(widget, path, CANVAS_WIDGET, errors);
          if (isObject(widget) && widget.pinnableToControls === true && apiVersion < 0.9) {
            errors.push(`${path}.pinnableToControls requires API >= 0.9`);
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
