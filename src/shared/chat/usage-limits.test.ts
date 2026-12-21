import { describe, expect, it } from 'vitest';
import type { UsageLimit } from './events';
import { orderProviderQuotaGroups, relevantUsageLimits, resolveActiveChatModel, scopeUsageLimits } from './usage-limits';

const AGY_LIMITS: UsageLimit[] = [
  { window: 'week:Gemini Models', utilization: 0.56, resetsAt: Date.parse('2026-12-12T19:33:14Z') },
  { window: 'Gemini Models 5h', utilization: 0.2, resetsAt: Date.parse('2026-12-06T00:33:14Z') },
  { window: 'week:Claude and GPT models', utilization: 1, status: 'exceeded', resetsAt: Date.parse('2026-12-12T19:33:14Z') },
  { window: 'Claude and GPT models 5h', utilization: 1, status: 'exceeded', resetsAt: Date.parse('2026-12-06T00:33:14Z') },
];

const CLAUDE_LIMITS: UsageLimit[] = [
  { window: '5h', utilization: 0.25 },
  { window: 'week', utilization: 0.4 },
  { window: 'week_opus', utilization: 1, status: 'exceeded' },
  { window: 'week_sonnet', utilization: 0.3 },
  { window: 'week_oauth_apps', utilization: 0.1 },
  { window: 'week_overage_included', utilization: 0.2 },
  { window: 'overage', utilization: 0.05 },
];

describe('resolveActiveChatModel', () => {
  it('prefers the live session model, falls back to agent model, and ignores default/empty values', () => {
    expect(resolveActiveChatModel('gemini-4-neon-high', 'claude-sonnet-4-6')).toBe('gemini-4-neon-high');
    expect(resolveActiveChatModel(null, 'gemini-4-neon-high')).toBe('gemini-4-neon-high');
    expect(resolveActiveChatModel('default', 'gemini-4-neon-high')).toBe('gemini-4-neon-high');
    expect(resolveActiveChatModel('DEFAULT', '  ')).toBeUndefined();
    expect(resolveActiveChatModel(undefined, null)).toBeUndefined();
  });
});

describe('scopeUsageLimits (#5906)', () => {
  it.each(['neon', 'Neon', 'hydrogen', 'carbon', 'helium', 'argon'])('scopes bare member %s using public group metadata', (model) => {
    const scoped = scopeUsageLimits(AGY_LIMITS, { model, provider: 'antigravity-cli', groupModels: {
      'Gemini Models': ['Gemini Neon', 'Gemini Hydrogen', 'Gemini Carbon', 'Gemini Helium', 'Gemini Argon'],
      'Claude and GPT models': ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
    } });
    expect(scoped.relevant.map((l) => l.window)).toEqual(['week:Gemini Models', 'Gemini Models 5h']);
    expect(scoped.other.map((l) => l.window)).toEqual(['week:Claude and GPT models', 'Claude and GPT models 5h']);
  });

  it.each([
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-3-pro',
    'gemini-4-hydrogen-high',
    'gemini-4-carbon-high',
    'gemini-helium-high',
    'Gemini Helium (High)',
    'gemini-future-codename',
    'Orchestrator (Argon)',
    'Orchestrator (Helium)',
    'gemini-5-argon-high',
    'orchestrator-neon',
    'Gemini 4 Neon (High)',
  ])('scopes Antigravity limits to Gemini Models for %s', (model) => {
    const scoped = scopeUsageLimits(AGY_LIMITS, { model, provider: 'antigravity-cli' });
    expect(scoped.relevant.map((l) => l.window)).toEqual(['week:Gemini Models', 'Gemini Models 5h']);
    expect(scoped.other.map((l) => l.window)).toEqual(['week:Claude and GPT models', 'Claude and GPT models 5h']);
  });

  it.each([
    'claude-sonnet-4-6',
    'claude-opus-4-6[1m]',
    'Claude-Sonnet-4-6',
    'gpt-5',
    'GPT-4o',
    'o1',
    'o3-mini',
    'o4-mini',
  ])('scopes Antigravity limits to Claude and GPT models for %s', (model) => {
    const scoped = scopeUsageLimits(AGY_LIMITS, { model, provider: 'antigravity-cli' });
    expect(scoped.relevant.map((l) => l.window)).toEqual(['week:Claude and GPT models', 'Claude and GPT models 5h']);
    expect(scoped.other.map((l) => l.window)).toEqual(['week:Gemini Models', 'Gemini Models 5h']);
  });

  it('scopes multi-group Antigravity limits even when provider is omitted or only weekly/5h windows exist', () => {
    const weeklyOnly = AGY_LIMITS.filter((l) => l.window.startsWith('week:'));
    expect(relevantUsageLimits(weeklyOnly, { model: 'gemini-4-neon-high' }).map((l) => l.window)).toEqual(['week:Gemini Models']);
    expect(relevantUsageLimits(weeklyOnly, { model: 'gpt-5' }).map((l) => l.window)).toEqual(['week:Claude and GPT models']);

    const fiveHourOnly = AGY_LIMITS.filter((l) => l.window.endsWith('5h'));
    expect(relevantUsageLimits(fiveHourOnly, { model: 'gemini-4-neon-high' }).map((l) => l.window)).toEqual(['Gemini Models 5h']);
    expect(relevantUsageLimits(fiveHourOnly, { model: 'claude-sonnet-4-6' }).map((l) => l.window)).toEqual(['Claude and GPT models 5h']);
  });

  it('groups Antigravity duplicate-bucket dedup suffixes under their base pool', () => {
    const deduped: UsageLimit[] = [
      { window: 'week:Gemini Models', utilization: 0.4 },
      { window: 'week:Gemini Models (Pro Weekly)', utilization: 0.56 },
      { window: 'Gemini Models 5h (Pro 5h)', utilization: 0.2 },
      { window: 'week:Claude and GPT models', utilization: 1, status: 'exceeded' },
    ];
    const scoped = scopeUsageLimits(deduped, { model: 'gemini-4-neon-high', provider: 'antigravity-cli' });
    expect(scoped.relevant.map((l) => l.window)).toEqual([
      'week:Gemini Models',
      'week:Gemini Models (Pro Weekly)',
      'Gemini Models 5h (Pro 5h)',
    ]);
    expect(scoped.other.map((l) => l.window)).toEqual(['week:Claude and GPT models']);
  });

  it('keeps general Claude windows plus only the matching model-specific window', () => {
    const sonnet = scopeUsageLimits(CLAUDE_LIMITS, { model: 'claude-sonnet-4-6', provider: 'claude-code' });
    expect(sonnet.relevant.map((l) => l.window)).toEqual([
      '5h',
      'week',
      'week_sonnet',
      'week_oauth_apps',
      'week_overage_included',
      'overage',
    ]);
    expect(sonnet.other.map((l) => l.window)).toEqual(['week_opus']);

    const opus = scopeUsageLimits(CLAUDE_LIMITS, { model: 'claude-opus-4-6[1m]', provider: 'claude-code' });
    expect(opus.relevant.map((l) => l.window)).toEqual([
      '5h',
      'week',
      'week_opus',
      'week_oauth_apps',
      'week_overage_included',
      'overage',
    ]);
    expect(opus.other.map((l) => l.window)).toEqual(['week_sonnet']);

    const haiku = scopeUsageLimits(CLAUDE_LIMITS, { model: 'claude-haiku-4-5', provider: 'claude-code' });
    expect(haiku.relevant.map((l) => l.window)).toEqual([
      '5h',
      'week',
      'week_oauth_apps',
      'week_overage_included',
      'overage',
    ]);
    expect(haiku.other.map((l) => l.window)).toEqual(['week_opus', 'week_sonnet']);
  });

  it('scopes Claude week:<model> model-scoped windows accurately with or without provider', () => {
    const limits: UsageLimit[] = [
      { window: '5h', utilization: 0.2 },
      { window: 'week', utilization: 0.35 },
      { window: 'week:Opus', utilization: 1, status: 'exceeded' },
      { window: 'week:Sonnet', utilization: 0.3 },
      { window: 'week:Fable', utilization: 0.9 },
    ];
    expect(relevantUsageLimits(limits, { model: 'claude-sonnet-4-6', provider: 'claude-code' }).map((l) => l.window)).toEqual([
      '5h',
      'week',
      'week:Sonnet',
    ]);
    expect(relevantUsageLimits(limits, { model: 'claude-sonnet-4-6' }).map((l) => l.window)).toEqual([
      '5h',
      'week',
      'week:Sonnet',
    ]);
    expect(relevantUsageLimits(limits, { model: 'fable', provider: 'claude-code' }).map((l) => l.window)).toEqual([
      '5h',
      'week',
      'week:Fable',
    ]);
  });

  it('falls back gracefully to all limits when model is unknown/default or no group matches', () => {
    expect(relevantUsageLimits(AGY_LIMITS, { model: undefined, provider: 'antigravity-cli' })).toEqual(AGY_LIMITS);
    expect(relevantUsageLimits(AGY_LIMITS, { model: 'default', provider: 'antigravity-cli' })).toEqual(AGY_LIMITS);
    expect(relevantUsageLimits(AGY_LIMITS, { model: 'unrecognized-model', provider: 'antigravity-cli' })).toEqual(AGY_LIMITS);

    const unknownGroups: UsageLimit[] = [
      { window: 'week:Pool Alpha', utilization: 0.2 },
      { window: 'Pool Beta 5h', utilization: 0.9 },
    ];
    expect(relevantUsageLimits(unknownGroups, { model: 'gemini-4-neon-high', provider: 'antigravity-cli' })).toEqual(unknownGroups);

    // Never drops a single unmatched model-specific limit to blank.
    const singleModelOnly: UsageLimit[] = [{ window: 'week_opus', status: 'ok' }];
    expect(relevantUsageLimits(singleModelOnly, { model: 'claude-sonnet-4-6', provider: 'claude-code' })).toEqual(singleModelOnly);
  });
});

describe('orderProviderQuotaGroups', () => {
  it('keeps every Gemini pool primary ahead of secondary pools, even when exhausted', () => {
    const groups = [
      { group: 'Claude and GPT models', bars: [{ resetsAt: null }] },
      { group: 'Gemini Models', bars: [{ limitReached: true, resetsAt: null }] },
      { group: 'Gemini Flash', bars: [{ resetsAt: null }] },
    ];
    const ordered = orderProviderQuotaGroups('antigravity-cli', groups, 100);
    expect(ordered.map((g) => [g.group, g.tier])).toEqual([
      ['Gemini Models', 'primary'], ['Gemini Flash', 'primary'], ['Claude and GPT models', 'secondary'],
    ]);
    expect(groups[0].group).toBe('Claude and GPT models');
  });
  it('moves only current exhausted groups last for other providers', () => {
    const groups = [
      { group: 'limited', bars: [{ limitReached: true, resetsAt: null }] },
      { group: 'reset', bars: [{ limitReached: true, resetsAt: new Date(1).toISOString() }] },
    ];
    expect(orderProviderQuotaGroups('codex-cli', groups, 100).map((g) => g.group)).toEqual(['reset', 'limited']);
  });
});

it.each(['neon', 'Neon', 'hydrogen', 'carbon', 'helium', 'gemini-helium-high', 'argon'])('uses membership carried by chat limits for %s', (model) => {
  const limits = AGY_LIMITS.map((limit) => ({ ...limit, models: limit.window.includes('Gemini Models')
    ? ['Gemini Neon', 'Gemini Hydrogen', 'Gemini Carbon', 'Gemini Helium', 'Gemini Argon']
    : ['Claude Opus 5.5', 'Claude Sonnet 5.5'] }));
  const relevant = relevantUsageLimits(limits, { model, provider: 'antigravity-cli' });
  expect(relevant.map((limit) => limit.window)).toEqual(['week:Gemini Models', 'Gemini Models 5h']);
  expect(relevant.some((limit) => limit.status === 'exceeded')).toBe(false);
});
it('merges membership from multiple limits and optional group metadata', () => {
  const limits = AGY_LIMITS.map((limit) => ({ ...limit, models: limit.window === 'week:Gemini Models' ? ['Gemini Neon']
    : limit.window === 'Gemini Models 5h' ? ['Gemini Helium', 'gemini neon'] : ['Claude Opus 5.5'] }));
  for (const model of ['neon', 'helium', 'argon']) {
    expect(relevantUsageLimits(limits, { model, provider: 'antigravity-cli', groupModels: { 'Gemini Models': ['Gemini Argon', 'Gemini Neon'] } })
      .map((limit) => limit.window)).toEqual(['week:Gemini Models', 'Gemini Models 5h']);
  }
});
