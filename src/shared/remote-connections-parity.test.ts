import { describe, expect, it } from 'vitest';
import {
  type AddCardConnection, CONNECTIONS_PARITY_LIMITS, SET_TOOLS_ENABLE_UNAVAILABLE, SET_TOOLS_REFUSED, SET_TOOLS_UNCONFIRMED,
  SET_TOOLS_ENABLE_UNAVAILABLE_MESSAGE, SET_TOOLS_KEPT_OFF_MESSAGE, SET_TOOLS_UNKNOWN_MESSAGE,
  isNavigableCanvasTargetKind, isValidAddCardConnection, isValidBindCause, isValidBindTarget,
  isValidConnectionAddress, isValidConnectionId, isValidConnectionSourceKind, isValidInstructionsMap,
  isValidRemoteSourceKind, isValidSafeProjectId, isValidSaveGuidanceRequest, isValidToolNameList, isValidUnbindCause,
} from './remote-connections-parity';

describe('connection identifiers and navigation', () => {
  it('publishes separate body and response budgets for ordinary and guidance routes', () => {
    expect(CONNECTIONS_PARITY_LIMITS).toMatchObject({
      maxBodyBytes: 65_536, maxResponseBytes: 2_097_152,
      maxGuidanceBodyBytes: 20_971_520, maxGuidanceResponseBytes: 23_068_672,
    });
  });

  it.each([
    ['id', isValidConnectionId, 200],
    ['address', isValidConnectionAddress, 400],
  ] as const)('counts UTF-16 units for a single-line %s without trimming spaces', (_, valid, max) => {
    const full = '🚀'.repeat(max / 2);
    expect(valid(full)).toBe(true);
    expect(valid(full + 'a')).toBe(false);
    expect(valid(' ')).toBe(true);
    for (const input of ['', 'a\n', 'a\rb', '\0', 'x\t', 'y\x1f', 'z\x7f', null, 1, ['a'], {}]) {
      expect(valid(input), JSON.stringify(input)).toBe(false);
    }
  });

  it('adds path restrictions specifically to project ids', () => {
    expect(isValidSafeProjectId('p.1')).toBe(true);
    for (const id of ['a/b', 'a\\b', 'a..b']) {
      expect(isValidConnectionId(id)).toBe(true);
      expect(isValidSafeProjectId(id)).toBe(false);
    }
    for (const id of [null, '', 'p\n', 'p'.repeat(201)]) expect(isValidSafeProjectId(id)).toBe(false);
  });

  it('distinguishes navigable canvas targets from bindable and card-only kinds', () => {
    for (const kind of ['browser', 'terminal', 'group-project']) expect(isNavigableCanvasTargetKind(kind)).toBe(true);
    for (const kind of ['agent', 'dispatcher', 'Browser', 'plugin', null]) expect(isNavigableCanvasTargetKind(kind)).toBe(false);
  });

  it('accepts full addresses for binding, with a required label and optional display names', () => {
    const base = { targetId: 'a'.repeat(400), targetKind: 'agent', label: 'L'.repeat(200) };
    for (const targetKind of ['browser', 'terminal', 'group-project', 'agent']) {
      expect(isValidBindTarget({ ...base, targetKind })).toBe(true);
    }
    for (const patch of [
      { targetId: base.targetId + 'x' }, { targetKind: 'dispatcher' }, { label: '' }, { label: base.label + 'x' },
      { targetId: undefined }, { targetKind: 'plugin' }, { label: 'a\nb' }, { extra: true },
    ]) expect(isValidBindTarget({ ...base, ...patch }), JSON.stringify(patch)).toBe(false);
  });

  it.each(['agentName', 'targetName', 'projectName'])('accepts an empty %s but enforces the line limit', field => {
    const valid = (value: unknown) => isValidBindTarget({ targetId: 'id', targetKind: 'browser', label: 'web', [field]: value });
    expect(valid('')).toBe(true);
    expect(valid('a'.repeat(200))).toBe(true);
    for (const value of [null, 'a\nb', 'a'.repeat(201)]) expect(valid(value)).toBe(false);
  });
});

describe('guidance and tool lists', () => {
  it('allows 256 named instructions, checking every key and value', () => {
    const full = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [i, '']));
    expect(isValidInstructionsMap(full)).toBe(true);
    expect(isValidInstructionsMap({ ' ': '' })).toBe(true);
    expect(isValidInstructionsMap({ ...full, overflow: '' })).toBe(false);
    expect(isValidInstructionsMap({ ['é'.repeat(200)]: 'é'.repeat(64_000) })).toBe(true);
    const invalid: unknown[] = [
      null, [], 'text', { '': '' }, { 'x\x7f': 'x' }, { ['k'.repeat(201)]: '' },
      { good: '', bad: ['text'] }, { long: 'x'.repeat(64_001) },
    ];
    for (const input of invalid) expect(isValidInstructionsMap(input)).toBe(false);
  });

  it('treats revision as bounded opaque text and refuses unknown save options', () => {
    const request = { instructions: { tool: 'a\nb' }, revision: 'r'.repeat(256) };
    expect(isValidSaveGuidanceRequest(request)).toBe(true);
    expect(isValidSaveGuidanceRequest({ ...request, revision: '\n', replaceAcrossSources: false })).toBe(true);
    const invalid: Record<string, unknown>[] = [
      { instructions: undefined }, { instructions: [] }, { revision: '' }, { revision: 'r'.repeat(257) },
      { replaceAcrossSources: 1 }, { force: true },
    ];
    for (const patch of invalid) expect(isValidSaveGuidanceRequest({ ...request, ...patch })).toBe(false);
  });

  it('applies the caller’s item cap independently of the name cap', () => {
    const full = Array(100).fill('t'.repeat(100));
    expect(isValidToolNameList(full)).toBe(true);
    expect(isValidToolNameList([...full, 'x'])).toBe(false);
    expect(isValidToolNameList(['x'], 0)).toBe(false);
    for (const input of ['x', [''], ['t'.repeat(101)], ['ok', 'a\n'], [null]]) expect(isValidToolNameList(input)).toBe(false);
  });
});

describe('connection changes', () => {
  it('restricts remote sources to the three explicit link types', () => {
    const remote = ['user_link', 'card_link', 'tool_link'];
    const local = ['canvas', 'helper', 'dispatcher_auto', 'dispatcher_link', 'group_member', 'dispatcher_federation', 'other'];
    for (const kind of [...remote, ...local]) {
      expect(isValidConnectionSourceKind(kind), kind).toBe(true);
      expect(isValidRemoteSourceKind(kind), kind).toBe(remote.includes(kind));
    }
    for (const kind of ['USER_LINK', 'unknown', 'plugin', undefined, ['user_link']]) {
      expect(isValidConnectionSourceKind(kind)).toBe(false);
      expect(isValidRemoteSourceKind(kind)).toBe(false);
    }
  });

  it('keeps canvas restoration and cleanup causes distinct from user changes', () => {
    expect(isValidBindCause('restore')).toBe(true);
    expect(isValidUnbindCause('canvas-cleanup')).toBe(true);
    expect(isValidBindCause('canvas-cleanup')).toBe(false);
    expect(isValidUnbindCause('restore')).toBe(false);
    for (const value of [undefined, ['restore'], ['canvas-cleanup']]) {
      expect(isValidBindCause(value)).toBe(false);
      expect(isValidUnbindCause(value)).toBe(false);
    }
  });

  const card: AddCardConnection = { agentId: 'a', targetId: 'b', targetKind: 'agent', twoWay: false, allow: [], allowBack: [] };

  it('allows local and fingerprint-addressed cards for the supported targets only', () => {
    expect(isValidAddCardConnection(card)).toBe(true);
    for (const field of Object.keys(card)) {
      expect(isValidAddCardConnection({ ...card, [field]: undefined }), field).toBe(false);
    }
    for (const targetKind of ['agent', 'dispatcher', 'group-project']) {
      expect(isValidAddCardConnection({ ...card, targetKind, twoWay: true })).toBe(true);
    }
    for (const patch of [
      { targetKind: 'browser' }, { targetKind: 'plugin' }, { agentId: 'a'.repeat(201) },
      { targetId: 'a'.repeat(201) }, { agentId: '' }, { twoWay: 1 }, { cause: 'restore' },
    ]) expect(isValidAddCardConnection({ ...card, ...patch })).toBe(false);
  });

  it('admits only string fingerprints with 16 to 32 hex bytes', () => {
    const fingerprint = (n: number) => Array(n).fill('Aa').join(':');
    for (const machineId of [fingerprint(16), fingerprint(32)]) {
      expect(isValidAddCardConnection({ ...card, machineId })).toBe(true);
    }
    for (const machineId of [null, [fingerprint(16)], fingerprint(15), fingerprint(33), fingerprint(16) + ':xy']) {
      expect(isValidAddCardConnection({ ...card, machineId })).toBe(false);
    }
  });

  it.each(['allow', 'allowBack'])('requires and bounds the %s list even on a one-way card', field => {
    expect(isValidAddCardConnection({ ...card, [field]: Array(50).fill('t'.repeat(100)) })).toBe(true);
    for (const list of [Array(51).fill('t'), ['t'.repeat(101)], [''], ['x\n']]) {
      expect(isValidAddCardConnection({ ...card, [field]: list })).toBe(false);
    }
  });

  it('gives each disabled-tools conflict a distinct wire code', () => {
    expect([SET_TOOLS_REFUSED, SET_TOOLS_ENABLE_UNAVAILABLE, SET_TOOLS_UNCONFIRMED]).toEqual([
      'set_disabled_tools_refused', 'set_disabled_tools_enable_unavailable', 'set_disabled_tools_unconfirmed',
    ]);
    expect(SET_TOOLS_ENABLE_UNAVAILABLE_MESSAGE).toContain('Nothing was changed');
    expect(SET_TOOLS_KEPT_OFF_MESSAGE).toContain('stay off');
    expect(SET_TOOLS_UNKNOWN_MESSAGE).toContain('Check them on the other computer');
  });
});
