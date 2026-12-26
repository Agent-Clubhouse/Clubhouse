import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { StaleAnswerError } from './group-project-json-file';
import {
  emptyMembership, membershipRevisionWitness, readMembershipFile, validateMembership, writeMembershipFile,
} from './group-project-membership-file';
import { membershipPath } from './group-project-paths';
import { withGroupWriteScope } from './group-project-write-authority';

let home: string;
vi.mock('electron', () => ({ app: { getPath: () => home, isPackaged: false } }));

const host = Array(16).fill('ab').join(':');
const remote = Array(16).fill('cd').join(':');
const date = '2026-01-01T00:00:00Z';
const member = { address: 'agent', addedAt: date, kind: 'durable' } as const;
const exclusion = { address: 'agent', excludedAt: date };

describe('validateMembership', () => {
  it('creates independent empty records and accepts the legacy shape without adding optional fields', () => {
    const empty = emptyMembership();
    expect(empty).toStrictEqual({ version: 1, autoJoin: false, explicit: [], excluded: [] });
    expect(validateMembership(empty)).toStrictEqual(empty);
    empty.explicit.push(member);
    empty.excluded.push(exclusion);
    expect(emptyMembership()).toStrictEqual({ version: 1, autoJoin: false, explicit: [], excluded: [] });
  });

  it.each([
    null, { ...emptyMembership(), version: '1' }, { ...emptyMembership(), autoJoin: 1 },
    { ...emptyMembership(), explicit: {} }, { ...emptyMembership(), excluded: 'none' },
  ])('rejects a malformed version 1 record %j', value => {
    expect(() => validateMembership(value)).toThrow('Group project membership is not a valid version 1 record.');
  });

  it.each([
    { membershipPolicy: 'future' }, { membershipPolicy: null },
    { includeLinkedComputers: 'true' }, { includeLinkedComputers: null },
  ])('refuses an invalid optional policy %j', policy => {
    expect(() => validateMembership({ ...emptyMembership(), ...policy })).toThrow('Invalid automatic membership policy.');
  });

  it('normalizes addresses relative to the host in each list and preserves extension fields', () => {
    const record = {
      version: 1, autoJoin: true, membershipPolicy: 'project-3546', includeLinkedComputers: false,
      future: { nested: 1 },
      explicit: [
        { ...member, address: ` agent@${host.toUpperCase()} `, extra: 'keep' },
        { ...member, address: `agent@${remote.toUpperCase()}`, kind: 'helper' },
        { ...member, address: 'other', kind: 'quick' },
      ],
      excluded: [{ ...exclusion, address: `agent@${host}`, reason: 'manual' }],
    };
    expect(validateMembership(record, host)).toStrictEqual({
      ...record,
      explicit: [
        { ...member, extra: 'keep' },
        { ...member, address: `agent@${remote}`, kind: 'helper' },
        { ...member, address: 'other', kind: 'quick' },
      ],
      excluded: [{ ...exclusion, reason: 'manual' }],
    });
  });

  it.each([
    ['explicit', null], ['explicit', { ...member, address: 42 }], ['explicit', { ...member, address: '  ' }],
    ['explicit', { ...member, addedAt: 42 }], ['excluded', { ...exclusion, excludedAt: undefined }],
  ] as const)('rejects an invalid %s entry %j', (list, entry) => {
    expect(() => validateMembership({ ...emptyMembership(), [list]: [entry] }))
      .toThrow(`Group project membership has an invalid ${list} entry.`);
  });

  it.each([['explicit', member], ['excluded', exclusion]] as const)('checks %s duplicates after normalization', (list, entry) => {
    const entries = [entry, { ...entry, address: `agent@${host}` }];
    expect(() => validateMembership({ ...emptyMembership(), [list]: entries }, host))
      .toThrow(`Group project membership lists agent twice in ${list}.`);
  });

  it('refuses unknown explicit member kinds', () => {
    expect(() => validateMembership({ ...emptyMembership(), explicit: [{ ...member, kind: 'guest' }] }))
      .toThrow('an explicit entry with an unknown kind');
  });

  it('keeps only supported tool names and treats a non-list setting as empty', () => {
    // Stringifying the nested array would accidentally disable a real tool.
    const disabledTools = { a: ['read_topic', 42, ['clear_agent'], 'retired', null, 'wake_agent'], b: 'list_members' };
    expect(validateMembership({ ...emptyMembership(), disabledTools }).disabledTools)
      .toStrictEqual({ a: ['read_topic', 'wake_agent'], b: [] });
  });
});

describe('membership persistence', () => {
  beforeEach(() => {
    home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'membership-')));
  });
  afterEach(() => removeTestTempDirSync(home));

  it('defaults only missing files and validates stored addresses against the supplied host', async () => {
    const id = 'read';
    const file = membershipPath(id);
    await expect(readMembershipFile(id, host)).resolves.toStrictEqual(emptyMembership());
    expect(fs.existsSync(file)).toBe(false);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    const saved = { ...emptyMembership(), explicit: [{ ...member, address: `agent@${host}` }] };
    fs.writeFileSync(file, JSON.stringify(saved));
    await expect(readMembershipFile(id, null)).resolves.toStrictEqual(saved);
    await expect(readMembershipFile(id, host)).resolves.toStrictEqual({ ...saved, explicit: [member] });

    fs.writeFileSync(file, '{}');
    await expect(readMembershipFile(id, host)).rejects.toThrow('not a valid version 1 record');
    expect(fs.readFileSync(file, 'utf8')).toBe('{}');
  });

  it('publishes the new revision and membership after each successful write, even with identical content', async () => {
    const id = 'updates';
    const next = { ...emptyMembership(), autoJoin: true, includeLinkedComputers: true };
    const effects = new Set<string>();
    const changed = vi.fn(() => {
      expect(JSON.parse(fs.readFileSync(membershipPath(id), 'utf8'))).toStrictEqual(next);
      return membershipRevisionWitness(id);
    });
    const scope = { groupProjectId: id, check: vi.fn(), active: true, effects, membershipChanged: changed };
    expect(membershipRevisionWitness(id)).toBe(0);
    await withGroupWriteScope(scope, async () => {
      await writeMembershipFile(id, next, () => true);
      await writeMembershipFile(id, next);
    });
    expect(changed.mock.calls).toEqual([[next], [next]]);
    expect(changed.mock.results.map(result => result.value)).toEqual([1, 2]);
    expect(effects).toEqual(new Set(['membership']));
    expect(membershipRevisionWitness('other')).toBe(0);

    const other = { groupProjectId: 'other', active: true, effects: new Set<string>(), check: vi.fn() };
    await withGroupWriteScope(other, () => writeMembershipFile('other', next));
    expect(membershipRevisionWitness('other')).toBe(1);
    expect(membershipRevisionWitness(id)).toBe(2);
    await expect(readMembershipFile('other', null)).resolves.toStrictEqual(next);
  });

  it('rechecks freshness after staging and leaves the old file and revision intact on refusal', async () => {
    const id = 'stale';
    const original = emptyMembership();
    await writeMembershipFile(id, original);
    const changed = vi.fn();
    const scope = { groupProjectId: id, active: true, check: vi.fn(), effects: new Set<string>(), membershipChanged: changed };
    const file = membershipPath(id);
    const entries = () => fs.readdirSync(path.dirname(file));
    const current = () => entries().every(name => name === path.basename(file));
    await expect(withGroupWriteScope(scope, () => writeMembershipFile(id, { ...original, autoJoin: true }, current)))
      .rejects.toBeInstanceOf(StaleAnswerError);
    expect(scope.effects).toEqual(new Set(['membership']));
    expect(changed).not.toHaveBeenCalled();
    expect(membershipRevisionWitness(id)).toBe(1);
    expect(entries()).toEqual([path.basename(file)]);
    await expect(readMembershipFile(id, null)).resolves.toStrictEqual(original);
  });
});
