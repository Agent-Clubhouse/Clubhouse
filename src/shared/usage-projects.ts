/**
 * Settings › Usage, By project (docs/usage-attribution.md): the rollup's
 * `project` rows with their roles, ranked and labeled. A row is the project
 * recorded with the turn, never one worked out from a path or an agent.
 */
import type { UsageRollupRow, UsageRollupTotals } from './usage-rollup.mjs';

/** What a project's label needs from the project list. */
export interface UsageProjectName { id: string; name: string; displayName?: string }

export interface UsageProjectRow extends UsageRollupTotals {
  /** `project:<id>`, `dispatcher` or `unattributed` (the rollup's `project` dimension). */
  project: string;
  /** Unique among the rows it came with. */
  label: string;
  /** The row's turns by agent role. They add up to the row. */
  roles: Array<{ role: string } & UsageRollupTotals>;
}

const PROJECT = 'project:';
const BUCKETS: Readonly<Record<string, string>> = { dispatcher: 'Dispatcher (direct)', unattributed: 'Unattributed' };

/** Reported input plus output. Cached input, cache writes and reasoning are parts of those. Null when neither was reported. */
export function knownTokens(t: Pick<UsageRollupTotals, 'input' | 'output'>): number | null {
  return t.input === null && t.output === null ? null : (t.input ?? 0) + (t.output ?? 0);
}

/** Some turn left out its input or output, so `knownTokens` is a lower bound. */
export function tokensPartial(t: Pick<UsageRollupTotals, 'missing'>): boolean {
  return (t.missing.input ?? 0) > 0 || (t.missing.output ?? 0) > 0;
}

/** Percent of the total's reported tokens, unrounded. Null when either is unknown or the total is zero. */
export function tokenShare(t: UsageRollupTotals, total: UsageRollupTotals | undefined): number | null {
  const part = knownTokens(t);
  const whole = total ? knownTokens(total) : null;
  return part === null || !whole ? null : (part / whole) * 100;
}

/** Most reported tokens first, unknown last. Ties keep one order whatever a project is called. */
function byTokens<T extends UsageRollupTotals>(key: (row: T) => string): (a: T, b: T) => number {
  return (a, b) => (knownTokens(b) ?? -1) - (knownTokens(a) ?? -1) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

/** A project's name, with part or all of its id where the name is missing or another row has it too. */
function labels(keys: readonly string[], names: readonly UsageProjectName[]): Map<string, string> {
  const nameById = new Map(names.map((p) => [p.id, (p.displayName || p.name).trim()]));
  const rows = keys.filter((key) => !(key in BUCKETS)).map((key) => {
    const id = key.slice(PROJECT.length);
    const name = nameById.get(id);
    const base = name || 'Unavailable project';
    return { key, forms: [base, `${base} (${id.slice(-6)})`, `${base} (${id})`], form: name ? 0 : 1 };
  });
  for (let changed = true; changed;) {
    changed = false;
    const uses = new Map<string, number>(Object.values(BUCKETS).map((label) => [label, 1]));
    for (const { forms, form } of rows) uses.set(forms[form], (uses.get(forms[form]) ?? 0) + 1);
    for (const row of rows) {
      if (row.form === 2 || uses.get(row.forms[row.form]) === 1) continue;
      row.form++;
      changed = true;
    }
  }
  return new Map([...Object.entries(BUCKETS), ...rows.map(({ key, forms, form }): [string, string] => [key, forms[form]])]);
}

/** Ranked rows from two groupings of the same rollup: by `project`, and by `project` and `role`. */
export function projectUsageRows(projects: readonly UsageRollupRow[], roles: readonly UsageRollupRow[], names: readonly UsageProjectName[]): UsageProjectRow[] {
  const labelOf = labels(projects.map((r) => r.project ?? 'unattributed'), names);
  return projects.map(({ provider: _p, project = 'unattributed', ...totals }): UsageProjectRow => ({
    ...totals,
    project,
    label: labelOf.get(project) ?? project,
    roles: roles.filter((r) => r.project === project)
      .map(({ provider: _rp, project: _project, role = 'unknown', ...t }) => ({ role, ...t }))
      .sort(byTokens((r) => r.role)),
  })).sort(byTokens((r) => r.project));
}
