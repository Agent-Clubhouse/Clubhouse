import type { PermissionsConfig } from './types';

/** Shared by the local writer and remote review; rule strings retain local syntax. */
export function isPermissionRules(value: unknown): value is PermissionsConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rules = value as PermissionsConfig;
  return [rules.allow, rules.deny].every(list => list === undefined || Array.isArray(list) && list.every(rule => typeof rule === 'string'));
}
export function permissionRulesFromLines(allow: string, deny: string): PermissionsConfig {
  const lines = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean);
  const a = lines(allow), d = lines(deny);
  return { ...(a.length && { allow: a }), ...(d.length && { deny: d }) };
}
