import { isRecord, onlyKeys } from './records';
/** Safe generic read discovery only. This is not the full Settings UI inventory. */
export interface SettingsList {
  sections: Array<{ section: string; keys: string[] }>;
}

export interface SettingsDiscoveryV1 extends SettingsList {
  schema_version: 1;
  coverage: 'generic-read-catalog';
  aliases: Record<string, string>;
  operations: {
    read: { tool: 'read_settings'; select: 'listed-sections-or-keys' };
    preview: 'not-provided-by-generic-settings';
    write: 'not-provided-by-generic-settings';
    specialized: 'not-classified';
  };
}

export const SETTINGS_DISCOVERY_MAX_CHARS = 8000;
const MAX_KEYS = 128;
const MAX_SECTIONS = 32;
const name = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(value);

/** Reject old/unknown/malformed host responses rather than treating them as v1 success. */
export function isSettingsDiscoveryV1(value: unknown): value is SettingsDiscoveryV1 {
  if (!isRecord(value) || !onlyKeys(value, ['schema_version', 'coverage', 'sections', 'aliases', 'operations']) || value.schema_version !== 1 || value.coverage !== 'generic-read-catalog'
    || !Array.isArray(value.sections) || value.sections.length > MAX_SECTIONS || !isRecord(value.aliases) || !isRecord(value.operations)) return false;
  const sections = new Set<string>();
  const keys = new Set<string>();
  for (const section of value.sections) {
    if (!isRecord(section) || !onlyKeys(section, ['section', 'keys']) || !name(section.section) || sections.has(section.section) || !Array.isArray(section.keys)) return false;
    sections.add(section.section);
    for (const key of section.keys) {
      if (!name(key) || !key.startsWith(`${section.section}.`) || keys.has(key)) return false;
      keys.add(key);
      if (keys.size > MAX_KEYS) return false;
    }
  }
  const aliases = Object.entries(value.aliases);
  if (aliases.length > MAX_KEYS || aliases.some(([alias, canonical]) => !name(alias) || !name(canonical) || keys.has(alias) || !keys.has(canonical))) return false;
  const operations = value.operations;
  if (!onlyKeys(operations, ['read', 'preview', 'write', 'specialized']) || !isRecord(operations.read) || !onlyKeys(operations.read, ['tool', 'select']) || operations.read.tool !== 'read_settings' || operations.read.select !== 'listed-sections-or-keys'
    || operations.preview !== 'not-provided-by-generic-settings' || operations.write !== 'not-provided-by-generic-settings'
    || operations.specialized !== 'not-classified') return false;
  return JSON.stringify(value).length <= SETTINGS_DISCOVERY_MAX_CHARS;
}
