import { describe, it, expect } from 'vitest';
import {
  ACCESS_LEVELS,
  ORCHESTRATION_DEFAULTS,
  accessLevelOf,
  applyOrchestrationPatch,
  checkHelperLimit,
  effectiveHelperRequestedAccess,
  helperRequestedAccessFor,
  launchAccessFor,
  launchAccessForChatLevel,
  providerAccessLevel,
  rankHelperLaunch,
  helperAccessRequest,
  normalizeOrchestrationConfig,
  resolveHelperAccess,
  resolveOrchestrationPolicy,
  validateOrchestrationPatch,
  decideHelperAuto,
  type OrchestrationAccess,
} from './orchestration-policy';
import type { FreeAgentPermissionMode } from './types';

describe('orchestration policy', () => {
  describe('defaults', () => {
    it('is off, same access, hands-off, five helpers, no cross-project helpers', () => {
      expect(ORCHESTRATION_DEFAULTS).toEqual({ orchestrate: false, access: 'same', control: 'hands-off', maxHelpers: 5, crossProjectHelpers: false, connectToDispatcher: false, autoHelpers: false });
    });
  });

  describe('normalizeOrchestrationConfig', () => {
    it('keeps valid fields and drops the rest', () => {
      expect(normalizeOrchestrationConfig({
        orchestrate: true, access: 'root', control: 'ask-everything', maxHelpers: 0, extra: 1,
      })).toEqual({ orchestrate: true, control: 'ask-everything' });
    });

    it('keeps a boolean connectToDispatcher only (#2534)', () => {
      expect(normalizeOrchestrationConfig({ connectToDispatcher: true })).toEqual({ connectToDispatcher: true });
      expect(normalizeOrchestrationConfig({ connectToDispatcher: 'yes' })).toBeUndefined();
    });

    it('keeps a boolean crossProjectHelpers only', () => {
      expect(normalizeOrchestrationConfig({ crossProjectHelpers: true })).toEqual({ crossProjectHelpers: true });
      expect(normalizeOrchestrationConfig({ crossProjectHelpers: 'yes' })).toBeUndefined();
    });

    it('returns undefined for nothing valid', () => {
      expect(normalizeOrchestrationConfig(undefined)).toBeUndefined();
      expect(normalizeOrchestrationConfig('on')).toBeUndefined();
      expect(normalizeOrchestrationConfig([])).toBeUndefined();
      expect(normalizeOrchestrationConfig({ maxHelpers: 2.5 })).toBeUndefined();
    });
  });

  describe('validateOrchestrationPatch', () => {
    it('accepts valid fields and null resets', () => {
      expect(validateOrchestrationPatch({ orchestrate: true, access: 'auto', control: null, maxHelpers: 3 }))
        .toEqual({ orchestrate: true, access: 'auto', control: null, maxHelpers: 3 });
      expect(validateOrchestrationPatch({ crossProjectHelpers: true })).toEqual({ crossProjectHelpers: true });
      expect(validateOrchestrationPatch({ crossProjectHelpers: null })).toEqual({ crossProjectHelpers: null });
      expect(validateOrchestrationPatch({ connectToDispatcher: true })).toEqual({ connectToDispatcher: true });
      expect(validateOrchestrationPatch({ connectToDispatcher: null })).toEqual({ connectToDispatcher: null });
    });

    it('throws on an invalid or unknown field', () => {
      expect(() => validateOrchestrationPatch({ access: 'root' })).toThrow(/access/);
      expect(() => validateOrchestrationPatch({ control: 'sometimes' })).toThrow(/control/);
      expect(() => validateOrchestrationPatch({ maxHelpers: 1000 })).toThrow(/maxHelpers/);
      expect(() => validateOrchestrationPatch({ orchestrate: 'yes' })).toThrow(/orchestrate/);
      expect(() => validateOrchestrationPatch({ crossProjectHelpers: 1 })).toThrow(/crossProjectHelpers/);
      expect(() => validateOrchestrationPatch({ connectToDispatcher: 'on' })).toThrow(/connectToDispatcher/);
      expect(() => validateOrchestrationPatch({ bypass: true })).toThrow(/Unknown/);
      expect(() => validateOrchestrationPatch(null)).toThrow();
    });
  });

  describe('applyOrchestrationPatch', () => {
    it('sets and clears fields', () => {
      expect(applyOrchestrationPatch({ orchestrate: true, maxHelpers: 3 }, { maxHelpers: null, control: 'ask-before-start' }))
        .toEqual({ orchestrate: true, control: 'ask-before-start' });
    });

    it('returns undefined when everything is cleared', () => {
      expect(applyOrchestrationPatch({ orchestrate: true }, { orchestrate: null })).toBeUndefined();
    });
  });

  describe('resolveOrchestrationPolicy', () => {
    it('takes the agent\'s own fields over the defaults and reports sources', () => {
      const policy = resolveOrchestrationPolicy({ control: 'ask-everything', maxHelpers: 2 });
      expect(policy).toMatchObject({ orchestrate: false, access: 'same', control: 'ask-everything', maxHelpers: 2 });
      expect(policy.sources).toEqual({
        orchestrate: 'default', access: 'default', control: 'agent', maxHelpers: 'agent', crossProjectHelpers: 'default', connectToDispatcher: 'default', autoHelpers: 'default',
      });
    });

    describe('connectToDispatcher (#2578)', () => {
      it('follows the resolved orchestrate while unset, with default as its source', () => {
        expect(resolveOrchestrationPolicy({ orchestrate: true })).toMatchObject({ connectToDispatcher: true, sources: { connectToDispatcher: 'default' } });
        expect(resolveOrchestrationPolicy({ orchestrate: false })).toMatchObject({ connectToDispatcher: false, sources: { connectToDispatcher: 'default' } });
        expect(resolveOrchestrationPolicy(undefined).connectToDispatcher).toBe(false);
      });

      it('lets an explicit value win over orchestrate', () => {
        expect(resolveOrchestrationPolicy({ orchestrate: true, connectToDispatcher: false })).toMatchObject({ connectToDispatcher: false, sources: { connectToDispatcher: 'agent' } });
        expect(resolveOrchestrationPolicy({ connectToDispatcher: true })).toMatchObject({ orchestrate: false, connectToDispatcher: true, sources: { connectToDispatcher: 'agent' } });
      });

      it('is always false on a helper, whatever is set, with default as its source', () => {
        const off = { connectToDispatcher: false, sources: { connectToDispatcher: 'default' } };
        expect(resolveOrchestrationPolicy({ orchestrate: true }, { helper: true })).toMatchObject({ orchestrate: true, ...off });
        expect(resolveOrchestrationPolicy({ connectToDispatcher: true }, { helper: true })).toMatchObject(off);
        expect(resolveOrchestrationPolicy({ connectToDispatcher: false }, { helper: true })).toMatchObject(off);
      });

      it('leaves a helper\'s other fields as usual', () => {
        const policy = resolveOrchestrationPolicy({ control: 'ask-everything' }, { helper: true });
        expect(policy).toMatchObject({ control: 'ask-everything', maxHelpers: 5, sources: { control: 'agent', maxHelpers: 'default' } });
      });
    });

    it('takes crossProjectHelpers from the agent', () => {
      const policy = resolveOrchestrationPolicy({ orchestrate: true, crossProjectHelpers: true });
      expect(policy.crossProjectHelpers).toBe(true);
      expect(policy.sources.crossProjectHelpers).toBe('agent');
    });

    it('ignores invalid stored values', () => {
      expect(resolveOrchestrationPolicy({ maxHelpers: -1 } as never).maxHelpers).toBe(5);
    });
  });

  describe('access levels', () => {
    it('reads the level from live launch settings, unknown as standard', () => {
      expect(accessLevelOf(undefined)).toBe('standard');
      expect(accessLevelOf({ freeAgentMode: false, permissionMode: 'skip-all' })).toBe('standard');
      expect(accessLevelOf({ freeAgentMode: true, permissionMode: 'auto' })).toBe('auto');
      expect(accessLevelOf({ freeAgentMode: true, permissionMode: 'skip-all' })).toBe('bypass');
      expect(accessLevelOf({ freeAgentMode: true })).toBe('standard');
    });

    it('pins an explicit permission mode for every level', () => {
      expect(launchAccessFor('standard')).toEqual({ freeAgentMode: false, permissionMode: 'auto' });
      expect(launchAccessFor('auto')).toEqual({ freeAgentMode: true, permissionMode: 'auto' });
      expect(launchAccessFor('bypass')).toEqual({ freeAgentMode: true, permissionMode: 'skip-all' });
      for (const level of ACCESS_LEVELS) expect(accessLevelOf(launchAccessFor(level))).toBe(level);
    });

    it('ranks each provider by its real flags', () => {
      for (const id of ['claude-code', 'codex-cli']) {
        expect(ACCESS_LEVELS.map((l) => providerAccessLevel(id, launchAccessFor(l)))).toEqual(['standard', 'auto', 'bypass']);
      }
      // Copilot: any Free Agent Mode is --yolo; skip-all without it is --allow-all-tools.
      expect(ACCESS_LEVELS.map((l) => providerAccessLevel('copilot-cli', launchAccessFor(l)))).toEqual(['standard', 'bypass', 'bypass']);
      expect(providerAccessLevel('copilot-cli', { freeAgentMode: false, permissionMode: 'skip-all' })).toBe('auto');
      // Antigravity: no Auto level; FAM off is always Ask first (standard), FAM on ranks as bypass.
      expect(ACCESS_LEVELS.map((l) => providerAccessLevel('antigravity-cli', launchAccessFor(l)))).toEqual(['standard', 'bypass', 'bypass']);
      expect(providerAccessLevel('antigravity-cli', { freeAgentMode: false, permissionMode: 'skip-all' })).toBe('standard');
      expect(providerAccessLevel('someday-cli', launchAccessFor('auto'))).toBe('bypass');
    });

    it('maps chat levels to launch settings', () => {
      expect(accessLevelOf(launchAccessForChatLevel('plan'))).toBe('standard');
      expect(accessLevelOf(launchAccessForChatLevel('ask'))).toBe('standard');
      expect(accessLevelOf(launchAccessForChatLevel('auto_edit'))).toBe('standard');
      expect(accessLevelOf(launchAccessForChatLevel('auto'))).toBe('auto');
      expect(accessLevelOf(launchAccessForChatLevel('full_access'))).toBe('bypass');
    });
  });

  describe('resolveHelperAccess', () => {
    const orchestrators: Array<{ freeAgentMode: boolean; permissionMode?: FreeAgentPermissionMode } | undefined> = [
      undefined,
      { freeAgentMode: false },
      { freeAgentMode: false, permissionMode: 'skip-all' },
      { freeAgentMode: true },
      { freeAgentMode: true, permissionMode: 'auto' },
      { freeAgentMode: true, permissionMode: 'skip-all' },
    ];
    const accesses: OrchestrationAccess[] = ['same', ...ACCESS_LEVELS];
    const providers = ['claude-code', 'codex-cli', 'copilot-cli', undefined];

    it('never gives a helper flags above its orchestrator, on any provider', () => {
      for (const orchestrator of orchestrators) {
        const ceiling = ACCESS_LEVELS.indexOf(accessLevelOf(orchestrator));
        for (const access of accesses) {
          for (const provider of providers) {
            const helper = resolveHelperAccess(orchestrator, access, provider);
            expect(ACCESS_LEVELS.indexOf(helper.level)).toBeLessThanOrEqual(ceiling);
            expect(ACCESS_LEVELS.indexOf(providerAccessLevel(provider, helper))).toBeLessThanOrEqual(ceiling);
            expect(helper.permissionMode).toBeDefined();
          }
        }
      }
    });

    it('carries bypass through with same', () => {
      expect(resolveHelperAccess({ freeAgentMode: true, permissionMode: 'skip-all' }, 'same', 'claude-code')).toMatchObject({
        freeAgentMode: true, permissionMode: 'skip-all', level: 'bypass', ceiling: 'bypass', clamped: false,
      });
    });

    it('starts standard helpers, with the mode pinned, for an orchestrator that is not running or has no known mode', () => {
      for (const live of [undefined, { freeAgentMode: true }]) {
        expect(resolveHelperAccess(live, 'same', 'copilot-cli')).toMatchObject({
          freeAgentMode: false, permissionMode: 'auto', level: 'standard', ceiling: 'standard',
        });
      }
    });

    it('uses a fixed lower level', () => {
      expect(resolveHelperAccess({ freeAgentMode: true, permissionMode: 'skip-all' }, 'auto', 'claude-code')).toMatchObject({
        freeAgentMode: true, permissionMode: 'auto', level: 'auto', clamped: false,
      });
      expect(resolveHelperAccess({ freeAgentMode: true, permissionMode: 'auto' }, 'standard', 'codex-cli')).toMatchObject({
        freeAgentMode: false, permissionMode: 'auto', level: 'standard', clamped: false,
      });
    });

    it('lowers a fixed level above the orchestrator to its level', () => {
      expect(resolveHelperAccess({ freeAgentMode: false, permissionMode: 'auto' }, 'bypass', 'claude-code')).toMatchObject({
        freeAgentMode: false, level: 'standard', ceiling: 'standard', clamped: true,
      });
      expect(resolveHelperAccess({ freeAgentMode: true, permissionMode: 'auto' }, 'bypass', 'claude-code')).toMatchObject({
        permissionMode: 'auto', level: 'auto', clamped: true,
      });
    });

    it('starts a Copilot helper of an auto orchestrator standard, not --yolo', () => {
      expect(resolveHelperAccess({ freeAgentMode: true, permissionMode: 'auto' }, 'same', 'copilot-cli')).toMatchObject({
        freeAgentMode: false, permissionMode: 'auto', level: 'standard', ceiling: 'auto', clamped: true,
      });
      expect(resolveHelperAccess({ freeAgentMode: true, permissionMode: 'skip-all' }, 'same', 'copilot-cli').level).toBe('bypass');
    });
  });

  describe('checkHelperLimit', () => {
    it('allows a start under both limits', () => {
      expect(checkHelperLimit({ helperCount: 4, totalHelperCount: 19, maxHelpers: 5, globalCap: 20 }).ok).toBe(true);
    });

    it('refuses at the agent limit first', () => {
      const result = checkHelperLimit({ helperCount: 5, totalHelperCount: 20, maxHelpers: 5, globalCap: 20 });
      expect(result).toMatchObject({ ok: false, reason: 'agent-limit' });
    });

    it('refuses at the global cap', () => {
      const result = checkHelperLimit({ helperCount: 1, totalHelperCount: 20, maxHelpers: 5, globalCap: 20 });
      expect(result).toMatchObject({ ok: false, reason: 'global-cap' });
    });
  });
});

describe('rankHelperLaunch', () => {
  it('lowers to the requested access when it asks for less', () => {
    const launch = rankHelperLaunch(resolveHelperAccess(launchAccessFor('bypass'), 'same', 'claude-code'), 'auto', 'claude-code');
    expect(launch).toEqual({ freeAgentMode: true, permissionMode: 'auto', level: 'auto', access: 'auto', clamped: false });
  });

  describe('the five-level ceiling (#3000)', () => {
    const plan = { freeAgentMode: false, permissionMode: 'auto' as const, access: 'plan' as const };
    it('a helper of an orchestrator at Plan starts at Plan, not Ask first', () => {
      const launch = rankHelperLaunch(resolveHelperAccess(plan, 'same', 'claude-code'), undefined, 'claude-code');
      expect(launch).toMatchObject({ freeAgentMode: false, access: 'plan', clamped: false });
      // Asking for more is lowered, and says so.
      expect(rankHelperLaunch(resolveHelperAccess(plan, 'same', 'claude-code'), 'ask', 'claude-code')).toMatchObject({ access: 'plan', clamped: true });
    });
    it('a helper of an orchestrator at Auto-accept edits keeps that level', () => {
      const edits = { ...plan, access: 'auto_edit' as const };
      expect(rankHelperLaunch(resolveHelperAccess(edits, 'same', 'claude-code'), undefined, 'claude-code')).toMatchObject({ access: 'auto_edit', clamped: false });
    });
    it('start_helper may ask for Plan under a Full access orchestrator', () => {
      const full = { ...launchAccessFor('bypass'), access: 'full_access' as const };
      expect(rankHelperLaunch(resolveHelperAccess(full, 'same', 'claude-code'), 'plan', 'claude-code')).toMatchObject({ freeAgentMode: false, access: 'plan', clamped: false });
      expect(rankHelperLaunch(resolveHelperAccess(full, 'same', 'claude-code'), 'standard', 'claude-code')).toMatchObject({ access: 'ask' });
    });
    it('a fixed policy of standard gives Ask first, even under Auto-accept edits', () => {
      const edits = { ...plan, access: 'auto_edit' as const };
      expect(rankHelperLaunch(resolveHelperAccess(edits, 'standard', 'claude-code'), undefined, 'claude-code')).toMatchObject({ access: 'ask' });
    });
    it('an orchestrator not running reads as Ask first', () => {
      expect(rankHelperLaunch(resolveHelperAccess(undefined, 'same', 'claude-code'), undefined, 'claude-code')).toMatchObject({ access: 'ask' });
    });
    it('reads the policy values and the five levels as requests, nothing else', () => {
      expect(helperAccessRequest('bypass')).toEqual({ legacy: 'bypass', access: 'full_access' });
      expect(helperAccessRequest('auto_edit')).toEqual({ legacy: 'standard', access: 'auto_edit' });
      expect(helperAccessRequest('root')).toBeUndefined();
    });
  });

  it('never raises above the policy resolution', () => {
    const launch = rankHelperLaunch(resolveHelperAccess(launchAccessFor('auto'), 'same', 'claude-code'), 'bypass', 'claude-code');
    expect(launch).toMatchObject({ freeAgentMode: true, permissionMode: 'auto', level: 'auto', clamped: true });
  });

  it('ignores an unknown requested level', () => {
    const launch = rankHelperLaunch(resolveHelperAccess(launchAccessFor('auto'), 'same', 'codex-cli'), 'root', 'codex-cli');
    expect(launch).toMatchObject({ level: 'auto', clamped: false });
  });

  it('ranks for the provider: Copilot under an Auto ceiling gets standard', () => {
    const launch = rankHelperLaunch(resolveHelperAccess(launchAccessFor('auto'), 'same', 'copilot-cli'), undefined, 'copilot-cli');
    expect(launch).toMatchObject({ freeAgentMode: false, permissionMode: 'auto', level: 'standard' });
  });

  describe('Antigravity mapping and canonical saved access reconciliation (#5260)', () => {
    const fullParent = { ...launchAccessFor('bypass'), access: 'full_access' as const };
    const autoParent = { ...launchAccessFor('auto'), access: 'auto' as const };

    it('encodes every five-level Access value for requestedAccess', () => {
      expect(helperRequestedAccessFor('plan')).toBe('plan');
      expect(helperRequestedAccessFor('ask')).toBe('standard');
      expect(helperRequestedAccessFor('auto_edit')).toBe('auto_edit');
      expect(helperRequestedAccessFor('auto')).toBe('auto');
      expect(helperRequestedAccessFor('full_access')).toBe('bypass');
    });

    it('enforces canonical saved access over stale requestedAccess, honors lower settings on disagreement, preserves legacy records, and fails closed on malformed records', () => {
      // Pre-#5260 human upgrade: saved Full access with matching freeAgentMode wins over stale auto.
      expect(effectiveHelperRequestedAccess({ access: 'full_access', freeAgentMode: true, requestedAccess: 'auto' })).toBe('bypass');
      // Pre-#5260 human downgrade AND indistinguishable creation-time clamp: saved ask/plan never silently restores bypass/auto.
      expect(effectiveHelperRequestedAccess({ access: 'ask', freeAgentMode: false, requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'ask', requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'ask', freeAgentMode: false, requestedAccess: 'auto' })).toBe('standard');
      // Plan vs Ask first distinctions stay exact in both directions.
      expect(effectiveHelperRequestedAccess({ access: 'plan', freeAgentMode: false, requestedAccess: 'bypass' })).toBe('plan');
      expect(effectiveHelperRequestedAccess({ access: 'plan', requestedAccess: 'standard' })).toBe('plan');
      expect(effectiveHelperRequestedAccess({ access: 'ask', requestedAccess: 'plan' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'auto_edit', requestedAccess: 'bypass' })).toBe('auto_edit');
      // Synced post-edit records keep the saved level.
      expect(effectiveHelperRequestedAccess({ access: 'full_access', freeAgentMode: true, requestedAccess: 'bypass' })).toBe('bypass');
      expect(effectiveHelperRequestedAccess({ access: 'plan', freeAgentMode: false, requestedAccess: 'plan' })).toBe('plan');
      // Disjoint toggle cases (disagreement between canonical access and legacy freeAgentMode): always honor the lower setting.
      expect(effectiveHelperRequestedAccess({ access: 'full_access', freeAgentMode: false, requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'full_access', requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'plan', freeAgentMode: true, requestedAccess: 'bypass' })).toBe('plan');
      expect(effectiveHelperRequestedAccess({ access: 'ask', freeAgentMode: true, requestedAccess: 'plan' })).toBe('plan');
      expect(effectiveHelperRequestedAccess({ access: 'auto_edit', freeAgentMode: true, requestedAccess: 'bypass' })).toBe('auto_edit');
      // Legitimate pre-#2761 legacy helper without canonical access preserves requestedAccess (#2256).
      expect(effectiveHelperRequestedAccess({ freeAgentMode: true, requestedAccess: 'auto' })).toBe('auto');
      expect(effectiveHelperRequestedAccess({ freeAgentMode: true })).toBeUndefined();
      // Explicit legacy freeAgentMode: false without access caps stale higher requestedAccess.
      expect(effectiveHelperRequestedAccess({ freeAgentMode: false, requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ freeAgentMode: false, requestedAccess: 'plan' })).toBe('plan');
      // Malformed records fail closed to standard (Ask first) or lower valid plan.
      expect(effectiveHelperRequestedAccess({ access: 'superadmin', freeAgentMode: true, requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: null, freeAgentMode: true, requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'full_access', freeAgentMode: true, requestedAccess: 'root' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'full_access', freeAgentMode: 'yes', requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'bogus', freeAgentMode: false, requestedAccess: 'plan' })).toBe('plan');
      expect(effectiveHelperRequestedAccess({ access: 'plan', freeAgentMode: 'yes' })).toBe('plan');
    });

    it('preserves Full access on Antigravity within a Full access parent ceiling, and clamps under Auto or unsupported Auto requests', () => {
      const fullResolved = resolveHelperAccess(fullParent, 'same', 'antigravity-cli');
      expect(rankHelperLaunch(fullResolved, 'bypass', 'antigravity-cli')).toEqual({
        freeAgentMode: true,
        permissionMode: 'skip-all',
        level: 'bypass',
        access: 'full_access',
        clamped: false,
      });
      // Unsupported Auto request on Antigravity lowers safely to standard / Ask first rather than escalating.
      expect(rankHelperLaunch(fullResolved, 'auto', 'antigravity-cli')).toEqual({
        freeAgentMode: false,
        permissionMode: 'auto',
        level: 'standard',
        access: 'ask',
        clamped: true,
      });
      // Retained explicit lower levels stay exact under a Full access parent.
      expect(rankHelperLaunch(fullResolved, 'auto_edit', 'antigravity-cli')).toEqual({
        freeAgentMode: false,
        permissionMode: 'auto',
        level: 'standard',
        access: 'auto_edit',
        clamped: false,
      });
      expect(rankHelperLaunch(fullResolved, 'plan', 'antigravity-cli')).toEqual({
        freeAgentMode: false,
        permissionMode: 'auto',
        level: 'standard',
        access: 'plan',
        clamped: false,
      });
      // Under an Auto parent, Antigravity never exceeds the parent ceiling.
      const autoResolved = resolveHelperAccess(autoParent, 'same', 'antigravity-cli');
      expect(rankHelperLaunch(autoResolved, 'bypass', 'antigravity-cli')).toEqual({
        freeAgentMode: false,
        permissionMode: 'auto',
        level: 'standard',
        access: 'ask',
        clamped: true,
      });
    });
  });
});

describe('autoHelpers (#2671)', () => {
  it('keeps a boolean, and is off unless set', () => {
    expect(normalizeOrchestrationConfig({ autoHelpers: true })).toEqual({ autoHelpers: true });
    expect(normalizeOrchestrationConfig({ autoHelpers: 'yes' })).toBeUndefined();
    expect(resolveOrchestrationPolicy(undefined).autoHelpers).toBe(false);
    expect(() => validateOrchestrationPatch({ autoHelpers: 'on' })).toThrow(/autoHelpers/);
    expect(validateOrchestrationPatch({ autoHelpers: null })).toEqual({ autoHelpers: null });
  });

  describe('decideHelperAuto: the outcome, at every level', () => {
    const decide = (app: boolean, projectOff: boolean, agent: object) =>
      decideHelperAuto({ app, projectOff, policy: resolveOrchestrationPolicy({ orchestrate: true, ...agent }) });

    it('a project\'s off beats everything', () => {
      expect(decide(true, true, { autoHelpers: true })).toEqual({ effective: false, source: 'project', reason: 'project_off' });
    });

    it('the agent\'s switch beats the app, both ways', () => {
      expect(decide(false, false, { autoHelpers: true })).toEqual({ effective: true, source: 'agent' });
      expect(decide(true, false, { autoHelpers: false })).toEqual({ effective: false, source: 'agent', reason: 'not_enabled' });
    });

    it('unset follows the app', () => {
      expect(decide(true, false, {})).toEqual({ effective: true, source: 'app' });
      expect(decide(false, false, {})).toEqual({ effective: false, source: 'default', reason: 'not_enabled' });
    });

    it('an agent that doesn\'t orchestrate can\'t use it', () => {
      expect(decide(true, false, { orchestrate: false, autoHelpers: true })).toMatchObject({ effective: false, reason: 'orchestration_off' });
    });
  });
});
