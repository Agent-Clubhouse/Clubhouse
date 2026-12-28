import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { AGY_GROUP_QUOTA_WINDOWS, AGY_QUOTA_AS_OF } from './__fixtures__/antigravity-group-quota';
import {
  BUILTIN_PRESETS,
  HELPER_DIFFICULTIES,
  HELPER_ROUTING_FALLBACKS,
  HELPER_ROUTING_LABELS,
  HELPER_ROUTING_REASONS,
  PRESET_CELL_STATES,
  PRESET_PROVIDERS,
  QUOTA_REFETCH_FLOOR_SECONDS,
  QUOTA_STALE_MS,
  classifyQuota,
  describeRouting,
  isPresetModel,
  minimalRouting,
  normalizeSavedPresets,
  AUTO_LEVELS,
  AUTO_LEVEL_FOLLOWS,
  isAutoLevel,
  isHelperDifficulty,
  quotaRefetchDelaySeconds,
  routingLabel,
  type HelperRouting,
  type QuotaWindow,
  antigravityAutoQuota,
  antigravityGroupForModel,
  isUntriedPool,
  poolLabel,
  poolQuota,
  quotaPools,
} from './helper-routing';

const routing: HelperRouting = {
  mode: 'preset', balanced: false, decidedAt: '2026-11-01T00:00:00.000Z', policyVersion: 1, fallback: 'none', context: { status: 'none' },
  requested: { provider: null, model: null, effort: null, difficulty: 'hard' },
  resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: 'hard' },
  source: { provider: 'orchestrator', model: 'builtin_mapping', effort: 'builtin_mapping' },
  reason: 'preset_on_cli',
};

describe('helper routing', () => {
  it('has a built-in for every provider and difficulty, and only the agreed values', () => {
    for (const provider of PRESET_PROVIDERS) {
      for (const difficulty of HELPER_DIFFICULTIES) expect(isPresetModel(BUILTIN_PRESETS[provider][difficulty].model)).toBe(true);
    }
    expect(BUILTIN_PRESETS).toEqual({
      'claude-code': { easy: { model: 'haiku', effort: 'low' }, medium: { model: 'sonnet', effort: 'medium' }, hard: { model: 'opus', effort: 'high' } },
      'codex-cli': { easy: { model: 'gpt-6-luna', effort: 'low' }, medium: { model: 'gpt-6.1-terra', effort: 'medium' }, hard: { model: 'gpt-6.1-sol', effort: 'high' } },
      'copilot-cli': { easy: { model: 'claude-haiku-5.5', effort: 'low' }, medium: { model: 'claude-sonnet-5.5', effort: 'medium' }, hard: { model: 'claude-opus-5.5', effort: 'high' } },
      'antigravity-cli': { easy: { model: 'default', effort: null }, medium: { model: 'default', effort: null }, hard: { model: 'default', effort: null } },
    });
  });

  it('keeps only valid stored cells', () => {
    expect(normalizeSavedPresets({
      'claude-code': { hard: { model: 'opus', effort: 'max' }, easy: { model: 'has space', effort: 'low' }, nope: { model: 'opus' } },
      'codex-cli': { easy: { model: 'x', effort: 'BAD;' }, hard: { model: 'y' } },
      'copilot-cli': { easy: { model: 'x', effort: null }, hard: { model: 'y', effort: 'BAD;' } },
      'other-cli': { easy: { model: 'x', effort: null } },
    })).toEqual({
      'claude-code': { hard: { model: 'opus', effort: 'max' } },
      'codex-cli': { hard: { model: 'y', effort: null } },
      'copilot-cli': { easy: { model: 'x', effort: null } },
    });
    for (const raw of [null, 'x', [], 3]) expect(normalizeSavedPresets(raw)).toEqual({});
  });

  it('keeps a valid minimum and maximum, and drops a bad one, like any level (#3044)', () => {
    expect(normalizeSavedPresets({
      'claude-code': { minimum: { model: 'haiku', effort: null }, maximum: { model: 'opus', effort: 'BAD;' } },
      'codex-cli': { maximum: { model: 'gpt-6.1-sol', effort: 'xhigh' }, minimum: { model: '-c' } },
    })).toEqual({ 'claude-code': { minimum: { model: 'haiku', effort: null } }, 'codex-cli': { maximum: { model: 'gpt-6.1-sol', effort: 'xhigh' } } });
  });

  it('orders the levels cheapest first, and keeps start_helper\'s difficulties as they were (#3044)', () => {
    expect(AUTO_LEVELS).toEqual(['minimum', 'easy', 'medium', 'hard', 'maximum']);
    expect(HELPER_DIFFICULTIES).toEqual(['easy', 'medium', 'hard']);
    expect(AUTO_LEVEL_FOLLOWS).toEqual({ minimum: 'easy', maximum: 'hard' });
    expect(isAutoLevel('minimum')).toBe(true);
    expect(isAutoLevel('extreme')).toBe(false);
    expect(isHelperDifficulty('minimum')).toBe(false);
  });

  it('accepts ids a CLI lists, and nothing that could be an argument or shell syntax', () => {
    for (const ok of ['opus', 'opus[1m]', 'gpt-6.1-sol', 'claude-opus-5-5', 'default']) expect(isPresetModel(ok)).toBe(true);
    for (const bad of ['', '-c', 'a b', 'x;y', '$(x)', 'a'.repeat(129), 3, null]) expect(isPresetModel(bad)).toBe(false);
  });

  it('has words for every advertised code, and a generic line for one it doesn\'t know', () => {
    for (const code of HELPER_ROUTING_REASONS) expect(HELPER_ROUTING_LABELS.reason[code]).toBeTruthy();
    for (const code of HELPER_ROUTING_FALLBACKS) expect(HELPER_ROUTING_LABELS.fallback[code]).toBeTruthy();
    for (const code of PRESET_CELL_STATES) expect(HELPER_ROUTING_LABELS.cell[code]).toBeTruthy();
    expect(routingLabel('reason', 'from_the_future')).toBe(HELPER_ROUTING_LABELS.generic.unknownCode);
  });

  it('never words unknown quota as available, or claims more than it knows', () => {
    expect(HELPER_ROUTING_LABELS.quota.unknown).toBe('Unknown');
    const words = JSON.stringify(HELPER_ROUTING_LABELS).toLowerCase();
    for (const claim of ['cheapest', 'best', 'optimal', 'guaranteed', 'verified capacity']) expect(words).not.toContain(claim);
  });

  it('has words for every source of the Auto setting, and no label calls unknown quota healthy', () => {
    for (const source of ['agent', 'project', 'app', 'default', 'mcp_off', 'dispatcher_locked'] as const) expect(HELPER_ROUTING_LABELS.autoSource[source]).toBeTruthy();
    expect(JSON.stringify(HELPER_ROUTING_LABELS).toLowerCase()).not.toContain('healthy');
  });

  it('the snapshot form is codes only', () => {
    expect(minimalRouting(routing)).toEqual({ mode: 'preset', difficulty: 'hard', provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', reason: 'preset_on_cli' });
  });

  it('says what a helper runs on and why', () => {
    expect(describeRouting(routing)).toBe('gpt-6.1-sol, high effort. From the helper settings for this difficulty.');
    expect(describeRouting({ ...routing, resolved: { ...routing.resolved, model: null, effort: null }, reason: 'explicit_request' }))
      .toBe('its default model. You or the orchestrator chose this.');
    expect(describeRouting({ ...routing, mode: 'auto', reason: 'rerouted_on_wake' }))
      .toBe('gpt-6.1-sol, high effort. Re-routed on wake using current Smart routing conditions.');
  });

  it('a last-resort receipt says plainly that its quota is unknown', () => {
    const description = describeRouting({ ...routing, reason: 'last_resort_unmeasured', resolved: { ...routing.resolved, provider: 'copilot-cli' } });
    expect(description).toContain('Its quota is unknown. No provider with readable plan usage was eligible.');
    expect(description).not.toMatch(/healthy|capacity|cheapest/i);
  });

  it('the built-in Orchestrator block makes no claims of cost or preference', () => {
    // Keep the Auto default, user-request exceptions and fallback in the shipped instructions.
    const text = fs.readFileSync(path.join(__dirname, '../main/services/managed-agents/builtin-text/orchestrator.md'), 'utf8');
    expect(text).toContain('When Smart routing is on, default to `provider: "auto"` with a `difficulty`');
    expect(text).toContain('only when the user asked for it, or for a deliberate user-requested case such as a security review');
    expect(text).toContain('The task needing it alone is not a reason.');
    expect(text).toContain('start the helper again with just the `difficulty`');
    expect(text).not.toContain('only when the task or the user needs that one');
    expect(text).toContain('difficulty');
    expect(text).toContain('provider: "auto"');
    // cli is provider's older name and still works (#2776), so the block still says so.
    expect(text).toContain('the older name `cli` still works');
    expect(text).not.toMatch(/\b(cheap|cheaper|cheapest|best provider|preferred provider|free tier)\b/i);
  });
});

describe('classifyQuota', () => {
  const NOW = 1_800_000_000_000;
  const week = (usedPercent?: number, extra: object = {}): QuotaWindow => ({ name: 'week', ...(usedPercent !== undefined && { usedPercent }), resetsAt: NOW + 1000, asOf: NOW, ...extra });
  const hours = (usedPercent?: number, extra: object = {}): QuotaWindow => ({ name: '5h', ...(usedPercent !== undefined && { usedPercent }), resetsAt: NOW + 500, asOf: NOW, ...extra });

  it.each([
    [0, 'known'], [79, 'known'], [80, 'low'], [94, 'low'], [95, 'near_limit'], [100, 'near_limit'],
  ])('%i%% used is %s, and used percent alone is never exhausted', (used, state) => {
    expect(classifyQuota([week(used)], NOW).state).toBe(state);
  });

  it('exhausted only when the provider says so, at any percent', () => {
    expect(classifyQuota([week(10, { limitReached: true })], NOW)).toMatchObject({ state: 'exhausted', limitingWindow: 'weekly' });
    expect(classifyQuota([week(undefined, { limitReached: true })], NOW).state).toBe('exhausted');
  });

  it('the reported limit decides, with its own window and reset, over a fuller one', () => {
    expect(classifyQuota([week(90), hours(10, { limitReached: true })], NOW)).toMatchObject({ state: 'exhausted', limitingWindow: 'fiveHour', resetsAt: new Date(NOW + 500).toISOString() });
  });

  it('the most constrained window sets the state, and the reset comes from that window', () => {
    expect(classifyQuota([week(41), hours(85)], NOW)).toMatchObject({
      state: 'low', limitingWindow: 'fiveHour', resetsAt: new Date(NOW + 500).toISOString(),
      weekly: { usedPercent: 41 }, fiveHour: { usedPercent: 85 },
    });
  });

  it('a tie goes to the later reset', () => {
    expect(classifyQuota([hours(50), week(50)], NOW).limitingWindow).toBe('weekly');
  });

  it('an unreadable window lets the other decide, and is recorded', () => {
    expect(classifyQuota([week(41), hours()], NOW)).toMatchObject({ state: 'known', limitingWindow: 'weekly', unreadableWindows: ['fiveHour'] });
  });

  it('nothing readable is unknown, never a number', () => {
    expect(classifyQuota([week(), hours()], NOW)).toMatchObject({ state: 'unknown', unknownReason: 'read_failed' });
    expect(classifyQuota([], NOW)).toMatchObject({ state: 'unknown' });
  });

  it('a plan with no five-hour window isn\'t a missing reading', () => {
    const view = classifyQuota([week(41)], NOW);
    expect(view.fiveHour).toBeNull();
    expect(view).not.toHaveProperty('unreadableWindows');
  });

  it('a window past its reset says nothing', () => {
    expect(classifyQuota([week(99, { resetsAt: NOW - 1 }), hours(10)], NOW)).toMatchObject({ state: 'known', limitingWindow: 'fiveHour' });
  });

  it('a reading older than 15 minutes is stale, keeping its asOf', () => {
    const old = NOW - QUOTA_STALE_MS - 1;
    expect(classifyQuota([week(10, { asOf: old })], NOW)).toMatchObject({ state: 'unknown', unknownReason: 'stale', asOf: new Date(old).toISOString() });
    expect(classifyQuota([week(10, { asOf: NOW - QUOTA_STALE_MS })], NOW).state).toBe('known');
  });

  it('asOf is the oldest reading that counted', () => {
    expect(classifyQuota([week(10, { asOf: NOW - 60_000 }), hours(10)], NOW).asOf).toBe(new Date(NOW - 60_000).toISOString());
  });

  it('uses a current short reading while retaining evidence of a future-dated weekly window', () => {
    expect(classifyQuota([week(99, { asOf: NOW + 60_000, limitReached: true }), hours(10)], NOW)).toMatchObject({
      state: 'known', limitingWindow: 'fiveHour', asOf: new Date(NOW).toISOString(),
      weekly: null, fiveHour: { usedPercent: 10 }, incompleteWindows: ['weekly'],
    });
  });

  it.each([NOW + 60_000, NaN, Infinity, -Infinity, -Number.MAX_VALUE])('rejects an invalid reading time of %s', (asOf) => {
    const invalid = week(5, { asOf });
    expect(classifyQuota([invalid], NOW)).toEqual({
      state: 'unknown', unknownReason: 'read_failed', asOf: null,
      weekly: null, fiveHour: null, incompleteWindows: ['weekly'],
    });
    const old = NOW - QUOTA_STALE_MS - 1;
    expect(classifyQuota([invalid, hours(10, { asOf: old })], NOW)).toMatchObject({
      state: 'unknown', unknownReason: 'read_failed', asOf: new Date(old).toISOString(),
      incompleteWindows: ['weekly', 'fiveHour'],
    });
  });

  it.each([
    { usedPercent: NaN }, { usedPercent: Infinity }, { usedPercent: -1 }, { usedPercent: 101 },
    { resetsAt: NaN }, { resetsAt: Infinity }, { resetsAt: Number.MAX_VALUE },
  ])('omits an invalid weekly window from the view and classification (%j)', (extra) => {
    expect(classifyQuota([week(5, extra)], NOW)).toMatchObject({
      state: 'unknown', unknownReason: 'read_failed', asOf: new Date(NOW).toISOString(),
      weekly: null, incompleteWindows: ['weekly'],
    });
  });

  it('a model\'s limit is shown but only counts when that model is chosen, by exact name', () => {
    const windows = [week(10), { name: 'week:Fable', usedPercent: 99, resetsAt: NOW + 1000, asOf: NOW }, { name: 'week_opus', usedPercent: 96, asOf: NOW }];
    expect(classifyQuota(windows, NOW)).toMatchObject({
      state: 'known', limitingWindow: 'weekly',
      modelWindows: [{ name: 'Fable', usedPercent: 99 }, { name: 'opus', usedPercent: 96 }],
    });
    expect(classifyQuota(windows, NOW, { model: 'Fable' })).toMatchObject({ state: 'near_limit', limitingWindow: 'model:Fable' });
    expect(classifyQuota(windows, NOW, { model: 'opus' })).toMatchObject({ state: 'near_limit', limitingWindow: 'model:opus' });
    expect(classifyQuota(windows, NOW, { model: 'fable' }).state).toBe('near_limit');
    expect(classifyQuota(windows, NOW, { model: 'sonnet' }).state).toBe('known');
  });

  it('another duration still counts, named other', () => {
    expect(classifyQuota([{ name: '1d', usedPercent: 85, asOf: NOW }, week(10)], NOW)).toMatchObject({ state: 'low', limitingWindow: 'other' });
  });

  it('keeps content-free evidence of other windows and provider-reported limits', () => {
    expect(classifyQuota([
      week(10), hours(undefined, { limitReached: true }),
      { name: '1d', usedPercent: 85, resetsAt: NOW + 1000, asOf: NOW },
    ], NOW)).toMatchObject({
      state: 'exhausted', limitingWindow: 'fiveHour',
      fiveHour: { usedPercent: null, limitReached: true },
      otherWindows: [{ usedPercent: 85, resetsAt: new Date(NOW + 1000).toISOString() }],
    });
  });
});

describe('quotaRefetchDelaySeconds', () => {
  const after = (refreshAfterSeconds?: number) => ({ quota: { ...(refreshAfterSeconds !== undefined && { refreshAfterSeconds }) } });

  it('takes the soonest provider', () => {
    expect(quotaRefetchDelaySeconds({ a: after(300), b: after(60) })).toBe(60);
  });

  it('a 0, or anything under the floor, waits the floor, so a client can\'t spin', () => {
    expect(quotaRefetchDelaySeconds({ a: after(0), b: after(300) })).toBe(QUOTA_REFETCH_FLOOR_SECONDS);
    expect(quotaRefetchDelaySeconds({ a: after(3) })).toBe(QUOTA_REFETCH_FLOOR_SECONDS);
  });

  it('a provider with none asks for nothing', () => {
    expect(quotaRefetchDelaySeconds({ a: after(), b: after(60) })).toBe(60);
    expect(quotaRefetchDelaySeconds({ a: after(), b: {} })).toBeNull();
    expect(quotaRefetchDelaySeconds({})).toBeNull();
  });
});

describe('quota pools (#5689)', () => {
  const now = Date.parse('2027-01-15T08:00:00.000Z');
  const reset = new Date(now + 3 * 86_400_000).toISOString();
  const asOf = new Date(now).toISOString();
  type Bucket = { group: string; bucket: string; window: string; usedPercent: number | null; resetsAt: string | null; limitReached?: boolean };
  const weekly = (group: string, usedPercent: number, resetsAt: string | null = reset): Bucket => ({ group, bucket: 'Weekly limit', window: 'weekly', usedPercent, resetsAt });
  const reading = (...buckets: Bucket[]) => ({ state: 'known' as const, source: 'cli_query' as const, asOf, buckets });

  it('finds no pools in a reading without groups, or with only one', () => {
    expect(quotaPools('claude-code', { state: 'known', source: 'cli_query', asOf, weekly: { usedPercent: 10, resetsAt: reset } }, now)).toEqual([]);
    expect(quotaPools('antigravity-cli', reading(weekly('Models', 10)), now)).toEqual([]);
    expect(quotaPools('antigravity-cli', { state: 'unknown', unknownReason: 'read_failed', source: 'cli_query', asOf: null }, now)).toEqual([]);
  });

  it('scopes each pool to its own windows, for any CLI whose reading has groups', () => {
    for (const provider of ['antigravity-cli', 'future-cli']) {
      const pools = quotaPools(provider, reading(weekly('A', 100), weekly('B', 30)), now);
      expect(pools.map((p) => [p.id, p.quota.state, p.quota.weekly?.usedPercent])).toEqual([['A', 'near_limit', 100], ['B', 'known', 30]]);
    }
  });

  it('reads a pool at 0% with no reset time as not used yet: unknown, not room', () => {
    const buckets = [weekly('A', 40), weekly('B', 0, null)];
    expect(isUntriedPool(buckets, 'B')).toBe(true);
    expect(isUntriedPool(buckets, 'A')).toBe(false);
    // Any use, a real reset time or a reached limit is a reading.
    expect(isUntriedPool([weekly('B', 0)], 'B')).toBe(false);
    expect(isUntriedPool([weekly('B', 1, null)], 'B')).toBe(false);
    expect(isUntriedPool([{ ...weekly('B', 0, null), limitReached: true }], 'B')).toBe(false);
    expect(isUntriedPool(buckets, 'missing')).toBe(false);
    const pool = poolQuota('antigravity-cli', reading(...buckets), 'B', now);
    expect(pool).toMatchObject({ id: 'B', untried: true, quota: { state: 'unknown', unknownReason: 'not_read' } });
    expect(pool.quota).not.toHaveProperty('limitingWindow');
  });

  it('leaves a pool not used yet out of the CLI\'s overall reading while another pool has one', () => {
    // A's only reading is its 5-hour window; B's untouched 0% weekly would otherwise read as weekly room.
    const fiveHour: Bucket = { group: 'A', bucket: '5-hour limit', window: '5h', usedPercent: 40, resetsAt: new Date(now + 3_600_000).toISOString() };
    const overall = antigravityAutoQuota('antigravity-cli', reading(fiveHour, weekly('B', 0, null)), now);
    expect(overall).toMatchObject({ state: 'known', limitingWindow: 'fiveHour' });
    expect(overall.weekly).toBeNull();
    // With every pool untried, nothing is left out.
    expect(antigravityAutoQuota('antigravity-cli', reading(weekly('A', 0, null), weekly('B', 0, null)), now).weekly?.usedPercent).toBe(0);
  });

  it('shows a pool name on one line', () => {
    expect(poolLabel(' Claude and\nGPT   models ')).toBe('Claude and GPT models');
    expect(poolLabel('x'.repeat(100))).toHaveLength(64);
    // Bidi overrides and isolates can't reorder what's around the label, and C1 controls go too.
    expect(poolLabel('Gemini\u202EsledoM')).toBe('Gemini sledoM');
    expect(poolLabel('\u2066Pool\u2069 \u202AA\u202C\u2067\u2068\u202B\u202D')).toBe('Pool A');
    expect(poolLabel('a\u0085b\u009Fc\u007Fd')).toBe('a b c d');
    expect(poolLabel('Claude and GPT models')).toBe('Claude and GPT models');
  });
});

describe('independent group exhaustion (#5760)', () => {
  const now = AGY_QUOTA_AS_OF;
  const reading = (windows = AGY_GROUP_QUOTA_WINDOWS) => ({ ...classifyQuota(windows, now), source: 'cli_query' as const });

  it.each([false, true])('keeps the healthy group available regardless of group order (reversed: %s)', (reversed) => {
    const quota = reading(reversed ? [...AGY_GROUP_QUOTA_WINDOWS].reverse() : AGY_GROUP_QUOTA_WINDOWS);
    expect(quota.state).toBe('exhausted');
    expect(quota.unscopedLimitReached).toBe(false);
    const healthy = antigravityAutoQuota('antigravity-cli', quota, now, { group: 'Gemini Models' });
    expect(healthy).toMatchObject({ state: 'known', weekly: { usedPercent: 0 }, fiveHour: { usedPercent: 0 } });
    expect(healthy.otherWindows).toBeUndefined();
    expect(healthy.unscopedLimitReached).toBe(false);
    expect(antigravityAutoQuota('antigravity-cli', quota, now, { group: 'Claude and GPT models' }).state).toBe('exhausted');
    expect(antigravityAutoQuota('antigravity-cli', quota, now).state).toBe('exhausted');
    // Reprojecting the aggregate must preserve the original scope evidence.
    expect(antigravityAutoQuota('antigravity-cli', antigravityAutoQuota('antigravity-cli', quota, now), now, { group: 'Gemini Models' }).state).toBe('known');
  });

  it('selects the healthy model group and pool from an exhausted aggregate', () => {
    const quota = reading();
    expect(antigravityAutoQuota('antigravity-cli', quota, now, { model: 'gemini-3-pro' }).state).toBe('known');
    expect(antigravityAutoQuota('antigravity-cli', quota, now, { model: 'claude-sonnet-4-6' }).state).toBe('exhausted');
    for (const provider of ['antigravity-cli', 'future-cli']) {
      expect(poolQuota(provider, quota, 'Gemini Models', now)).toMatchObject({ id: 'Gemini Models', quota: { state: 'known' } });
      expect(quotaPools(provider, quota, now).map((p) => p.quota.state)).toEqual(['known', 'exhausted']);
    }
  });

  it.each([false, true])('keeps genuine unscoped exhaustion, with another exhausted bucket: %s', (otherExhausted) => {
    const windows = otherExhausted ? AGY_GROUP_QUOTA_WINDOWS : AGY_GROUP_QUOTA_WINDOWS.filter((w) => w.group === 'Gemini Models');
    const quota = reading([...windows, { name: 'window', limitReached: true, resetsAt: now + 60_000, asOf: now }]);
    expect(quota.unscopedLimitReached).toBe(true);
    const scoped = antigravityAutoQuota('antigravity-cli', quota, now, { group: 'Gemini Models' });
    expect(scoped).toMatchObject({ state: 'exhausted', unscopedLimitReached: true, weekly: { usedPercent: 0 } });
    expect(antigravityAutoQuota('antigravity-cli', scoped, now, { model: 'gemini-3-pro' }).state).toBe('exhausted');
  });

  it('preserves unscoped exhaustion in a reading without provenance or reached buckets', () => {
    const quota = reading(AGY_GROUP_QUOTA_WINDOWS.filter((w) => w.group === 'Gemini Models'));
    expect(antigravityAutoQuota('antigravity-cli', { ...quota, state: 'exhausted', resetsAt: new Date(now + 60_000).toISOString() }, now, { group: 'Gemini Models' }).state).toBe('exhausted');
  });

  it('conservatively exhausts a legacy remote reading without provenance even with reached buckets', () => {
    const legacy = reading();
    delete legacy.unscopedLimitReached;
    const remote = JSON.parse(JSON.stringify(legacy)) as typeof legacy;
    expect(remote).not.toHaveProperty('unscopedLimitReached');
    expect(antigravityAutoQuota('antigravity-cli', remote, now, { model: 'gemini-3-pro' }).state).toBe('exhausted');
    expect(poolQuota('antigravity-cli', remote, 'Gemini Models', now).quota.state).toBe('exhausted');
  });

  it('matches Antigravity model families and codenames case-insensitively (#5906)', () => {
    const buckets = [{ group: 'Gemini Models', models: ['Gemini Neon', 'Gemini Hydrogen', 'Gemini Carbon'] }, { group: 'Claude and GPT models' }];
    for (const model of ['gemini-4-neon-high', 'gemini-3-pro', 'neon', 'Neon', 'hydrogen', 'CARBON', 'orchestrator-neon']) {
      expect(antigravityGroupForModel(model, buckets)).toBe('Gemini Models');
    }
    for (const model of ['claude-sonnet-4-6', 'Claude-Opus-4-6', 'gpt-5', 'GPT-4o', 'o1', 'o3-mini', 'o4-mini']) {
      expect(antigravityGroupForModel(model, buckets)).toBe('Claude and GPT models');
    }
    for (const model of [undefined, '', 'default', 'foo1', 'unknown-model']) {
      expect(antigravityGroupForModel(model, buckets)).toBeUndefined();
    }
  });
});

describe('Antigravity membership and family matching', () => {
  const gemini = ['Gemini Neon', 'Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Gemini Argon', 'Gemini Krypton'];
  const buckets = [{ group: 'Gemini Models', models: gemini }, { group: 'Claude and GPT models', models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'] }];
  it.each(['gemini-helium-high', 'Gemini Helium (High)', 'helium', 'Helium', 'helium-high', 'neon', 'Neon', 'hydrogen', 'CARBON', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'gemini-5-argon-high', 'Gemini Argon', 'argon', 'krypton'])('uses membership for %s', (model) => {
    expect(antigravityGroupForModel(model, buckets)).toBe('Gemini Models');
  });
  it.each(['gemini-helium-high', 'Gemini Helium (High)', 'gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-4-carbon-high', 'gemini-5-xenon-high', 'gemini-future-codename', 'orchestrator-neon', 'Orchestrator (Helium)', 'Orchestrator (Argon)', 'gemini-3-pro', 'agy-future', 'antigravity-future'])('uses family fallback for %s', (model) => {
    expect(antigravityGroupForModel(model, buckets.map(({ group }) => ({ group })))).toBe('Gemini Models');
  });
  it.each(['claude-opus-5-5-high', 'claude-sonnet-5-5-high', 'claude-sonnet-4-6', 'gpt-5', 'GPT-4o', 'o1', 'o3-mini', 'o4-mini', 'codex'])('keeps partner families for %s', (model) => {
    expect(antigravityGroupForModel(model, buckets)).toBe('Claude and GPT models');
    expect(antigravityGroupForModel(model, buckets.map(({ group }) => ({ group })))).toBe('Claude and GPT models');
  });
  it.each([undefined, '', 'default', 'foo1', 'unknown-model', 'pro', 'preview'])('fails closed for %s', (model) => {
    expect(antigravityGroupForModel(model, buckets)).toBeUndefined();
    expect(antigravityGroupForModel(model, buckets.map(({ group }) => ({ group })))).toBeUndefined();
  });
  it('fails closed for ambiguous membership even with a family prefix', () => {
    expect(antigravityGroupForModel('gemini-helium-high', [...buckets, { group: 'Partner Models', models: ['Gemini Helium'] }])).toBeUndefined();
    expect(antigravityGroupForModel('carbon', [...buckets, { group: 'Partner Models', models: ['Partner Carbon'] }])).toBeUndefined();
    expect(antigravityGroupForModel('partner-model', [{ group: 'Partner Models' }])).toBe('Partner Models');
  });
});

it.each(['pro', 'model', 'flash', 'unknown-pro'])('rejects generic-only membership for %s', (model) => {
  expect(antigravityGroupForModel(model, [{ group: 'Gemini Models', models: ['pro', 'model', 'flash'] }])).toBeUndefined();
});
it('preserves exact group matching before generic membership guards', () => {
  expect(antigravityGroupForModel('pro', [{ group: 'pro', models: ['pro'] }])).toBe('pro');
});
