/** Versioned annotations for existing generic values. No provider enforcement claim. */
export type SettingsReadSemantics = {
  kind: 'configured-choice' | 'recorded-registration' | 'next-start-resolution' | 'unavailable' | 'uncertain' | 'inapplicable' | 'unclassified';
  /** reported is bounded current-session display evidence, never enforcement. */
  provider_facts: 'not-reported' | 'reported';
  resolution?: 'provider-default-unresolved';
};

export interface SettingsReadValueV1 {
  effective: unknown;
  stored?: unknown;
  source: 'agent' | 'project' | 'app' | 'default' | 'uncertain';
  semantics: SettingsReadSemantics;
  applies?: false;
  reason?: 'dispatcher_off' | 'classic_layout' | 'experimental_off' | 'switch_off';
}
export interface SettingsReadTargetV1 {
  target?: 'agent' | 'project' | 'app';
  id?: string;
  name?: string;
  project_id?: string;
  settings?: Record<string, SettingsReadValueV1>;
  not_applicable?: string[];
  truncated?: true;
  omitted?: string[];
  error?: 'not_found' | 'unreadable';
}
export interface SettingsReadV1 {
  schema_version: 1;
  targets: SettingsReadTargetV1[];
  total: number;
  next_cursor?: string;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
export function isSettingsReadSemantics(value: unknown): value is SettingsReadSemantics {
  return record(value) && only(value, ['kind', 'provider_facts', 'resolution'])
    && (value.provider_facts === 'not-reported' || value.provider_facts === 'reported' && value.kind === 'configured-choice')
    && ['configured-choice', 'recorded-registration', 'next-start-resolution', 'unavailable', 'uncertain', 'inapplicable', 'unclassified'].includes(value.kind as string)
    && (value.resolution === undefined || value.kind === 'configured-choice' && value.resolution === 'provider-default-unresolved');
}

/** Fail closed on legacy/unknown versioned host results, preserving ordinary read behavior. */
export function isSettingsReadV1(value: unknown, detail = true): value is SettingsReadV1 {
  if (!record(value) || !only(value, ['schema_version', 'targets', 'total', 'next_cursor']) || value.schema_version !== 1
    || !Array.isArray(value.targets) || value.targets.length > 25 || !Number.isSafeInteger(value.total) || (value.total as number) < value.targets.length
    || value.next_cursor !== undefined && (typeof value.next_cursor !== 'string' || !/^\d+$/.test(value.next_cursor))) return false;
  for (const row of value.targets) {
    if (!record(row) || !only(row, ['target', 'id', 'name', 'project_id', 'settings', 'not_applicable', 'truncated', 'omitted', 'error'])) return false;
    if (['id', 'name', 'project_id'].some(key => row[key] !== undefined && typeof row[key] !== 'string')
      || !detail && (row.name !== undefined || row.project_id !== undefined)
      || row.truncated !== undefined && row.truncated !== true
      || ['not_applicable', 'omitted'].some(key => row[key] !== undefined && (!Array.isArray(row[key]) || (row[key] as unknown[]).some(item => typeof item !== 'string')))) return false;
    if (row.error !== undefined) {
      if (!['not_found', 'unreadable'].includes(row.error as string) || row.settings !== undefined) return false;
      continue;
    }
    if (!['agent', 'project', 'app'].includes(row.target as string) || !record(row.settings) || Object.keys(row.settings).length > 128) return false;
    for (const [key, setting] of Object.entries(row.settings)) {
      if (key.length > 200 || !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(key) || !record(setting) || !only(setting, ['stored', 'effective', 'source', 'applies', 'reason', 'semantics']) || !('effective' in setting)
        || !detail && 'stored' in setting || setting.applies !== undefined && setting.applies !== false
        || setting.reason !== undefined && !['dispatcher_off', 'classic_layout', 'experimental_off', 'switch_off'].includes(setting.reason as string)
        || !['agent', 'project', 'app', 'default', 'uncertain'].includes(setting.source as string) || !isSettingsReadSemantics(setting.semantics)) return false;
      if (setting.semantics.provider_facts === 'reported' && !['agent.cli.context_window', 'agent.cli.effort'].includes(key)) return false;
    }
  }
  return JSON.stringify(value).length <= 8000;
}
