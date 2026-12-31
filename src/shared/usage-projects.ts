/**
 * Settings › Usage, By project (docs/usage-attribution.md): the rollup's
 * `project` rows with their roles, ranked and labeled. A row is the project
 * recorded with the turn, never one worked out from a path or an agent.
 */
import { USAGE_ROLLUP_FIGURES } from './usage-rollup.mjs';
import type { UsageRollupRow, UsageRollupTotals } from './usage-rollup.mjs';

/** What a project's label needs from the project list. */
export interface UsageProjectName { id: string; name: string; displayName?: string }

export interface UsageProjectRow extends UsageRollupTotals {
  /** `project:<id>`, `dispatcher` or `unattributed` (the rollup's `project` dimension). */
  project: string;
  /** Unique among the summary's rows. */
  label: string;
  /** The row's turns by agent role. They add up to the row. */
  roles: Array<{ role: string } & UsageRollupTotals>;
}

const PROJECT = 'project:';
const BUCKETS: Readonly<Record<string, string>> = { dispatcher: 'Dispatcher', unattributed: 'Unknown project' };

/** Reported input plus output. Null when neither was reported or the sum cannot be represented as a finite count. */
export function knownTokens(t: Pick<UsageRollupTotals, 'input' | 'output'>): number | null {
  if (t.input === null && t.output === null) return null;
  const valid = (n: number | null) => n === null || (Number.isFinite(n) && n >= 0);
  if (!valid(t.input) || !valid(t.output)) return null;
  const n = (t.input ?? 0) + (t.output ?? 0);
  return Number.isFinite(n) ? n : null;
}

/** Some turn left out its input or output, so `knownTokens` is a lower bound. */
export function tokensPartial(t: Pick<UsageRollupTotals, 'missing'>): boolean {
  return (t.missing.input ?? 0) > 0 || (t.missing.output ?? 0) > 0;
}

/** Percent of reported tokens, unrounded. No percentage without a finite, positive denominator and a finite result. */
export function tokenShare(t: UsageRollupTotals, total: UsageRollupTotals | undefined): number | null {
  const part = knownTokens(t);
  const whole = total ? knownTokens(total) : null;
  if (part === null || whole === null || whole <= 0) return null;
  const share = (part / whole) * 100;
  return Number.isFinite(share) ? share : null;
}

/** Most reported tokens first, unknown last. Ties keep one order whatever a project is called. */
function byTokens<T extends UsageRollupTotals>(key: (row: T) => string): (a: T, b: T) => number {
  return (a, b) => (knownTokens(b) ?? -1) - (knownTokens(a) ?? -1) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

/** The project list is a file that can be damaged or edited by hand, so a name may not be text. */
const nameText = (name: unknown): string => (typeof name === 'string' ? name.trim() : '');

/** A project's name, with part or all of its id where the name is missing or another row has it too. */
export function projectLabels(keys: Iterable<string>, names: readonly UsageProjectName[]): Map<string, string> {
  const nameById = new Map(names.map((p) => [p.id, nameText(p.displayName) || nameText(p.name)]));
  const rows = [...new Set(keys)].filter((key) => !(key in BUCKETS)).map((key) => {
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
export function projectUsageRows(projects: readonly UsageRollupRow[], roles: readonly UsageRollupRow[], labels: ReadonlyMap<string, string>): UsageProjectRow[] {
  return projects.map(({ provider: _p, project = 'unattributed', ...totals }): UsageProjectRow => ({
    ...totals,
    project,
    label: labels.get(project) ?? project,
    roles: roles.filter((r) => r.project === project)
      .map(({ provider: _rp, project: _project, role = 'unknown', ...t }) => ({ role, ...t }))
      .sort(byTokens((r) => r.role)),
  })).sort(byTokens((r) => r.project));
}

/** Totals of turns counted apart, such as each provider's. A figure stays null only when no part reported it. */
export function sumUsage(parts: readonly UsageRollupTotals[]): UsageRollupTotals {
  const add = (of: (t: UsageRollupTotals) => number | null | undefined) => parts.reduce<number | null>((sum, t) => {
    const n = of(t) ?? null;
    return n === null ? sum : (sum ?? 0) + n;
  }, null);
  const sum: UsageRollupTotals = {
    turns: 0, turnsWithoutUsage: 0, turnsWithoutId: 0, missing: {}, sources: {},
    input: add((t) => t.input), cachedInput: add((t) => t.cachedInput), cacheWrite: add((t) => t.cacheWrite),
    output: add((t) => t.output), reasoning: add((t) => t.reasoning), uncachedInput: add((t) => t.uncachedInput),
  };
  for (const t of parts) {
    sum.turns += t.turns;
    sum.turnsWithoutUsage += t.turnsWithoutUsage;
    sum.turnsWithoutId += t.turnsWithoutId;
    for (const key of USAGE_ROLLUP_FIGURES) if (t.missing[key]) sum.missing[key] = (sum.missing[key] ?? 0) + t.missing[key];
    for (const [source, turns] of Object.entries(t.sources)) sum.sources[source] = (sum.sources[source] ?? 0) + turns;
  }
  return sum;
}

function grouped<T>(items: readonly T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return [...groups.values()];
}

/** Several providers' project rows as one ranked list, each project and each of its roles once. */
export function combineProjectRows(rows: readonly UsageProjectRow[]): UsageProjectRow[] {
  return grouped(rows, (r) => r.project).map((same): UsageProjectRow => ({
    ...sumUsage(same),
    project: same[0].project,
    label: same[0].label,
    roles: grouped(same.flatMap((r) => r.roles), (r) => r.role)
      .map((parts) => ({ role: parts[0].role, ...sumUsage(parts) }))
      .sort(byTokens((r) => r.role)),
  })).sort(byTokens((r) => r.project));
}
