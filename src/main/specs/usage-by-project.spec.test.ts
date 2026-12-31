/** Binds specs/usage-by-project.feature to the usage reader, from files like the ones the app writes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import fixture from '../../../specs/fixtures/usage-by-project.json';

vi.mock('../telemetry/local-control', () => ({ getLogDir: () => '/nonexistent-log-dir' }));
vi.mock('../services/log-settings', () => ({ getSettings: () => ({ enabled: true, namespaces: {}, minLogLevel: 'info' }) }));
vi.mock('../services/provider-quota', () => ({ readProviderQuota: vi.fn(), forceProviderQuota: vi.fn(), peekQuotaWindowTimes: vi.fn(() => ({})) }));
vi.mock('../services/quota-history', () => ({ quotaHistory: vi.fn(() => ({})), quotaHistoryV2: vi.fn(() => ({})) }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

import { rollupUsage, USAGE_ROLLUP_FIGURES, type UsageRollupTotals } from '../../shared/usage-rollup.mjs';
import { combineProjectRows, knownTokens, sumUsage, tokenShare, tokensPartial, type UsageProjectName, type UsageProjectRow } from '../../shared/usage-projects';
import type { UsageSummary } from '../../shared/usage-summary';
import { createAnnexAppParityHost, type AnnexAppParityDeps } from '../services/annex-app-parity';
import { readUsageSummary } from '../services/usage-summary';

type Meta = Record<string, unknown>;
const NOW = Date.parse(fixture.now);
const { all, 'claude-code': claude, 'codex-cli': codex } = fixture.expected;

let dir: string;
let storeDir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-by-project-'));
  storeDir = path.join(dir, 'usage');
  fs.mkdirSync(storeDir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (meta: Meta, msg = 'Usage turn') => JSON.stringify({ t: 'diag', ts: meta.at ?? fixture.now, ns: 'core:usage', level: 'info', msg, meta });
function record({ store = [], log = [], raw = [] }: { store?: Meta[]; log?: string[]; raw?: string[] }): void {
  if (store.length + raw.length > 0) fs.writeFileSync(path.join(storeDir, `usage-${fixture.since}.jsonl`), `${[...store.map((m) => line(m)), ...raw].join('\n')}\n`);
  if (log.length > 0) fs.writeFileSync(path.join(dir, 'telemetry-a.jsonl'), `${log.join('\n')}\n`);
}
const recordMain = () => record({
  store: fixture.store,
  log: [...fixture.log.turns.map((m) => line(m)), ...fixture.log.finals.map((m) => line(m, 'Usage session total'))],
});
const read = (deps: { projects?: UsageProjectName[]; linesRecorded?: boolean } = {}) => readUsageSummary(1, {
  dir, storeDir, now: NOW, readQuota: async () => { throw new Error('not read here'); }, linesRecorded: deps.linesRecorded ?? true,
  projectNames: async () => deps.projects ?? fixture.projects,
});

const rowsOf = (summary: UsageSummary, provider?: string): UsageProjectRow[] => {
  if (!provider) return combineProjectRows([...summary.providers, ...summary.otherProviders].flatMap((p) => p.projects ?? []));
  const rows = summary.providers.find((p) => p.id === provider)?.projects;
  if (!rows) throw new Error('No project rows');
  return rows;
};
/** The totals Settings > Usage already shows, for every provider. */
const totalOf = (summary: UsageSummary) => sumUsage([...summary.providers.flatMap((p) => p.usage ?? []), ...summary.otherProviders]);
const shown = (rows: UsageProjectRow[], total: UsageRollupTotals | undefined) => rows.map((r) => ({
  project: r.project, label: r.label, tokens: knownTokens(r), partial: tokensPartial(r), turns: r.turns, input: r.input, output: r.output,
  sharePercent: tokenShare(r, total), roles: r.roles.map((role) => ({ role: role.role, tokens: knownTokens(role), turns: role.turns })),
}));
const near = (rows: ReadonlyArray<{ sharePercent: number }>) => rows.map((r) => ({ ...r, sharePercent: expect.closeTo(r.sharePercent, 8) }));

/** Every figure, missing count and turn count of the parts adds up to the whole, unrounded. */
function expectReconciled(parts: UsageRollupTotals[], whole: UsageRollupTotals): void {
  const sum = (of: (t: UsageRollupTotals) => number | null | undefined) => parts.reduce((n, t) => n + (of(t) ?? 0), 0);
  for (const key of ['turns', 'turnsWithoutUsage', 'turnsWithoutId'] as const) expect(sum((t) => t[key]), key).toBe(whole[key]);
  for (const key of [...USAGE_ROLLUP_FIGURES, 'uncachedInput'] as const) {
    expect(sum((t) => t[key]), key).toBe(whole[key] ?? 0);
    expect(parts.every((t) => t[key] === null), `${key} unknown`).toBe(whole[key] === null);
  }
  for (const key of USAGE_ROLLUP_FIGURES) expect(sum((t) => t.missing[key]), `missing ${key}`).toBe(whole.missing[key] ?? 0);
}

describe('Usage by project', () => {
  it('Projects are ranked by reported tokens and reconcile to the total', async () => {
    recordMain();
    const summary = await read();
    const rows = rowsOf(summary);
    expect(shown(rows, totalOf(summary))).toEqual(near(all.rows));
    expect(knownTokens(totalOf(summary))).toBe(all.tokens);
    expect(tokensPartial(totalOf(summary))).toBe(all.partial);
    expect(totalOf(summary).turns).toBe(all.turns);
    expectReconciled(rows, totalOf(summary));
    expectReconciled(summary.roles, totalOf(summary));
    for (const row of rows) expectReconciled(row.roles, row);
    // The parts are kept as parts: 30 cached and 10 reasoning are inside Alpha's 180.
    expect(rows[0]).toMatchObject({ cachedInput: 30, reasoning: 10 });
  });

  it('counts the repeated turn and the session total as skipped, not as use', () => {
    const lines = [...fixture.store, ...fixture.log.turns].map((m) => JSON.parse(line(m)) as unknown);
    const finals = fixture.log.finals.map((m) => JSON.parse(line(m, 'Usage session total')) as unknown);
    const out = rollupUsage([...lines, ...finals], { groupBy: ['project'] });
    expect(out).toMatchObject({ repeats: 1, sessionTotalsSkipped: 1, totals: { turns: all.turns } });
  });

  it('A provider filter uses the same turns and its own denominator', async () => {
    recordMain();
    const summary = await read();
    for (const [id, expected] of [['claude-code', claude], ['codex-cli', codex]] as const) {
      const total = summary.providers.find((p) => p.id === id)!.usage!;
      const rows = rowsOf(summary, id);
      expect(shown(rows, total)).toEqual(near(expected.rows));
      expect([knownTokens(total), tokensPartial(total), total.turns]).toEqual([expected.tokens, expected.partial, expected.turns]);
      expectReconciled(rows, total);
      for (const row of rows) expectReconciled(row.roles, row);
    }
    expectReconciled(summary.providers.flatMap((p) => p.projects ?? []), totalOf(summary));
    expect(rowsOf(summary, 'copilot-cli')).toEqual([]);
  });

  it('counts a provider Clubhouse doesn’t know', async () => {
    record({ store: [...fixture.store, { ...fixture.store[0], recordId: 'future', provider: 'future-cli', input: 7, output: 1 }] });
    const summary = await read();
    expect(summary.otherProviders[0].projects?.map((r) => [r.label, knownTokens(r)])).toEqual([['Alpha', 8]]);
    expect(knownTokens(rowsOf(summary)[0])).toBe(188);
    expectReconciled(rowsOf(summary), totalOf(summary));
  });

  it('groups by model and project over the same turns', () => {
    const out = rollupUsage(fixture.store.map((m) => JSON.parse(line(m)) as unknown), { groupBy: ['model', 'project'] });
    expectReconciled(out.rows, out.totals);
  });

  it('Usage stays with the project recorded for the turn', async () => {
    record({ store: fixture.identity.turns });
    const summary = await read({ projects: fixture.identity.projects });
    const rows = rowsOf(summary);
    expect(rows.map((r) => [r.project, r.label, knownTokens(r)])).toEqual(fixture.identity.expected);
    expectReconciled(rows, totalOf(summary));
    expect(JSON.stringify(summary)).not.toContain('not-an-id');
  });

  it('keeps every row and figure when project names can’t be read', async () => {
    recordMain();
    const summary = await readUsageSummary(1, {
      dir, storeDir, now: NOW, readQuota: async () => { throw new Error('not read here'); }, linesRecorded: true,
      projectNames: async () => { throw new Error('unreadable'); },
    });
    expect(rowsOf(summary).map((r) => [r.project, r.label, knownTokens(r)])).toEqual([
      [all.rows[0].project, 'Unavailable project (alpha1)', 180], ['dispatcher', 'Dispatcher', 45],
      [all.rows[2].project, 'Unavailable project (beta22)', 15], ['unattributed', 'Unknown project', 11],
    ]);
  });

  it.each([7, { text: 'Alpha' }, true, null, ['Alpha']])('keeps every row and figure when a project’s display name is damaged: %j', async (displayName) => {
    recordMain();
    const expected = await read();
    // One damaged name on a project in use, and one on a project with no turns.
    const damaged = [...fixture.projects.map((p, i) => (i === 0 ? { ...p, displayName } : p)), { id: 'unused', name: 'Unused', displayName }];
    expect(await read({ projects: damaged as UsageProjectName[] })).toEqual(expected);
  });

  it('sends a paired computer the usage without its project rows, names or ids', async () => {
    record({ store: [...fixture.store, { ...fixture.store[0], recordId: 'future', provider: 'future-cli', input: 7, output: 1 }] });
    const summary = await read();
    expect(rowsOf(summary).map((r) => r.label)).toContain('Alpha');
    expect(summary.otherProviders[0].projects).toHaveLength(1);
    const host = createAnnexAppParityHost({
      readUsageSummary: async () => summary, maskSyntheticQuotaView: (_id: string, view: unknown) => view, providerQuotaProjections: () => ({}),
    } as unknown as AnnexAppParityDeps);
    const reply = await host.readUsageSummary(new URLSearchParams('days=1'), () => true);
    expect(reply.status).toBe(200);
    const sent = JSON.stringify(reply.body);
    for (const secret of ['"projects"', ...fixture.projects.flatMap((p) => [p.id, p.name])]) expect(sent).not.toContain(secret);
    const body = reply.body as UsageSummary;
    expect(totalOf(body)).toEqual(totalOf(summary));
    expect(body.roles).toEqual(summary.roles);
  });

  it('Unknown use is not shown as zero', async () => {
    record({ store: fixture.unknownAndZero.turns });
    const summary = await read();
    const rows = rowsOf(summary);
    expect(rows.map((r) => ({ project: r.project, tokens: knownTokens(r), partial: tokensPartial(r), sharePercent: tokenShare(r, totalOf(summary)) })))
      .toEqual(fixture.unknownAndZero.expected);
    expectReconciled(rows, totalOf(summary));
  });

  it.each([
    ['usage recording is off', { linesRecorded: false }, []],
    ['a recorded line is damaged', {}, ['{"ts":"2026-12-30T09']],
  ])('Missing history is not presented as complete: %s', async (_what, deps, raw) => {
    record({ store: fixture.store, raw });
    fs.writeFileSync(path.join(storeDir, 'tracking.json'), JSON.stringify({ version: 1, since: '2026-12-01T00:00:00.000Z' }));
    const summary = await read(deps);
    expect(summary.partialHistory).toBe(true);
    expect(rowsOf(summary).map((r) => knownTokens(r))).toEqual(all.rows.map((r) => r.tokens));
  });

  it('A period with no recorded turns has no project rows', async () => {
    expect(await read()).toMatchObject({ noLines: true });
    expect(rowsOf(await read())).toEqual([]);
  });
});
