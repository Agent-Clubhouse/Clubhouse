import { describe, expect, it } from 'vitest';
import {
  GROUP_PARITY_INJECT_BODY_MAX_BYTES, GROUP_PARITY_MAX_EXCLUDED, GROUP_PARITY_MAX_LIST_LIMIT,
  GROUP_PARITY_MAX_MEMBER_ADDRESS_LENGTH, GROUP_PARITY_MAX_MESSAGE_BYTES, GROUP_PARITY_MAX_RESPONSE_BYTES,
  GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES, isGroupParityOwnGrant, isGroupParityOwnGrantMode,
  isValidGroupAutomaticMembershipInput, isValidGroupConfirmLeavingInput, isValidGroupCreateHostTarget,
  isValidGroupCreateName, isValidGroupCreateOptionsInput, isValidGroupCreateRequestId,
  isValidGroupMemberAddress, isValidGroupMembershipOptionsInput, isValidGroupParityId, isValidGroupScopeInput,
} from './remote-group-parity';

const machine = 'aB:'.repeat(15) + 'aB';
const longMachine = '01:'.repeat(31) + 'FF';
const remote = `agent:1@${machine}`;
const flags = { autoJoin: false, includeLinkedComputers: true };

describe('group route limits and grants', () => {
  it('budgets separately for messages, escaped bodies and responses', () => {
    expect(GROUP_PARITY_MAX_MESSAGE_BYTES).toBe(128 * 1024);
    expect(GROUP_PARITY_INJECT_BODY_MAX_BYTES).toBe(1024 * 1024);
    expect(GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES).toBe(1024 * 1024);
    expect(GROUP_PARITY_MAX_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
    expect(GROUP_PARITY_MAX_LIST_LIMIT).toBe(200);
    expect(GROUP_PARITY_MAX_EXCLUDED).toBe(500);
    expect(GROUP_PARITY_MAX_MEMBER_ADDRESS_LENGTH).toBe(300);
  });

  it('restricts grant and mode choices', () => {
    for (const grant of ['deliver', 'wake', 'actions']) expect(isGroupParityOwnGrant(grant)).toBe(true);
    for (const mode of ['allow', 'off']) expect(isGroupParityOwnGrantMode(mode)).toBe(true);
    expect(isGroupParityOwnGrant('admin')).toBe(false);
    expect(isGroupParityOwnGrantMode('ask')).toBe(false);
  });
});

describe('group identifiers', () => {
  it('accepts bounded group ids and rejects traversal and prototype keys', () => {
    for (const id of ['A', 'a_b-2.3', 'x'.repeat(200)]) expect(isValidGroupParityId(id)).toBe(true);
    for (const id of [null, 1, '', '_a', 'a:b', 'a/b', 'a..b', 'constructor', 'prototype', 'x'.repeat(201)]) {
      expect(isValidGroupParityId(id), String(id)).toBe(false);
    }
  });

  it('uses a separate alphabet for create request ids', () => {
    expect(isValidGroupCreateRequestId('request_1-A')).toBe(true);
    expect(isValidGroupCreateRequestId('x'.repeat(128))).toBe(true);
    for (const id of [null, '', 'a.b', '__proto__', 'constructor', 'prototype', 'x'.repeat(129)]) {
      expect(isValidGroupCreateRequestId(id), String(id)).toBe(false);
    }
  });

  it('allows only machine fingerprints as remote create hosts', () => {
    expect(isValidGroupCreateHostTarget(machine)).toBe(true);
    expect(isValidGroupCreateHostTarget(longMachine)).toBe(true);
    for (const host of [remote, machine.slice(3), longMachine + ':00', null, [machine]]) {
      expect(isValidGroupCreateHostTarget(host), JSON.stringify(host)).toBe(false);
    }
  });

  it('accepts local and qualified members, rejecting ambiguous or malformed addresses', () => {
    const longest = 'x'.repeat(200);
    for (const id of ['a', 'agent:1', remote, longest, `${longest}@${longMachine}`]) {
      expect(isValidGroupMemberAddress(id), id).toBe(true);
    }
    for (const id of [
      null, '', 'x'.repeat(201), 'a..b', ' a', '_a', 'constructor', 'a@host',
      `a@b@${machine}`, `constructor@${machine}`, `@${machine}`, `bad/id@${machine}`,
    ]) expect(isValidGroupMemberAddress(id), String(id)).toBe(false);
  });

  it('checks names for forbidden characters and measures the trimmed name', () => {
    expect(isValidGroupCreateName(` ${'x'.repeat(100)} `)).toBe(true);
    for (const name of [null, '  ', 'x'.repeat(101), 'a\u202eb', 'a\n']) {
      expect(isValidGroupCreateName(name), JSON.stringify(name)).toBe(false);
    }
  });
});

describe('group scope and membership', () => {
  it('checks reach and requires a valid project id for project scope only', () => {
    const app = { level: 'app', reach: 'local' };
    const project = { level: 'project', reach: 'network', projectId: 'p1' };
    expect(isValidGroupScopeInput(app)).toBe(true);
    expect(isValidGroupScopeInput(project)).toBe(true);
    for (const scope of [
      null, { ...app, reach: 'public' }, { ...app, level: 'other' }, { ...app, projectId: 'p1' },
      { ...project, projectId: undefined }, { ...project, projectId: 'a..b' }, { ...project, extra: 1 },
    ]) expect(isValidGroupScopeInput(scope), JSON.stringify(scope)).toBe(false);
  });

  it('limits leaving confirmations and membership exclusions to 500 addresses', () => {
    const full = Array.from({ length: 500 }, (_, i) => `agent-${i}@${machine}`);
    expect(isValidGroupConfirmLeavingInput(full)).toBe(true);
    expect(isValidGroupConfirmLeavingInput([...full, 'a'])).toBe(false);
    expect(isValidGroupConfirmLeavingInput(['agent', 'bad@host'])).toBe(false);
    expect(isValidGroupMembershipOptionsInput({ ...flags, excluded: full })).toBe(true);
    expect(isValidGroupMembershipOptionsInput({ ...flags, excluded: [...full, 'a'] })).toBe(false);
  });

  it('requires both boolean flags and refuses unknown fields on both membership routes', () => {
    for (const valid of [isValidGroupAutomaticMembershipInput, isValidGroupMembershipOptionsInput]) {
      expect(valid(flags)).toBe(true);
      for (const input of [
        { autoJoin: false }, { includeLinkedComputers: true }, { ...flags, autoJoin: 'false' },
        { ...flags, includeLinkedComputers: 1 }, { ...flags, extra: true },
      ]) expect(valid(input), JSON.stringify(input)).toBe(false);
    }
    expect(isValidGroupAutomaticMembershipInput({ ...flags, excluded: [] })).toBe(false);
  });

  it('accepts nonblank short exclusions on updates but requires addresses when creating', () => {
    const membership = { ...flags, excluded: ['legacy member'] };
    expect(isValidGroupMembershipOptionsInput(membership)).toBe(true);
    expect(isValidGroupMembershipOptionsInput({ ...flags, excluded: ['x'.repeat(300)] })).toBe(true);
    for (const excluded of [['  '], ['x'.repeat(301)], [null], 'agent']) {
      expect(isValidGroupMembershipOptionsInput({ ...flags, excluded }), JSON.stringify(excluded)).toBe(false);
    }
    expect(isValidGroupCreateOptionsInput({ membership })).toBe(false);
  });

  it('checks each optional create field and rejects unknown fields', () => {
    expect(isValidGroupCreateOptionsInput({})).toBe(true);
    expect(isValidGroupCreateOptionsInput({
      projectId: 'p', scope: { level: 'project', reach: 'network', projectId: 'p' },
      membership: { ...flags, excluded: [remote] },
    })).toBe(true);
    for (const options of [{ projectId: 'bad/id' }, { scope: {} }, { membership: {} }, { extra: true }]) {
      expect(isValidGroupCreateOptionsInput(options), JSON.stringify(options)).toBe(false);
    }
  });
});
