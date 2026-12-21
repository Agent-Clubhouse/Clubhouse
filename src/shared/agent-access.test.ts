import { describe, expect, it } from 'vitest';
import {
  ACCESS_LEVELS, ACCESS_DESCRIPTIONS, quickToolsForAccess, accessForLegacyToggle, accessFromLegacy, accessLabel, accessLevelsFor,
  isAccessLevel, legacyFreeAgentMode, legacyLaunchFor, savedAccess, startableAccess, withAccess,
  HELPER_ACCESS_LEVELS, accessFromHelperLevel, accessFromLaunch, callerAccess, helperAccessInputFor, helperLevelFromAccess,
  helperLevelFromLegacy, isHelperAccessLevel, legacyLaunchForHelperLevel, parseHelperAccessInput,
} from './agent-access';
import {
  accessLevelOf, effectiveHelperRequestedAccess, fiveLevelOf, helperAccessRequest, helperRequestedAccessFor,
  launchAccessFor, launchAccessForChatLevel, providerAccessLevel,
} from './orchestration-policy';

describe('agent access (#2761)', () => {
  describe('migration from Free Agent Mode', () => {
    it.each([
      [undefined, 'auto', 'ask'],
      [undefined, 'skip-all', 'ask'],
      [false, 'auto', 'ask'],
      [false, 'skip-all', 'ask'],
      [true, 'auto', 'auto'],
      [true, 'skip-all', 'full_access'],
      [true, undefined, 'auto'],
    ] as const)('freeAgentMode %s with mode %s becomes %s', (fam, mode, level) => {
      expect(accessFromLegacy(fam, mode)).toBe(level);
      // A saved agent without a level reads the same.
      expect(savedAccess({ freeAgentMode: fam }, mode)).toBe(level);
    });

    it('keeps the legacy flag derived from every level, nearest lower for the new ones', () => {
      expect(ACCESS_LEVELS.map((l) => [l, legacyFreeAgentMode(l)])).toEqual([
        ['plan', false], ['ask', false], ['auto_edit', false], ['auto', true], ['full_access', true],
      ]);
    });

    it('a level and its legacy pair round-trip for the three legacy levels', () => {
      for (const level of ['ask', 'auto', 'full_access'] as const) {
        const { freeAgentMode, permissionMode } = legacyLaunchFor(level);
        expect(accessFromLegacy(freeAgentMode, permissionMode)).toBe(level);
      }
    });

    it('keeps the old mode with Free Agent Mode off, so CLIs that read it start as before', () => {
      expect(legacyLaunchFor('ask', 'skip-all')).toEqual({ freeAgentMode: false, permissionMode: 'skip-all' });
      expect(legacyLaunchFor('plan', 'auto')).toEqual({ freeAgentMode: false, permissionMode: 'auto' });
      expect(legacyLaunchFor('full_access', 'auto')).toEqual({ freeAgentMode: true, permissionMode: 'skip-all' });
    });
  });

  describe('saved level against a later legacy write', () => {
    it('uses the saved level while the legacy flag agrees', () => {
      for (const level of ACCESS_LEVELS) {
        expect(savedAccess({ access: level, freeAgentMode: legacyFreeAgentMode(level) || undefined }, 'skip-all')).toBe(level);
      }
    });

    it('follows a legacy change made after it (an older phone or a rollback)', () => {
      expect(savedAccess({ access: 'plan', freeAgentMode: true }, 'auto')).toBe('auto');
      expect(savedAccess({ access: 'auto_edit', freeAgentMode: true }, 'skip-all')).toBe('full_access');
      expect(savedAccess({ access: 'full_access' }, 'skip-all')).toBe('ask');
      expect(savedAccess({ access: 'auto', freeAgentMode: false }, 'skip-all')).toBe('ask');
    });

    it('ignores a saved value that is not a level', () => {
      expect(savedAccess({ access: 'bypass', freeAgentMode: true }, 'skip-all')).toBe('full_access');
      expect(isAccessLevel('bypass')).toBe(false);
    });
  });

  describe('a legacy on/off request', () => {
    it('keeps a level already on the requested side', () => {
      expect(accessForLegacyToggle('plan', false, 'skip-all')).toBe('plan');
      expect(accessForLegacyToggle('auto_edit', false, 'skip-all')).toBe('auto_edit');
      expect(accessForLegacyToggle('auto', true, 'skip-all')).toBe('auto');
      expect(accessForLegacyToggle('full_access', true, 'auto')).toBe('full_access');
    });

    it('otherwise moves to the level the old setting gives', () => {
      expect(accessForLegacyToggle('ask', true, 'skip-all')).toBe('full_access');
      expect(accessForLegacyToggle('plan', true, 'auto')).toBe('auto');
      expect(accessForLegacyToggle('full_access', false, 'skip-all')).toBe('ask');
    });
  });

  describe('levels per CLI and runtime', () => {
    it('offers each runtime only the levels it can start at', () => {
      expect(accessLevelsFor('claude-code', 'terminal')).toEqual(ACCESS_LEVELS);
      expect(accessLevelsFor('codex-cli', 'terminal')).toEqual(['ask', 'auto', 'full_access']);
      expect(accessLevelsFor('copilot-cli', 'terminal')).toEqual(['ask', 'full_access']);
      expect(accessLevelsFor('copilot-cli', 'chat')).toEqual(['plan', 'ask', 'auto_edit', 'full_access']);
      expect(accessLevelsFor('codex-cli')).toEqual(ACCESS_LEVELS);
      expect(accessLevelsFor('unknown-cli')).toEqual(['ask']);
      expect(accessLevelsFor(undefined)).toEqual(['ask']);
    });

    it('starts at the nearest lower level a runtime has', () => {
      expect(startableAccess('auto_edit', 'codex-cli', 'terminal')).toBe('ask');
      expect(startableAccess('auto', 'copilot-cli', 'terminal')).toBe('ask');
      expect(startableAccess('auto', 'copilot-cli', 'chat')).toBe('auto_edit');
      expect(startableAccess('plan', 'codex-cli', 'terminal')).toBe('ask');
      expect(startableAccess('full_access', 'copilot-cli', 'terminal')).toBe('full_access');
    });
  });

  it('labels and describes every level, and never calls Auto safe', () => {
    expect(ACCESS_LEVELS.map(accessLabel)).toEqual(['Plan', 'Ask first', 'Auto-accept edits', 'Auto', 'Full access']);
    expect(ACCESS_DESCRIPTIONS.auto).toMatch(/can be wrong/);
    expect(ACCESS_DESCRIPTIONS.auto).not.toMatch(/safe/i);
  });

  describe('withAccess on template settings', () => {
    it('fills the level from a template saved before #2761, with the old mode', () => {
      expect(withAccess({ freeAgentMode: true }, 'skip-all')).toEqual({ freeAgentMode: true, access: 'full_access' });
      expect(withAccess({ freeAgentMode: true }, 'auto')).toEqual({ freeAgentMode: true, access: 'auto' });
      expect(withAccess({ freeAgentMode: false }, 'skip-all')).toEqual({ freeAgentMode: false, access: 'ask' });
    });

    it('derives the legacy flag from a level', () => {
      expect(withAccess({ access: 'auto_edit' }, 'skip-all')).toEqual({ access: 'auto_edit', freeAgentMode: false });
      expect(withAccess({ access: 'auto' }, 'skip-all')).toEqual({ access: 'auto', freeAgentMode: true });
    });

    it('leaves settings that set neither alone', () => {
      const s = { model: 'opus' } as { model: string; access?: undefined; freeAgentMode?: undefined };
      expect(withAccess(s, 'skip-all')).toBe(s);
    });
  });

  it('filters a quick agent\'s default tools by level (#3007)', () => {
    const claude = ['Bash(git:*)', 'Bash(npm:*)', 'Bash(npx:*)', 'Read', 'Write', 'Edit', 'Glob', 'Grep'];
    const copilot = ['shell(git:*)', 'shell(npm:*)', 'shell(npx:*)', 'read', 'edit', 'search'];
    const codex = ['shell(git:*)', 'shell(npm:*)', 'shell(npx:*)', 'shell(*)', 'apply_patch'];
    for (const level of ['plan', 'ask'] as const) {
      expect(quickToolsForAccess(claude, level)).toEqual(['Read', 'Glob', 'Grep']);
      expect(quickToolsForAccess(copilot, level)).toEqual(['read', 'search']);
      expect(quickToolsForAccess(codex, level)).toEqual([]);
    }
    expect(quickToolsForAccess(claude, 'auto_edit')).toEqual(['Read', 'Write', 'Edit', 'Glob', 'Grep']);
    expect(quickToolsForAccess(codex, 'auto_edit')).toEqual(['apply_patch']);
    expect(quickToolsForAccess(claude, 'auto')).toEqual(claude);
    expect(quickToolsForAccess(copilot, 'full_access')).toEqual(copilot);
  });
});

describe('one access vocabulary (#5463)', () => {
  // Literal pre-refactor results, including the intentionally lossy Plan -> Ask first mapping.
  const levels = [
    { access: 'plan', helper: 'standard', on: false, mode: 'auto', decoded: 'ask', request: 'plan' },
    { access: 'ask', helper: 'standard', on: false, mode: 'auto', decoded: 'ask', request: 'standard' },
    { access: 'auto_edit', helper: 'standard', on: false, mode: 'auto', decoded: 'ask', request: 'auto_edit' },
    { access: 'auto', helper: 'auto', on: true, mode: 'auto', decoded: 'auto', request: 'auto' },
    { access: 'full_access', helper: 'bypass', on: true, mode: 'skip-all', decoded: 'full_access', request: 'bypass' },
  ] as const;
  const helpers = [
    { helper: 'standard', access: 'ask', on: false, mode: 'auto' },
    { helper: 'auto', access: 'auto', on: true, mode: 'auto' },
    { helper: 'bypass', access: 'full_access', on: true, mode: 'skip-all' },
  ] as const;
  const legacyPairs = [
    { on: undefined, mode: undefined, access: 'ask', helper: 'standard' },
    { on: undefined, mode: 'auto', access: 'ask', helper: 'standard' },
    { on: undefined, mode: 'skip-all', access: 'ask', helper: 'standard' },
    { on: false, mode: undefined, access: 'ask', helper: 'standard' },
    { on: false, mode: 'auto', access: 'ask', helper: 'standard' },
    { on: false, mode: 'skip-all', access: 'ask', helper: 'standard' },
    { on: true, mode: undefined, access: 'auto', helper: 'standard' },
    { on: true, mode: 'auto', access: 'auto', helper: 'auto' },
    { on: true, mode: 'skip-all', access: 'full_access', helper: 'bypass' },
  ] as const;
  const invalid = [undefined, null, '', 'same', 'root', 'auto_edits', 'skip-all', 'AUTO', ' bypass', false, true, 0, 1, [], {}, ['auto']];

  it('covers every canonical, helper and legacy value', () => {
    expect(levels.map(row => row.access)).toEqual(ACCESS_LEVELS);
    expect(helpers.map(row => row.helper)).toEqual(HELPER_ACCESS_LEVELS);
    expect(legacyPairs).toHaveLength(9);
  });

  it.each(levels)('keeps every conversion from $access identical to the old tables', row => {
    const pair = { freeAgentMode: row.on, permissionMode: row.mode };
    expect(legacyFreeAgentMode(row.access)).toBe(row.on);
    expect(legacyLaunchFor(row.access)).toEqual(pair);
    expect(helperLevelFromAccess(row.access)).toBe(row.helper);
    expect(parseHelperAccessInput(row.access)).toEqual({ legacy: row.helper, access: row.access });
    expect(helperAccessRequest(row.access)).toEqual({ legacy: row.helper, access: row.access });
    expect(helperAccessInputFor(row.access)).toBe(row.request);
    expect(helperRequestedAccessFor(row.access)).toBe(row.request);
    expect(parseHelperAccessInput(row.request)?.access).toBe(row.access);
    expect(launchAccessForChatLevel(row.access)).toEqual({ ...pair, access: row.access });
    expect(fiveLevelOf({ ...pair, access: row.access })).toBe(row.access);
    expect(accessFromHelperLevel(row.helper)).toBe(row.decoded);
    expect(accessFromLegacy(pair.freeAgentMode, pair.permissionMode)).toBe(row.decoded);
    expect(helperLevelFromLegacy(pair.freeAgentMode, pair.permissionMode)).toBe(row.helper);

    for (const offMode of [undefined, 'auto', 'skip-all'] as const) {
      const launch = legacyLaunchFor(row.access, offMode);
      expect(launch).toEqual({ freeAgentMode: row.on, permissionMode: row.on ? row.mode : offMode ?? 'auto' });
      expect(accessFromLegacy(launch.freeAgentMode, launch.permissionMode)).toBe(row.decoded);
    }
    for (const helper of helpers) {
      // Both paths between the legacy and helper vocabularies agree for every pair of rows.
      expect(helperLevelFromAccess(accessFromHelperLevel(helper.helper))).toBe(helper.helper);
      expect(accessFromLegacy(launchAccessFor(helper.helper).freeAgentMode, launchAccessFor(helper.helper).permissionMode)).toBe(helper.access);
      expect(helperLevelFromAccess(accessFromLegacy(pair.freeAgentMode, pair.permissionMode))).toBe(row.helper);
    }

    // Plan's historical lossy round-trip is Ask first, not a new monotonicity guarantee.
    // Every other round-trip is equal or lower; encoded helper requests preserve Plan exactly.
    const before = ACCESS_LEVELS.indexOf(row.access);
    const after = ACCESS_LEVELS.indexOf(row.decoded);
    if (row.access === 'plan') expect(row.decoded).toBe('ask');
    else expect(after).toBeLessThanOrEqual(before);
    expect(ACCESS_LEVELS.indexOf(parseHelperAccessInput(row.request)!.access)).toBeLessThanOrEqual(before);
  });

  it.each(helpers)('keeps all conversions from helper $helper unchanged', row => {
    const pair = { freeAgentMode: row.on, permissionMode: row.mode };
    expect(isHelperAccessLevel(row.helper)).toBe(true);
    expect(accessFromHelperLevel(row.helper)).toBe(row.access);
    expect(helperLevelFromAccess(row.access)).toBe(row.helper);
    expect(legacyLaunchForHelperLevel(row.helper)).toEqual(pair);
    expect(launchAccessFor(row.helper)).toEqual(pair);
    expect(parseHelperAccessInput(row.helper)).toEqual({ legacy: row.helper, access: row.access });
    expect(helperAccessRequest(row.helper)).toEqual({ legacy: row.helper, access: row.access });
    expect(helperAccessInputFor(row.access)).toBe(row.helper);
    expect(accessFromLegacy(row.on, row.mode)).toBe(row.access);
    expect(helperLevelFromLegacy(row.on, row.mode)).toBe(row.helper);
  });

  it.each(legacyPairs)('preserves both legacy launch and fail-closed helper meanings for $on / $mode', row => {
    const launch = { freeAgentMode: row.on, permissionMode: row.mode };
    expect(accessFromLegacy(row.on, row.mode)).toBe(row.access);
    expect(accessFromLaunch(launch)).toBe(row.access);
    expect(fiveLevelOf(launch)).toBe(row.access);
    expect(savedAccess({ freeAgentMode: row.on }, row.mode)).toBe(row.access);
    expect(helperLevelFromLegacy(row.on, row.mode)).toBe(row.helper);
    expect(accessLevelOf(launch)).toBe(row.helper);
    expect(ACCESS_LEVELS.indexOf(accessFromHelperLevel(row.helper))).toBeLessThanOrEqual(ACCESS_LEVELS.indexOf(row.access));
    for (const provider of ['claude-code', 'codex-cli']) {
      expect(providerAccessLevel(provider, launch)).toBe(helperLevelFromAccess(row.access));
    }
    for (const helper of helpers) {
      expect(accessFromLegacy(legacyLaunchForHelperLevel(helper.helper).freeAgentMode, helper.mode)).toBe(helper.access);
    }
    for (const level of levels) {
      const record = { access: level.access, freeAgentMode: row.on };
      const expected = level.on === (row.on === true) ? level.access : row.access;
      expect(savedAccess(record, row.mode)).toBe(expected);
      expect(withAccess(record, row.mode)).toEqual({
        access: row.on === undefined ? level.access : expected,
        freeAgentMode: row.on === undefined ? level.on : expected === 'auto' || expected === 'full_access',
      });
      expect(accessForLegacyToggle(level.access, row.on === true, row.mode)).toBe(expected);
      expect(callerAccess(record, level.access, row.mode)).toEqual({ access: level.access, freeAgentMode: level.on });
      // Explicit live launch access has always won even when the legacy flag disagrees.
      expect(accessFromLaunch({ ...launch, access: level.access })).toBe(level.access);
      expect(fiveLevelOf({ ...launch, access: level.access })).toBe(level.access);
    }
  });

  it('rejects malformed helper inputs and preserves legacy fallback for malformed saved access', () => {
    expect(accessFromLaunch(undefined)).toBe('ask');
    expect(accessFromLaunch(null as never)).toBe('ask');
    expect(accessLevelOf(undefined)).toBe('standard');
    expect(accessLevelOf(null as never)).toBe('standard');
    expect(savedAccess(undefined, 'skip-all')).toBe('ask');
    expect(savedAccess(null as never, 'skip-all')).toBe('ask');
    for (const value of invalid) {
      expect(isAccessLevel(value)).toBe(false);
      expect(isHelperAccessLevel(value)).toBe(false);
      expect(parseHelperAccessInput(value)).toBeUndefined();
      expect(helperAccessRequest(value)).toBeUndefined();
      expect(accessFromHelperLevel(value as never)).toBeUndefined();
      expect(legacyLaunchForHelperLevel(value as never)).toBeUndefined();
      expect(launchAccessFor(value as never)).toBeUndefined();
      for (const row of legacyPairs) {
        expect(savedAccess({ access: value, freeAgentMode: row.on }, row.mode)).toBe(row.access);
      }
      if (value !== undefined) {
        expect(effectiveHelperRequestedAccess({ access: value, freeAgentMode: true, requestedAccess: 'bypass' })).toBe('standard');
        expect(effectiveHelperRequestedAccess({ access: 'full_access', freeAgentMode: true, requestedAccess: value })).toBe('standard');
        expect(effectiveHelperRequestedAccess({ access: 'plan', freeAgentMode: false, requestedAccess: value })).toBe('plan');
      }
    }
    for (const mode of [null, '', 'bypass', 'full_access', false, {}, []]) {
      // Legacy launch fallback is intentionally Auto; helper ceilings reject an unknown mode.
      expect(accessFromLegacy(true, mode as never)).toBe('auto');
      expect(helperLevelFromLegacy(true, mode as never)).toBe('standard');
      expect(accessLevelOf({ freeAgentMode: true, permissionMode: mode as never })).toBe('standard');
    }
    for (const on of [null, '', 'true', 0, 1, {}, []]) {
      expect(effectiveHelperRequestedAccess({ access: 'full_access', freeAgentMode: on, requestedAccess: 'bypass' })).toBe('standard');
      expect(effectiveHelperRequestedAccess({ access: 'plan', freeAgentMode: on, requestedAccess: 'bypass' })).toBe('plan');
    }
    // Typed legacy readers historically use truthiness; keep that compatibility separate from helper-record validation.
    for (const row of [
      { on: null, auto: 'ask', skip: 'ask', helperAuto: 'standard', helperSkip: 'standard' },
      { on: '', auto: 'ask', skip: 'ask', helperAuto: 'standard', helperSkip: 'standard' },
      { on: 0, auto: 'ask', skip: 'ask', helperAuto: 'standard', helperSkip: 'standard' },
      { on: 'false', auto: 'auto', skip: 'full_access', helperAuto: 'auto', helperSkip: 'bypass' },
      { on: 1, auto: 'auto', skip: 'full_access', helperAuto: 'auto', helperSkip: 'bypass' },
      { on: {}, auto: 'auto', skip: 'full_access', helperAuto: 'auto', helperSkip: 'bypass' },
    ] as const) {
      expect(accessFromLegacy(row.on as never, 'auto')).toBe(row.auto);
      expect(accessFromLegacy(row.on as never, 'skip-all')).toBe(row.skip);
      expect(helperLevelFromLegacy(row.on as never, 'auto')).toBe(row.helperAuto);
      expect(helperLevelFromLegacy(row.on as never, 'skip-all')).toBe(row.helperSkip);
    }
  });

  it('keeps helper disagreement and malformed-field ceilings at or below the old literal table', () => {
    const ceilings = [
      { access: 'plan', on: false, matching: 'plan', disagreeing: 'plan' },
      { access: 'ask', on: false, matching: 'standard', disagreeing: 'standard' },
      { access: 'auto_edit', on: false, matching: 'auto_edit', disagreeing: 'auto_edit' },
      { access: 'auto', on: true, matching: 'auto', disagreeing: 'standard' },
      { access: 'full_access', on: true, matching: 'bypass', disagreeing: 'standard' },
    ] as const;
    for (const row of ceilings) {
      const matching = effectiveHelperRequestedAccess({ access: row.access, freeAgentMode: row.on, requestedAccess: 'bypass' });
      const disagreeing = effectiveHelperRequestedAccess({ access: row.access, freeAgentMode: !row.on, requestedAccess: 'bypass' });
      expect(matching).toBe(row.matching);
      expect(disagreeing).toBe(row.disagreeing);
      expect(ACCESS_LEVELS.indexOf(parseHelperAccessInput(disagreeing)!.access)).toBeLessThanOrEqual(ACCESS_LEVELS.indexOf(row.access));
    }
  });
});
