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

  if (!isObject(raw)) {
    return { valid: false, errors: ['Manifest must be a JSON object'], warnings: [] };
  }

  const m = raw;
  const need = (ok: unknown, message: string) => {
    if (!ok) errors.push(message);
  };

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
  need(TEXT.accepts(m.name), 'Missing required field: name');
  need(TEXT.accepts(m.version), 'Missing required field: version');

  // Engine check
  let apiVersion = 0;
  if (!isObject(m.engine)) {
    errors.push('Missing required field: engine');
  } else if (typeof m.engine.api !== 'number') {
    errors.push('engine.api must be a number');
  } else if (!SUPPORTED_PLUGIN_API_VERSIONS.includes(m.engine.api)) {
    // One clear refusal that names the version; nothing else about an
    // unloadable manifest helps the person.
    return { valid: false, errors: [unsupportedPluginApiMessage(m.engine.api)], warnings: [] };
  } else {
    // The oldest loadable API is 0.7, so gates below it are gone; the ones
    // left tell 0.7, 0.8 and 0.9 apart.
    apiVersion = m.engine.api;
  }

  // Deprecation warning for an API version that still loads but is going away
  const removalTarget = DEPRECATED_PLUGIN_API_VERSIONS[apiVersion];
  if (removalTarget) {
    warnings.push(`API version ${apiVersion} is deprecated and will be removed in ${removalTarget}. Please migrate to a newer API version.`);
  }

  const isPack = m.kind === 'pack';
  need(m.kind === undefined || m.kind === 'plugin' || isPack || m.kind === REMOVED_PLUGIN_KIND,
    `Invalid kind: "${String(m.kind)}". Must be "plugin" or "pack"`);
  if (isPack) {
    need(m.main === undefined, 'Pack plugins must not specify a "main" entry');
    need(m.settingsPanel === undefined, 'Pack plugins must not specify a "settingsPanel"');
  }

  need(m.scope === 'project' || m.scope === 'app' || m.scope === 'dual',
    `Invalid scope: "${String(m.scope)}". Must be "project", "app", or "dual"`);

  // Scope/contributes consistency. Dual-scoped plugins can have both tab and railItem.
  const contrib = isObject(m.contributes) ? m.contributes : undefined;
  if (contrib) {
    need(m.scope !== 'project' || !contrib.railItem, 'Project-scoped plugins cannot contribute railItem (use tab instead)');
    need(m.scope !== 'app' || !contrib.tab, 'App-scoped plugins cannot contribute tab (use railItem instead)');
    need(!isPack || !contrib.tab, 'Pack plugins cannot contribute a tab');
    need(!isPack || !contrib.railItem, 'Pack plugins cannot contribute a railItem');
    need(!isPack || !contrib.globalDialog, 'Pack plugins cannot contribute a globalDialog');
  }

  // Packs need neither help nor a permissions array.
  if (!isPack) {
    const help = contrib?.help;
    if (isObject(help)) checkFields(help, 'contributes.help', HELP_FIELDS, errors);
    else errors.push('Plugins must include contributes.help');
    need(Array.isArray(m.permissions), 'Plugins must include a permissions array');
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
      need(!seen.has(perm), `permissions[${i}]: duplicate permission "${perm}"`);
      seen.add(perm);
    }

    const permissions = m.permissions as string[];
    const hasExternalPerm = permissions.includes('files.external');
    const hasExternalRoots = Array.isArray(m.externalRoots) && m.externalRoots.length > 0;
    need(!hasExternalRoots || hasExternalPerm, 'externalRoots requires the "files.external" permission');
    need(!hasExternalPerm || hasExternalRoots, '"files.external" permission requires at least one externalRoots entry');
    if (Array.isArray(m.externalRoots)) {
      checkValue(m.externalRoots, 'externalRoots', EXTERNAL_ROOTS, errors);
    }

    // allowedCommands / process permission validation
    const hasProcessPerm = permissions.includes('process');
    const hasAllowedCommands = Array.isArray(m.allowedCommands) && m.allowedCommands.length > 0;
    need(!hasProcessPerm || hasAllowedCommands, '"process" permission requires at least one allowedCommands entry');
    need(!hasAllowedCommands || hasProcessPerm, 'allowedCommands requires the "process" permission');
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
      need(!permissions.includes(child) || permissions.includes(parent), `"${child}" requires the base "${parent}" permission`);
    }
    need(!permissions.includes('canvas') || apiVersion >= 0.8, 'Canvas permission requires API >= 0.8');
    need(!permissions.includes('annex') || apiVersion >= 0.8, 'Annex permission requires API >= 0.8');
  }

  if (contrib) {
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
            need(!seenIds.has(widget.id), `${path}.id "${widget.id}" is a duplicate`);
            seenIds.add(widget.id);
          }
          checkValue(widget, path, CANVAS_WIDGET, errors);
          need(!isObject(widget) || widget.pinnableToControls !== true || apiVersion >= 0.9, `${path}.pinnableToControls requires API >= 0.9`);
        }
      }
      need(!Array.isArray(m.permissions) || m.permissions.includes('canvas'), 'contributes.canvasWidgets requires the "canvas" permission');
    }
  }

  if (isPack) {
    const contributes = contrib ? contrib.sounds || contrib.themes || contrib.agentConfig : m.contributes;
    need(contributes, 'Pack plugins must contribute at least one of: sounds, themes, agentConfig');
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

/** Whether a manifest read again is still the one that was checked before. */
export function isSameManifest(readAgain: unknown, checked: PluginManifest): boolean {
  const { valid, manifest } = validateManifest(readAgain);
  return valid && JSON.stringify(manifest) === JSON.stringify(checked);
}
