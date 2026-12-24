import { describe, expect, it } from 'vitest';
import type { MembershipPatch, QueuedWrite, WriteOp } from '../../shared/group-project-network';
import { GROUP_KEPT_OFF_HERE_MESSAGE, type GroupProjectMembership } from '../../shared/group-project-types';
import {
  changesSwitches, forwardedMessageId, isPersonAuthor, mergedDefaults, ownDisabledTools, patchForMachine, refusalReason, sentTogether, turnedOff, writeLane, writeToolSwitch,
} from './group-project-write-rules';

const [HOST, ONE, TWO] = ['0a', '1b', '2c'].map((byte) => Array(16).fill(byte).join(':'));
const A = `a@${ONE}`, B = `b@${TWO}`;
const patch = (more: Partial<MembershipPatch> = {}): MembershipPatch =>
  ({ addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {}, ...more });
const members = (more: Partial<MembershipPatch>): WriteOp => ({ op: 'membership', patch: patch(more) });
const queued = (write: WriteOp, more: Partial<QueuedWrite> = {}): QueuedWrite =>
  ({ id: 'w1', groupProjectId: 'gp_1', queuedAt: '2026-06-01T00:00:00.000Z', author: { agentId: 'a1', label: 'Elk' }, write, ...more });
const post: WriteOp = { op: 'post', sender: 'Elk', topic: 'work', body: 'hi' };

describe('which switch a write comes under', () => {
  it.each<[WriteOp, string | null]>([
    [post, 'post_bulletin'],
    [{ op: 'deleteMessage', topic: 'work', messageId: 'm1' }, 'delete_messages'],
    [{ op: 'deleteTopic', topic: 'work' }, 'clear_topic'],
    [{ op: 'update', fields: { description: '' } }, 'set_project_info'],
    [{ op: 'update', fields: { instructions: 'x' } }, 'set_project_info'],
    [{ op: 'update', fields: { name: 'x' } }, null],
    [members({}), null],
  ])('%j', (write, tool) => { expect(writeToolSwitch(write)).toBe(tool); });

  it('says nothing for a kind it does not know, which the host refuses', () => {
    expect(writeToolSwitch({ op: 'later' } as never)).toBeUndefined();
  });

  it("reads a member's own tools under any spelling of its address", () => {
    const membership = { disabledTools: { [`a1@${HOST}`]: ['read_topic'], a1: ['post_bulletin'], [`a1@${TWO}`]: ['clear_topic'] } } as unknown as GroupProjectMembership;
    expect(ownDisabledTools(membership, 'a1', HOST).sort()).toEqual(['post_bulletin', 'read_topic']);
    expect(ownDisabledTools(membership, 'a2', HOST)).toEqual([]);
  });
});

describe('what a computer may change about members', () => {
  it('takes only what is about its own agents', () => {
    const entry = (address: string) => ({ address, kind: 'durable', addedAt: 1 }) as never;
    const current = { subscriptions: { [A]: ['old'], [B]: ['kept'] } } as unknown as GroupProjectMembership;
    const taken = patchForMachine(patch({
      addExplicit: [entry(A), entry(B)], removeExplicit: [A, B],
      addExcluded: [entry(A), entry(B)], removeExcluded: [A, B],
      set: { subscriptions: { [A]: ['new'], [B]: ['stolen'] }, autoJoin: true },
      memberTools: { [A]: { on: [], off: ['x'] }, [B]: { on: ['x'], off: [] } },
    }), ONE, current);
    expect(taken).toEqual({
      addExplicit: [entry(A)], removeExplicit: [A], addExcluded: [entry(A)], removeExcluded: [A],
      set: { subscriptions: { [A]: ['new'], [B]: ['kept'] } },
      memberTools: { [A]: { on: [], off: ['x'] } },
    });
  });

  it('drops an entry of its own that it no longer sends', () => {
    const current = { subscriptions: { [A]: ['old'], [B]: ['kept'] } } as unknown as GroupProjectMembership;
    expect(patchForMachine(patch({ set: { subscriptions: {} } }), ONE, current).set).toEqual({ subscriptions: { [B]: ['kept'] } });
  });
});

describe('default tools', () => {
  const metadata = { defaultDisabledTools: ['clear_topic', 'delete_messages'], defaultDisabledToolsVersion: 2 };

  it('merges changes to single tools into the defaults the host has', () => {
    const merged = mergedDefaults(metadata, { name: 'x', defaultTools: { on: ['clear_topic'], off: ['post_bulletin'] } });
    expect(merged.name).toBe('x');
    expect(merged).not.toHaveProperty('defaultTools');
    expect([...merged.metadata!.defaultDisabledTools as string[]].sort()).toEqual(['delete_messages', 'post_bulletin']);
  });

  it('refuses a whole list that would turn one back on', () => {
    expect(() => mergedDefaults(metadata, { metadata: { ...metadata, defaultDisabledTools: ['clear_topic'] } })).toThrow('turn default tools back on');
  });
});

describe('what a refusal says', () => {
  const off = members({ memberTools: { [A]: { on: [], off: ['post_bulletin'] } } });

  it('adds, once, that the tools stay off here', () => {
    const said = refusalReason(off, 'No.');
    expect(said).toBe(`No. ${GROUP_KEPT_OFF_HERE_MESSAGE}`);
    expect(refusalReason(off, said)).toBe(said);
  });

  it('adds nothing to a change that turned nothing off', () => {
    expect(refusalReason(members({ memberTools: { [A]: { on: ['post_bulletin'], off: [] } } }), 'No.')).toBe('No.');
    expect(refusalReason(post, 'No.')).toBe('No.');
  });

  it('knows an older whole list as a change of switches too', () => {
    const older = members({ set: { disabledTools: { [A]: ['post_bulletin'] } } });
    expect(changesSwitches(older)).toBe(true);
    expect(refusalReason(older, 'No.')).toContain(GROUP_KEPT_OFF_HERE_MESSAGE);
    expect(changesSwitches(members({}))).toBe(false);
  });

  it('counts what was already off as left off', () => {
    expect(turnedOff({ on: [], off: ['a'], held: ['b'] })).toEqual(['a', 'b']);
    expect(turnedOff({ list: ['c'] })).toEqual(['c']);
  });
});

describe('sending', () => {
  it('names the message of a write the same way as ever, so one sent before an update is found after it', () => {
    expect(forwardedMessageId('aa', queued(post))).toBe('msg_1780272000000_a368a73b54ec');
    expect(forwardedMessageId('bb', queued(post))).not.toBe(forwardedMessageId('aa', queued(post)));
  });

  it('holds back only the same author in the same group', () => {
    const lane = writeLane(queued(post));
    expect(writeLane(queued(post, { id: 'w2' }))).toBe(lane);
    expect(writeLane(queued(post, { groupProjectId: 'gp_2' }))).not.toBe(lane);
    expect(writeLane(queued(post, { author: { label: 'user' } }))).not.toBe(lane);
  });

  it('waits with a change that holds a tool off until the one turning it on is answered', () => {
    const on = queued(members({ memberTools: { [A]: { on: ['x'], off: [] } } }));
    const held = (address: string) => queued(members({ memberTools: { [address]: { on: [], off: [], held: ['x'] } } }));
    expect(sentTogether([on, queued(post), held(A), queued(post)])).toBe(2);
    expect(sentTogether([on, held(`b@${ONE}`)])).toBe(2);
    expect(sentTogether([held(A), on])).toBe(2);
  });

  it('knows the person from an agent that calls itself user', () => {
    expect(isPersonAuthor({ label: 'user' })).toBe(true);
    expect(isPersonAuthor({ label: 'user', agentId: 'a1' })).toBe(false);
    expect(isPersonAuthor({ label: 'Elk' })).toBe(false);
  });
});
