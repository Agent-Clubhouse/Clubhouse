import { describe, expect, it } from 'vitest';
import {
  DURABLE_AUTO_DEFAULT_LEVEL,
  DURABLE_AUTO_HYSTERESIS_MARGIN_PERCENT,
  DURABLE_AUTO_POLICY_VERSION,
  DURABLE_AUTO_STAY_HEADROOM_MIN_PERCENT,
  DURABLE_AUTO_SWITCH_COOLDOWN_MS,
  DURABLE_AUTO_TARGET_HEADROOM_MIN_PERCENT,
  effectiveAutoLevelForProvider,
  formatAutoSwitchNotice,
  formatAutoSwitchSummary,
  normalizeDurableAgentAutoRouting,
  selectDurableAgentProvider,
  validateDurableAgentAutoRouting,
  type DurableAgentAutoRouting,
  type DurableAutoCandidateInput,
} from './agent-auto-routing';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

function candidate(
  provider: string,
  overrides: Partial<DurableAutoCandidateInput> = {},
): DurableAutoCandidateInput {
  return {
    provider,
    enabled: true,
    available: true,
    coolingDown: false,
    preset: {
      level: 'medium',
      model: provider === 'claude-code' ? 'sonnet' : provider === 'codex-cli' ? 'gpt-6.1-terra' : 'claude-sonnet-5.5',
      effort: 'medium',
      source: 'builtin_mapping',
      verified: true,
    },
    quota: {
      state: 'known',
      usedPercent: 30,
      weeklyUsedPercent: 30,
      fiveHourUsedPercent: 20,
    },
    compatibleAccess: true,
    compatibleRuntime: true,
    ...overrides,
  };
}

describe('durable agent Auto routing validation & normalization (#4766)', () => {
  it('accepts valid configurations and rejects malformed writes', () => {
    expect(() => validateDurableAgentAutoRouting({ enabled: false })).not.toThrow();
    expect(() => validateDurableAgentAutoRouting({
      enabled: true,
      paused: false,
      providerOrder: ['claude-code', 'codex-cli'],
      level: 'hard',
      providerLevels: { 'claude-code': 'maximum', 'codex-cli': 'hard' },
    })).not.toThrow();

    expect(() => validateDurableAgentAutoRouting(null)).toThrow();
    expect(() => validateDurableAgentAutoRouting([])).toThrow();
    expect(() => validateDurableAgentAutoRouting({ enabled: 'yes' })).toThrow(/enabled/);
    expect(() => validateDurableAgentAutoRouting({ enabled: true, paused: 'yes' })).toThrow(/paused/);
    expect(() => validateDurableAgentAutoRouting({ enabled: true, unknownKey: 1 })).toThrow(/unknownKey/);
    expect(() => validateDurableAgentAutoRouting({ enabled: true, providerOrder: ['unknown-cli'] })).toThrow(/providerOrder/);
    expect(() => validateDurableAgentAutoRouting({ enabled: true, providerOrder: ['claude-code', 'claude-code'] })).toThrow(/duplicate/i);
    expect(() => validateDurableAgentAutoRouting({ enabled: true, level: 'extreme' })).toThrow(/level/);
    expect(() => validateDurableAgentAutoRouting({ enabled: true, providerLevels: { 'unknown-cli': 'hard' } })).toThrow(/providerLevels/);
    expect(() => validateDurableAgentAutoRouting({ enabled: true, providerLevels: { 'claude-code': 'extreme' } })).toThrow(/providerLevels/);
  });

  it('defensively normalizes persisted configs without mutating or throwing on legacy/extra keys', () => {
    const raw = {
      enabled: true,
      providerOrder: ['claude-code', 'codex-cli', 'claude-code'],
      level: 'hard',
      legacyNote: 'preserve-on-disk',
    };
    const normalized = normalizeDurableAgentAutoRouting(raw);
    expect(normalized).toEqual({
      enabled: true,
      providerOrder: ['claude-code', 'codex-cli'],
      level: 'hard',
    });
    expect(raw.legacyNote).toBe('preserve-on-disk');
    expect(normalizeDurableAgentAutoRouting(null)).toBeNull();
    expect(normalizeDurableAgentAutoRouting({ enabled: 'bad' })).toBeNull();
  });

  it('resolves effective Auto level with per-provider override > agent level > default medium', () => {
    const cfg: DurableAgentAutoRouting = {
      enabled: true,
      level: 'hard',
      providerLevels: { 'codex-cli': 'maximum' },
    };
    expect(effectiveAutoLevelForProvider(cfg, 'codex-cli')).toBe('maximum');
    expect(effectiveAutoLevelForProvider(cfg, 'claude-code')).toBe('hard');
    expect(effectiveAutoLevelForProvider({ enabled: true }, 'claude-code')).toBe(DURABLE_AUTO_DEFAULT_LEVEL);
  });
});

describe('selectDurableAgentProvider pure selection (#4766)', () => {
  it('is off by default and stays on pinned provider when absent, disabled, paused, or project Auto-off', () => {
    const candidates = [
      candidate('claude-code', { quota: { state: 'exhausted', usedPercent: 100 } }),
      candidate('codex-cli', { quota: { state: 'known', usedPercent: 10 } }),
    ];

    expect(selectDurableAgentProvider({
      now: NOW, config: undefined, projectAutoOff: false, currentProvider: 'claude-code', candidates,
    })).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'auto_disabled', policyVersion: DURABLE_AUTO_POLICY_VERSION });

    expect(selectDurableAgentProvider({
      now: NOW, config: { enabled: false }, projectAutoOff: false, currentProvider: 'claude-code', candidates,
    })).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'auto_disabled' });

    expect(selectDurableAgentProvider({
      now: NOW, config: { enabled: true, paused: true, providerOrder: ['claude-code', 'codex-cli'] }, projectAutoOff: false, currentProvider: 'claude-code', candidates,
    })).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'paused' });

    expect(selectDurableAgentProvider({
      now: NOW, config: { enabled: true, providerOrder: ['claude-code', 'codex-cli'] }, projectAutoOff: true, currentProvider: 'claude-code', candidates,
    })).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'project_off' });
  });

  it('stays on current provider when it is top-preferred and healthy (>= stay headroom min)', () => {
    const result = selectDurableAgentProvider({
      now: NOW,
      config: { enabled: true, providerOrder: ['claude-code', 'codex-cli'], level: 'hard' },
      projectAutoOff: false,
      currentProvider: 'claude-code',
      candidates: [
        candidate('claude-code', { quota: { state: 'known', usedPercent: 100 - DURABLE_AUTO_STAY_HEADROOM_MIN_PERCENT } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 5 } }),
      ],
    });
    expect(result).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'current_healthy' });
  });

  it('fails over immediately when current is exhausted, near_limit, cooling down, or unavailable — ignoring switch cooldown', () => {
    const config: DurableAgentAutoRouting = { enabled: true, providerOrder: ['claude-code', 'codex-cli'], level: 'hard' };
    const codexPreset = { level: 'hard' as const, model: 'gpt-6.1-sol', effort: 'high', source: 'custom_mapping' as const, verified: true };
    const healthyCodex = candidate('codex-cli', { preset: codexPreset, quota: { state: 'known', usedPercent: 25 } });
    const recentSwitch = NOW - 60_000; // inside 10m cooldown

    const exhausted = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code', lastSwitchAtMs: recentSwitch,
      candidates: [candidate('claude-code', { quota: { state: 'exhausted', usedPercent: 100 } }), healthyCodex],
    });
    expect(exhausted).toMatchObject({
      action: 'switch', provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', level: 'hard',
      presetSource: 'custom_mapping', verified: true, reason: 'current_quota_exhausted',
    });

    const nearLimit = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code', lastSwitchAtMs: recentSwitch,
      candidates: [candidate('claude-code', { quota: { state: 'near_limit', usedPercent: 96 } }), healthyCodex],
    });
    expect(nearLimit).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_quota_near_limit' });

    const cooling = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code', lastSwitchAtMs: recentSwitch,
      candidates: [candidate('claude-code', { coolingDown: true }), healthyCodex],
    });
    expect(cooling).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_cooling_down' });

    const unavailable = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code', lastSwitchAtMs: recentSwitch,
      candidates: [candidate('claude-code', { available: false }), healthyCodex],
    });
    expect(unavailable).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_unavailable' });
  });

  it('enforces headroom hysteresis margin when current is low to prevent flapping', () => {
    const config: DurableAgentAutoRouting = { enabled: true, providerOrder: ['claude-code', 'codex-cli'] };

    // Current: 85% used (15% headroom). Target: 78% used (22% headroom). Delta = 7pp < 10pp margin -> hold.
    const hold = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code',
      candidates: [
        candidate('claude-code', { quota: { state: 'low', usedPercent: 85 } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 78 } }),
      ],
    });
    expect(hold).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'hysteresis_hold' });

    // Current: 85% used (15% headroom). Target: 75% used (25% headroom). Delta = 10pp >= margin & >= 20% min -> switch.
    const switched = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code',
      candidates: [
        candidate('claude-code', { quota: { state: 'low', usedPercent: 85 } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 100 - (15 + DURABLE_AUTO_HYSTERESIS_MARGIN_PERCENT) } }),
      ],
    });
    expect(switched).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_quota_low' });

    // Same healthy target, but within switch cooldown -> stay with switch_cooldown.
    const cooled = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code',
      lastSwitchAtMs: NOW - (DURABLE_AUTO_SWITCH_COOLDOWN_MS - 1_000),
      candidates: [
        candidate('claude-code', { quota: { state: 'low', usedPercent: 85 } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 20 } }),
      ],
    });
    expect(cooled).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'switch_cooldown' });
  });

  it('applies recovery hysteresis and switch cooldown before moving back to a higher-preference provider', () => {
    const config: DurableAgentAutoRouting = { enabled: true, providerOrder: ['claude-code', 'codex-cli'] };
    const recoveryNeeded = DURABLE_AUTO_TARGET_HEADROOM_MIN_PERCENT + DURABLE_AUTO_HYSTERESIS_MARGIN_PERCENT; // 30%

    // Currently on #2 (codex-cli). #1 (claude-code) has 25% remaining (< 30% recovery threshold) -> hysteresis_hold.
    const barelyHealthy = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'codex-cli',
      candidates: [
        candidate('claude-code', { quota: { state: 'known', usedPercent: 100 - (recoveryNeeded - 5) } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 40 } }),
      ],
    });
    expect(barelyHealthy).toMatchObject({ action: 'stay', provider: 'codex-cli', reason: 'hysteresis_hold' });

    // #1 has 60% remaining (>= 30%), but still within switch cooldown -> switch_cooldown.
    const inCooldown = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'codex-cli',
      lastSwitchAtMs: NOW - 120_000,
      candidates: [
        candidate('claude-code', { quota: { state: 'known', usedPercent: 40 } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 40 } }),
      ],
    });
    expect(inCooldown).toMatchObject({ action: 'stay', provider: 'codex-cli', reason: 'switch_cooldown' });

    // #1 has >= 30% remaining and cooldown elapsed -> switch back to #1.
    const recovered = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'codex-cli',
      lastSwitchAtMs: NOW - DURABLE_AUTO_SWITCH_COOLDOWN_MS,
      candidates: [
        candidate('claude-code', { quota: { state: 'known', usedPercent: 100 - recoveryNeeded } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 40 } }),
      ],
    });
    expect(recovered).toMatchObject({ action: 'switch', provider: 'claude-code', reason: 'higher_preference_recovered' });

    // Without explicit providerOrder, a healthy current provider stays instead of moving to the first default candidate.
    const noOrder = selectDurableAgentProvider({
      now: NOW, config: { enabled: true }, projectAutoOff: false, currentProvider: 'codex-cli',
      candidates: [
        candidate('claude-code', { quota: { state: 'known', usedPercent: 10 } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 40 } }),
      ],
    });
    expect(noOrder).toMatchObject({ action: 'stay', provider: 'codex-cli', reason: 'current_healthy' });
  });

  it('ranks fallback tiers as healthy > unmeasured > low > last_resort when current is hard-blocked', () => {
    const config: DurableAgentAutoRouting = { enabled: true, providerOrder: ['claude-code', 'copilot-cli', 'codex-cli'] };

    // Claude exhausted; Copilot is last_resort (earlier in order) while Codex is low -> Codex beats last_resort.
    const lowBeatsLastResort = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code',
      candidates: [
        candidate('claude-code', { quota: { state: 'exhausted', usedPercent: 100 } }),
        candidate('copilot-cli', { lastResort: true, quota: { state: 'unknown', unknownReason: 'not_supported' } }),
        candidate('codex-cli', { quota: { state: 'low', usedPercent: 88 } }),
      ],
    });
    expect(lowBeatsLastResort).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'current_quota_exhausted' });

    // Only Copilot (last_resort) left -> falls back to Copilot.
    const lastResortFallback = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code',
      candidates: [
        candidate('claude-code', { quota: { state: 'exhausted', usedPercent: 100 } }),
        candidate('copilot-cli', { lastResort: true, quota: { state: 'unknown', unknownReason: 'not_supported' } }),
        candidate('codex-cli', { quota: { state: 'exhausted', usedPercent: 100 } }),
      ],
    });
    expect(lastResortFallback).toMatchObject({ action: 'switch', provider: 'copilot-cli', reason: 'current_quota_exhausted' });
  });

  it('stays on unmeasured current provider to avoid flapping on transient probe failures, and recovers off last_resort', () => {
    const config: DurableAgentAutoRouting = { enabled: true, providerOrder: ['claude-code', 'codex-cli'] };
    const unmeasuredCurrent = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code',
      candidates: [
        candidate('claude-code', { quota: { state: 'unknown', unknownReason: 'read_failed' } }),
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 20 } }),
      ],
    });
    expect(unmeasuredCurrent).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'current_healthy' });

    const fromLastResort = selectDurableAgentProvider({
      now: NOW, config: { enabled: true }, projectAutoOff: false, currentProvider: 'copilot-cli',
      candidates: [
        candidate('claude-code', { quota: { state: 'known', usedPercent: 30 } }),
        candidate('copilot-cli', { lastResort: true, quota: { state: 'unknown', unknownReason: 'not_supported' } }),
      ],
    });
    expect(fromLastResort).toMatchObject({ action: 'switch', provider: 'claude-code', reason: 'higher_preference_recovered' });
  });

  it('respects exclusions (disabled, policySkip, incompatible access/runtime, no mapping, Antigravity incomplete) and stays when none eligible', () => {
    const config: DurableAgentAutoRouting = { enabled: true, providerOrder: ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'] };
    const res = selectDurableAgentProvider({
      now: NOW, config, projectAutoOff: false, currentProvider: 'claude-code',
      candidates: [
        candidate('claude-code', { quota: { state: 'exhausted', usedPercent: 100 } }),
        candidate('codex-cli', { compatibleAccess: false }),
        candidate('copilot-cli', { policySkip: 'auto_disabled' }),
        candidate('antigravity-cli', { quota: { state: 'unknown', unknownReason: 'not_read', weeklyUsedPercent: null } }),
      ],
    });
    expect(res).toMatchObject({ action: 'stay', provider: 'claude-code', reason: 'no_eligible_candidate' });
    expect(res.evaluations.map((e) => [e.provider, e.excluded])).toEqual([
      ['claude-code', 'quota_exhausted'],
      ['codex-cli', 'incompatible_access'],
      ['copilot-cli', 'auto_disabled'],
      ['antigravity-cli', 'quota_incomplete'],
    ]);
  });

  it('selects initial provider when currentProvider is null or outside explicit providerOrder', () => {
    const res = selectDurableAgentProvider({
      now: NOW,
      config: { enabled: true, providerOrder: ['codex-cli', 'claude-code'] },
      projectAutoOff: false,
      currentProvider: 'copilot-cli',
      candidates: [
        candidate('codex-cli', { quota: { state: 'known', usedPercent: 30 } }),
        candidate('claude-code', { quota: { state: 'known', usedPercent: 10 } }),
      ],
    });
    expect(res).toMatchObject({ action: 'switch', provider: 'codex-cli', reason: 'initial_selection' });
  });

  it('formats same-CLI sibling pool switch notices and summaries clearly without duplicating provider names', () => {
    const freshNotice = formatAutoSwitchNotice({
      fromProvider: 'antigravity-cli',
      toProvider: 'antigravity-cli',
      reason: 'current_quota_exhausted',
      safePoint: 'fresh_wake',
      bootstrapped: false,
      toPool: 'Gemini Models',
    });
    expect(freshNotice).toContain('Antigravity CLI (Gemini Models)');
    expect(freshNotice).not.toMatch(/Antigravity CLI instead of Antigravity CLI/i);

    const safePointNotice = formatAutoSwitchNotice({
      fromProvider: 'antigravity-cli',
      toProvider: 'antigravity-cli',
      reason: 'current_cooling_down',
      safePoint: 'stalled_on_quota',
      bootstrapped: true,
      toPool: 'Gemini\u202e Models',
    });
    expect(safePointNotice).toContain('within Antigravity CLI to Gemini Models');
    expect(safePointNotice).not.toContain('\u202e');
    expect(safePointNotice).toMatch(/transcript summary/i);

    const summary = formatAutoSwitchSummary({
      fromProvider: 'antigravity-cli',
      toProvider: 'antigravity-cli',
      reason: 'current_quota_exhausted',
      safePoint: 'turn_boundary',
      switchedAt: '2026-12-05T12:00:00.000Z',
      level: 'hard',
      bootstrapped: true,
      toPool: 'Gemini Models',
    });
    expect(summary).toContain('Switched within Antigravity CLI to Gemini Models');
    expect(summary).not.toMatch(/from Antigravity CLI to Antigravity CLI/i);
  });
});
