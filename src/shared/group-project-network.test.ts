import { describe, expect, it } from 'vitest';
import {
  GROUP_PROJECT_DEFAULT_TOOLS_VERSION,
  GROUP_PROJECT_MEMBER_TOOLS_VERSION,
  GROUP_PROJECT_NAME_MAX,
  GROUP_REMOTE_CREATE_V1_CAPABILITIES,
  GroupProjectNetworkError,
  applyMemberToolChange,
  applyMembershipPatch,
  changesDefaultTools,
  defaultMemberToolsOff,
  isEmptyPatch,
  membershipPatch,
  perToolDefaults,
  qualifyQueuedPatch,
  readChangedNotice,
  readRemoteCreateAnswer,
  readRemoteCreateRequest,
  readSyncRequest,
  readSyncResponse,
  readWriteRequest,
  readWriteResponse,
  removesDefaultTools,
  removesMemberTools,
  savedDefaultToolsOff,
  shownReason,
  supportsDefaultTools,
  supportsMemberTools,
  supportsRemoteCreate,
} from './group-project-network';
import type { GroupProjectMembership } from './group-project-types';

const HOST = Array.from({ length: 32 }, () => 'aa').join(':');
const OTHER = Array.from({ length: 32 }, () => 'bb').join(':');
const VALID_INCARNATION = '0123456789abcdef0123456789abcdef';

function snapshot(machine: string) {
  return {
    record: { id: 'gp_1', name: 'Launch', description: '', instructions: '', createdAt: 'x', metadata: {}, scope: { level: 'app', reach: 'network' }, host: { machine } },
    seq: 3,
    membership: { version: 1, autoJoin: false, explicit: [], excluded: [] },
    board: { messages: [{ id: 'm1', sender: 's', topic: 'work', body: 'b', timestamp: 't', seq: 3 }], ids: { work: ['m1'] }, protectedTopics: [], inboxOwners: {} },
  };
}

function wrapWrite(w: unknown, extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    writes: [{ id: 'w1', groupProjectId: 'gp_1', queuedAt: 't', author: { label: 'a' }, write: w, ...extra }],
  };
}

describe('group project network protocol (#3363)', () => {
  it('accepts a host speaking for its own group projects only', () => {
    const res = readSyncResponse({ v: 1, projects: [snapshot(HOST)], unchanged: [], tombstones: [] }, HOST);
    expect(res.v).toBe(1);
    expect(res.projects).toHaveLength(1);
    expect(res.projects[0]).not.toHaveProperty('boardIncarnation');
    expect(() => readSyncResponse({ v: 1, projects: [snapshot(OTHER)], unchanged: [], tombstones: [] }, HOST)).toThrow('snapshot host');
  });

  it('refuses a copy of a group project that is not shared with the network', () => {
    const local = snapshot(HOST);
    local.record.scope = { level: 'app', reach: 'local' };
    expect(() => readSyncResponse({ v: 1, projects: [local], unchanged: [], tombstones: [] }, HOST)).toThrow(GroupProjectNetworkError);
  });

  it('marks tombstones as the answering host\'s, preserves deleting state, and drops malformed or unsafe entries', () => {
    const response = readSyncResponse({
      v: 1,
      projects: [],
      unchanged: ['../x', 42, 'gp_2'],
      tombstones: [
        { groupProjectId: 'gp_9', seq: 4, deletedAt: 't', host: { machine: OTHER } },
        { groupProjectId: 'gp_10', seq: 5, deletedAt: 't2', state: 'deleting', host: { machine: OTHER } },
        null,
        { groupProjectId: '../bad', seq: 1, deletedAt: 't' },
        { groupProjectId: 123, seq: 1, deletedAt: 't' },
        { groupProjectId: 'gp_11', seq: 1.5, deletedAt: 't' },
        { groupProjectId: 'gp_12', seq: 1, deletedAt: 99 },
      ],
    }, HOST);
    expect(response.unchanged).toEqual(['gp_2']);
    expect(response.tombstones).toEqual([
      { groupProjectId: 'gp_9', host: { machine: HOST }, seq: 4, deletedAt: 't', state: 'deleted' },
      { groupProjectId: 'gp_10', host: { machine: HOST }, seq: 5, deletedAt: 't2', state: 'deleting' },
    ]);
  });

  it('validates sync response envelope, snapshots, board incarnation, messages, and board maps', () => {
    for (const bad of [
      null,
      { v: 2, projects: [], unchanged: [], tombstones: [] },
      { v: 1, projects: {}, unchanged: [], tombstones: [] },
      { v: 1, projects: [], unchanged: 'gp_1', tombstones: [] },
      { v: 1, projects: [], unchanged: [], tombstones: null },
    ]) {
      expect(() => readSyncResponse(bad, HOST)).toThrow('Invalid group project network sync response.');
    }

    const withIncarnation = { ...snapshot(HOST), boardIncarnation: VALID_INCARNATION };
    withIncarnation.board.protectedTopics = ['work', 123 as unknown as string];
    withIncarnation.board.inboxOwners = { 'inbox-a': 'agent-1' };
    withIncarnation.board.messages = [
      { id: 'm1', sender: 's', topic: 'work', body: 'b', timestamp: 't', seq: 3, housekeeping: false, senderAddress: `a@${HOST}` } as never,
      { id: 'm2', sender: 's', topic: 'work', body: 'b2', timestamp: 't', housekeeping: true } as never,
    ];
    const parsed = readSyncResponse({ v: 1, projects: [withIncarnation], unchanged: [], tombstones: [] }, HOST);
    expect(parsed.projects[0].boardIncarnation).toBe(VALID_INCARNATION);
    expect(parsed.projects[0].board.protectedTopics).toEqual(['work']);
    expect(parsed.projects[0].board.inboxOwners).toEqual({ 'inbox-a': 'agent-1' });
    expect(parsed.projects[0].board.messages[0]).toEqual({
      id: 'm1', sender: 's', topic: 'work', body: 'b', timestamp: 't', seq: 3, housekeeping: false, senderAddress: `a@${HOST}`,
    });
    expect(parsed.projects[0].board.messages[1]).toEqual({
      id: 'm2', sender: 's', topic: 'work', body: 'b2', timestamp: 't', housekeeping: true,
    });
    expect(parsed.projects[0].board.messages[1]).not.toHaveProperty('seq');
    expect(parsed.projects[0].board.messages[1]).not.toHaveProperty('senderAddress');
    expect(parsed.projects[0].board.messages[1]).not.toHaveProperty('urgent');

    // Malformed snapshots
    const badSnapshots: unknown[] = [
      null,
      { ...snapshot(HOST), seq: 1.5 },
      { ...snapshot(HOST), record: null },
      { ...snapshot(HOST), membership: null },
      { ...snapshot(HOST), board: null },
      { ...snapshot(HOST), boardIncarnation: 'not-hex' },
      { ...snapshot(HOST), record: { ...snapshot(HOST).record, id: 123 } },
      { ...snapshot(HOST), record: { ...snapshot(HOST).record, id: '../bad' } },
      { ...snapshot(HOST), record: { ...snapshot(HOST).record, name: 123 } },
      { ...snapshot(HOST), record: { ...snapshot(HOST).record, metadata: null } },
      { ...snapshot(HOST), record: { ...snapshot(HOST).record, scope: null } },
      { ...snapshot(HOST), record: { ...snapshot(HOST).record, host: null } },
      { ...snapshot(HOST), board: { ...snapshot(HOST).board, messages: null } },
      { ...snapshot(HOST), board: { ...snapshot(HOST).board, ids: null } },
      { ...snapshot(HOST), board: { ...snapshot(HOST).board, protectedTopics: null } },
      { ...snapshot(HOST), board: { ...snapshot(HOST).board, inboxOwners: null } },
      { ...snapshot(HOST), board: { ...snapshot(HOST).board, ids: { work: 'not-array' } } },
      { ...snapshot(HOST), board: { ...snapshot(HOST).board, ids: { work: ['m1', 2] } } },
      { ...snapshot(HOST), board: { ...snapshot(HOST).board, inboxOwners: { ch: 42 } } },
    ];
    for (const badSnap of badSnapshots) {
      expect(() => readSyncResponse({ v: 1, projects: [badSnap], unchanged: [], tombstones: [] }, HOST)).toThrow(GroupProjectNetworkError);
    }

    // Malformed messages inside snapshot
    const badMessages: unknown[] = [
      null,
      { id: '', sender: 's', topic: 'work', body: 'b', timestamp: 't' },
      { id: 'm1', sender: 1, topic: 'work', body: 'b', timestamp: 't' },
      { id: 'm1', sender: 's', topic: 1, body: 'b', timestamp: 't' },
      { id: 'm1', sender: 's', topic: 'work', body: 1, timestamp: 't' },
      { id: 'm1', sender: 's', topic: 'work', body: 'b', timestamp: 1 },
      { id: 'm1', sender: 's', topic: 'work', body: 'b', timestamp: 't', seq: 1.2 },
    ];
    for (const badMsg of badMessages) {
      const snap = snapshot(HOST);
      snap.board.messages = [badMsg as never];
      expect(() => readSyncResponse({ v: 1, projects: [snap], unchanged: [], tombstones: [] }, HOST)).toThrow('message');
    }
  });

  it('validates sync requests and enforces safe ids and non-negative integer sequence numbers', () => {
    const id128 = 'a'.repeat(128);
    expect(readSyncRequest({ v: 1, known: { gp_1: 0, [id128]: 42 } })).toEqual({ v: 1, known: { gp_1: 0, [id128]: 42 } });
    for (const bad of [
      null,
      { v: 2, known: {} },
      { v: 1, known: null },
      { v: 1, known: { '../x': 0 } },
      { v: 1, known: { ['a'.repeat(129)]: 0 } },
      { v: 1, known: { gp_1: -1 } },
      { v: 1, known: { gp_1: 1.5 } },
      { v: 1, known: { gp_1: '0' } },
    ]) {
      expect(() => readSyncRequest(bad)).toThrow('sync request');
    }
  });

  it('validates every write operation, envelope, author, and batch size limit', () => {
    const res = readWriteRequest(wrapWrite({ op: 'post', sender: 's', topic: 'work', body: 'b', housekeeping: true, urgent: false }));
    expect(res.v).toBe(1);
    expect(res.writes[0].write).toEqual({ op: 'post', sender: 's', topic: 'work', body: 'b' });
    expect(res.writes[0].author).toEqual({ label: 'a' });
    expect(res.writes[0].author).not.toHaveProperty('agentId');

    const withAgent = readWriteRequest(wrapWrite({ op: 'ensureChannels' }, { author: { label: 'bot', agentId: 'ag_1' } }));
    expect(withAgent.writes[0].author).toEqual({ label: 'bot', agentId: 'ag_1' });

    // All valid write ops
    expect(readWriteRequest(wrapWrite({ op: 'deleteMessage', topic: 'work', messageId: 'm1' })).writes[0].write).toEqual({ op: 'deleteMessage', topic: 'work', messageId: 'm1' });
    expect(readWriteRequest(wrapWrite({ op: 'deleteTopic', topic: 'work' })).writes[0].write).toEqual({ op: 'deleteTopic', topic: 'work' });
    expect(readWriteRequest(wrapWrite({ op: 'setTopicProtected', topic: 'work', isProtected: true })).writes[0].write).toEqual({ op: 'setTopicProtected', topic: 'work', isProtected: true });
    expect(readWriteRequest(wrapWrite({ op: 'ensureInbox', agentName: 'alice', address: `a@${OTHER}` })).writes[0].write).toEqual({ op: 'ensureInbox', agentName: 'alice', address: `a@${OTHER}` });

    // update strips local-only defaultToolsOn and preserves valid defaultTools
    const updated = readWriteRequest(wrapWrite({
      op: 'update',
      fields: {
        name: 'Team',
        description: 'Desc',
        instructions: 'Rules',
        metadata: { k: 1 },
        defaultToolsOn: ['wake_agent'],
        defaultTools: { off: ['clear_topic'], on: ['wake_agent'] },
      },
    })).writes[0].write;
    expect(updated).toEqual({
      op: 'update',
      fields: {
        name: 'Team',
        description: 'Desc',
        instructions: 'Rules',
        metadata: { k: 1 },
        defaultTools: { off: ['clear_topic'], on: ['wake_agent'] },
      },
    });
    const plainUpdate = readWriteRequest(wrapWrite({ op: 'update', fields: { name: 'OnlyName' } })).writes[0].write;
    expect(plainUpdate).toEqual({ op: 'update', fields: { name: 'OnlyName' } });

    // Exact 100 writes accepted, 101 rejected
    const oneWrite = wrapWrite({ op: 'ensureChannels' }).writes[0];
    expect(readWriteRequest({ v: 1, writes: Array.from({ length: 100 }, () => oneWrite) }).writes).toHaveLength(100);
    expect(() => readWriteRequest({ v: 1, writes: Array.from({ length: 101 }, () => oneWrite) })).toThrow('write request');

    // Envelope & wrapper validation
    for (const bad of [
      null,
      { v: 2, writes: [] },
      { v: 1, writes: 'not-array' },
      { v: 1, writes: [null] },
      wrapWrite({ op: 'ensureChannels' }, { id: 123 }),
      wrapWrite({ op: 'ensureChannels' }, { groupProjectId: 123 }),
      wrapWrite({ op: 'ensureChannels' }, { groupProjectId: '../bad' }),
      wrapWrite({ op: 'ensureChannels' }, { queuedAt: 123 }),
      wrapWrite({ op: 'ensureChannels' }, { author: null }),
      wrapWrite({ op: 'ensureChannels' }, { author: { label: 123 } }),
      wrapWrite({ op: 'ensureChannels' }, { author: { label: 'a', agentId: 123 } }),
    ]) {
      expect(() => readWriteRequest(bad)).toThrow('write request');
    }

    // Invalid ops
    for (const badOp of [
      null,
      { op: 123 },
      { op: 'rm -rf' },
      { op: 'post', sender: 1, topic: 'work', body: 'b' },
      { op: 'post', sender: 's', topic: 1, body: 'b' },
      { op: 'post', sender: 's', topic: 'work' },
      { op: 'post', sender: 's', topic: 'work', body: 'b', urgent: 'yes' },
      { op: 'deleteMessage', topic: 1, messageId: 'm1' },
      { op: 'deleteMessage', topic: 'work', messageId: 1 },
      { op: 'deleteTopic', topic: 1 },
      { op: 'setTopicProtected', topic: 1, isProtected: true },
      { op: 'setTopicProtected', topic: 'work', isProtected: 'true' },
      { op: 'update', fields: null },
      { op: 'update', fields: { name: 1 } },
      { op: 'update', fields: { description: 1 } },
      { op: 'update', fields: { instructions: 1 } },
      { op: 'update', fields: { metadata: 'bad' } },
      { op: 'update', fields: { defaultTools: null } },
      { op: 'update', fields: { defaultTools: { off: 'x', on: [] } } },
      { op: 'update', fields: { defaultTools: { off: [], on: 'x' } } },
      { op: 'update', fields: { defaultTools: { off: ['a', 1], on: [] } } },
      { op: 'update', fields: { defaultTools: { off: [], on: ['a', 1] } } },
      { op: 'ensureInbox', agentName: 1, address: 'a' },
      { op: 'ensureInbox', agentName: 'alice', address: 1 },
    ]) {
      expect(() => readWriteRequest(wrapWrite(badOp))).toThrow('write');
    }
  });

  it('validates membership patches, set fields, and memberTools including held-tool sanitization and limits', () => {
    const validPatch = {
      addExplicit: [{ address: 'a', kind: 'durable', addedAt: 't' }],
      removeExplicit: ['old'],
      addExcluded: [{ address: 'ex', excludedAt: 't' }],
      removeExcluded: ['oldEx'],
      set: { autoJoin: true, subscriptions: null, disabledTools: { a: ['wake_agent'] }, autoJoinOffer: 'accepted' },
      memberTools: {
        a: { off: ['wake_agent'], on: ['sleep_agent'], held: ['clear_topic', 'unknown_tool', 'clear_topic'] },
      },
    };
    const parsed = readWriteRequest(wrapWrite({ op: 'membership', patch: validPatch })).writes[0].write;
    expect(parsed).toEqual({
      op: 'membership',
      patch: {
        ...validPatch,
        memberTools: { a: { off: ['wake_agent'], on: ['sleep_agent'], held: ['clear_topic'] } },
      },
    });

    // Patch without memberTools omits property; held at exact 100 entries passes
    const noTools = readWriteRequest(wrapWrite({
      op: 'membership',
      patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: { subscriptions: { a: { add: ['x'] } }, disabledTools: null } },
    })).writes[0].write;
    expect(noTools.op === 'membership' && noTools.patch).not.toHaveProperty('memberTools');

    const maxHeld = Array.from({ length: 100 }, () => 'wake_agent');
    const maxHeldRes = readWriteRequest(wrapWrite({
      op: 'membership',
      patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {}, memberTools: { a: { off: [], on: [], held: maxHeld } } },
    })).writes[0].write;
    expect(maxHeldRes.op === 'membership' && maxHeldRes.patch.memberTools?.a.held).toEqual(['wake_agent']);

    const basePatch = { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {} };
    const badPatches: unknown[] = [
      null,
      { ...basePatch, addExplicit: null },
      { ...basePatch, removeExplicit: null },
      { ...basePatch, addExcluded: null },
      { ...basePatch, removeExcluded: null },
      { ...basePatch, set: null },
      { ...basePatch, removeExplicit: ['ok', 1] },
      { ...basePatch, removeExcluded: ['ok', 1] },
      { ...basePatch, addExplicit: [null] },
      { ...basePatch, addExplicit: [{ address: '', kind: 'durable', addedAt: 't' }] },
      { ...basePatch, addExplicit: [{ address: 1, kind: 'durable', addedAt: 't' }] },
      { ...basePatch, addExplicit: [{ address: 'a', kind: 'durable', addedAt: 1 }] },
      { ...basePatch, addExplicit: [{ address: 'a', kind: 'unknown', addedAt: 't' }] },
      { ...basePatch, addExcluded: [{ address: '', excludedAt: 't' }] },
      { ...basePatch, addExcluded: [{ address: 'a', excludedAt: 1 }] },
      { ...basePatch, set: { explicit: [] } },
      { ...basePatch, set: { autoJoin: 'yes' } },
      { ...basePatch, set: { subscriptions: 'bad' } },
      { ...basePatch, set: { disabledTools: 'bad' } },
      { ...basePatch, memberTools: null },
      { ...basePatch, memberTools: { '': { off: [], on: [] } } },
      { ...basePatch, memberTools: { a: null } },
      { ...basePatch, memberTools: { a: { off: [], on: [], held: 'not-array' } } },
      { ...basePatch, memberTools: { a: { off: [], on: [], held: ['wake_agent', 1] } } },
      { ...basePatch, memberTools: { a: { off: [], on: [], held: Array.from({ length: 101 }, () => 'wake_agent') } } },
    ];
    for (const patch of badPatches) {
      expect(() => readWriteRequest(wrapWrite({ op: 'membership', patch }))).toThrow('membership patch');
    }
  });

  it('validates write responses and sanitizes refusal reasons', () => {
    const parsed = readWriteResponse({
      v: 1,
      results: [
        { id: 'w1', status: 'applied', seq: 5 },
        { id: 'w2', status: 'applied', seq: 6, result: { ok: true } },
        { id: 'w3', status: 'needs_approval', requestId: 'req_1', expiresAt: '2026-01-01T00:00:00Z' },
        { id: 'w4', status: 'refused', reason: 'cannot read /etc/passwd\u202E\nnow' },
      ],
    });
    expect(parsed).toEqual({
      v: 1,
      results: [
        { id: 'w1', status: 'applied', seq: 5 },
        { id: 'w2', status: 'applied', seq: 6, result: { ok: true } },
        { id: 'w3', status: 'needs_approval', requestId: 'req_1', expiresAt: '2026-01-01T00:00:00Z' },
        { id: 'w4', status: 'refused', reason: 'cannot read (a file) now' },
      ],
    });
    expect(parsed.results[0]).not.toHaveProperty('result');

    for (const bad of [
      null,
      { v: 2, results: [] },
      { v: 1, results: 'bad' },
      { v: 1, results: [null] },
      { v: 1, results: [{ id: 1, status: 'applied', seq: 1 }] },
      { v: 1, results: [{ id: 'w1', status: 'applied', seq: 1.5 }] },
      { v: 1, results: [{ id: 'w1', status: 'needs_approval', requestId: 1, expiresAt: 't' }] },
      { v: 1, results: [{ id: 'w1', status: 'needs_approval', requestId: 'r', expiresAt: 1 }] },
      { v: 1, results: [{ id: 'w1', status: 'refused', reason: 123 }] },
      { v: 1, results: [{ id: 'w1', status: 'unknown' }] },
    ]) {
      expect(() => readWriteResponse(bad)).toThrow('write response');
    }
  });

  it('validates changed notices, filters unsafe ids, and caps at 1000', () => {
    const ids = Array.from({ length: 1001 }, (_, i) => `gp_${i}`);
    const parsed = readChangedNotice({ v: 1, ids: ['../bad', 99, ...ids] });
    expect(parsed.v).toBe(1);
    expect(parsed.ids).toHaveLength(1000);
    expect(parsed.ids[0]).toBe('gp_0');
    expect(parsed.ids[999]).toBe('gp_999');

    for (const bad of [null, { v: 2, ids: [] }, { v: 1, ids: 'gp_1' }]) {
      expect(() => readChangedNotice(bad)).toThrow('changed notice');
    }
  });

  it('turns one membership into another with a patch the host applies to its own current record', () => {
    const base: GroupProjectMembership = {
      version: 1,
      autoJoin: true,
      explicit: [
        { address: 'a', kind: 'durable', addedAt: 't' },
        { address: 'keep', kind: 'helper', addedAt: 't' },
      ],
      excluded: [{ address: 'old_ex', excludedAt: 't' }],
      autoJoinOffer: 'pending',
    };
    const next: GroupProjectMembership = {
      version: 1,
      autoJoin: true,
      explicit: [
        { address: 'a', kind: 'durable', addedAt: 't' },
        { address: `b@${OTHER}`, kind: 'durable', addedAt: 't' },
      ],
      excluded: [{ address: 'c', excludedAt: 't' }],
    };
    const patch = membershipPatch(base, next);
    expect(isEmptyPatch(patch)).toBe(false);
    expect(isEmptyPatch(membershipPatch(base, base))).toBe(true);
    expect(patch.set).toEqual({ autoJoinOffer: null });

    // The host's record changed meanwhile: the patch keeps that change, deduplicates additions, deletes null keys, and applies memberTools.
    const hostNow: GroupProjectMembership = {
      ...base,
      explicit: [...base.explicit, { address: 'd', kind: 'helper', addedAt: 't' }],
      disabledTools: { d: ['wake_agent'] },
    };
    const withTools = {
      ...patch,
      addExplicit: [...patch.addExplicit, { address: 'd', kind: 'helper' as const, addedAt: 'dup' }],
      addExcluded: [...patch.addExcluded, { address: 'c', excludedAt: 'dup' }],
      memberTools: {
        d: { off: ['clear_topic'], on: ['wake_agent'] },
        newMember: { off: ['sleep_agent'], on: [], held: ['delete_messages'] },
      },
    };
    const applied = applyMembershipPatch(hostNow, withTools, ['set_project_info']);
    expect(applied.explicit.map((e) => e.address)).toEqual(['a', 'd', `b@${OTHER}`]);
    expect(applied.excluded.map((e) => e.address)).toEqual(['c']);
    expect(applied).not.toHaveProperty('autoJoinOffer');
    expect(applied.disabledTools).toEqual({
      d: ['clear_topic'],
      newMember: ['set_project_info', 'delete_messages', 'sleep_agent'],
    });
  });

  it('detects emptiness across every membership patch field', () => {
    const empty = { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {} };
    expect(isEmptyPatch(empty)).toBe(true);
    expect(isEmptyPatch({ ...empty, memberTools: {} })).toBe(true);
    expect(isEmptyPatch({ ...empty, addExplicit: [{ address: 'a', kind: 'durable', addedAt: 't' }] })).toBe(false);
    expect(isEmptyPatch({ ...empty, removeExplicit: ['a'] })).toBe(false);
    expect(isEmptyPatch({ ...empty, addExcluded: [{ address: 'a', excludedAt: 't' }] })).toBe(false);
    expect(isEmptyPatch({ ...empty, removeExcluded: ['a'] })).toBe(false);
    expect(isEmptyPatch({ ...empty, set: { autoJoin: false } })).toBe(false);
    expect(isEmptyPatch({ ...empty, memberTools: { a: { off: [], on: [] } } })).toBe(false);
  });
});

describe('member and default tool helpers', () => {
  it('reads defaultMemberToolsOff only when metadata holds a string array', () => {
    const list = ['wake_agent', 'sleep_agent'];
    const result = defaultMemberToolsOff({ defaultDisabledTools: list });
    expect(result).toEqual(list);
    expect(result).not.toBe(list);
    expect(defaultMemberToolsOff(undefined)).toEqual([]);
    expect(defaultMemberToolsOff({ defaultDisabledTools: 'wake_agent' })).toEqual([]);
    expect(defaultMemberToolsOff({ defaultDisabledTools: ['wake_agent', 42] })).toEqual([]);
  });

  it('detects whether a membership transition turns any member tool back on', () => {
    const base: GroupProjectMembership = { version: 1, autoJoin: false, explicit: [], excluded: [] };
    expect(removesMemberTools(base, base, ['wake_agent'])).toBe(false);

    // Turning a tool off (narrowing) does not remove disabled tools
    expect(removesMemberTools(
      { ...base, disabledTools: { a: ['wake_agent'] } },
      { ...base, disabledTools: { a: ['wake_agent', 'sleep_agent'] } },
      ['wake_agent'],
    )).toBe(false);

    // Turning one of multiple tools back on for one of multiple members returns true
    expect(removesMemberTools(
      { ...base, disabledTools: { a: ['wake_agent', 'sleep_agent'], b: ['wake_agent'] } },
      { ...base, disabledTools: { a: ['wake_agent'], b: ['wake_agent'] } },
      [],
    )).toBe(true);

    // Member absent from `from` inherits `defaultTools`: removing a default in `to` returns true
    expect(removesMemberTools(
      base,
      { ...base, disabledTools: { a: [] } },
      ['wake_agent'],
    )).toBe(true);

    // Member absent from `to` falls back to `defaultTools`: dropping an extra disabled tool returns true
    expect(removesMemberTools(
      { ...base, disabledTools: { a: ['wake_agent', 'clear_topic'] } },
      base,
      ['wake_agent'],
    )).toBe(true);
  });

  it('applies member tool changes by unioning current, held, and off, then subtracting on', () => {
    expect(applyMemberToolChange(['a', 'b'], { off: ['c', 'a'], on: ['b'], held: ['d', 'b'] })).toEqual(['a', 'd', 'c']);
    expect(applyMemberToolChange(['a'], { off: ['b'], on: [] })).toEqual(['a', 'b']);
  });

  it('evaluates savedDefaultToolsOff, changesDefaultTools, removesDefaultTools, and perToolDefaults', () => {
    expect(savedDefaultToolsOff(undefined)).toEqual([]);
    expect(savedDefaultToolsOff({ defaultDisabledTools: 'not-array' })).toEqual([]);
    expect(savedDefaultToolsOff({ defaultDisabledTools: ['wake_agent'], defaultDisabledToolsVersion: 2 })).toEqual(['wake_agent']);
    // Legacy version without version=2 appends sleep_agent
    expect(savedDefaultToolsOff({ defaultDisabledTools: ['wake_agent'] })).toEqual(['wake_agent', 'sleep_agent']);

    expect(changesDefaultTools({})).toBe(false);
    expect(changesDefaultTools({ metadata: { other: 1 } })).toBe(false);
    expect(changesDefaultTools({ defaultTools: { off: [], on: [] } })).toBe(true);
    expect(changesDefaultTools({ metadata: { defaultDisabledTools: [] } })).toBe(true);
    expect(changesDefaultTools({ metadata: { defaultDisabledToolsVersion: 2 } })).toBe(true);

    const prevMeta = { defaultDisabledTools: ['wake_agent', 'sleep_agent'], defaultDisabledToolsVersion: 2 };
    expect(removesDefaultTools(prevMeta, { metadata: { defaultDisabledTools: ['wake_agent'], defaultDisabledToolsVersion: 2 } })).toBe(true);
    expect(removesDefaultTools(prevMeta, { metadata: { defaultDisabledTools: ['wake_agent', 'sleep_agent', 'clear_topic'], defaultDisabledToolsVersion: 2 } })).toBe(false);

    // perToolDefaults leaves already per-tool or non-default-tool updates untouched
    const alreadyPerTool = { name: 'X', defaultTools: { off: ['wake_agent'], on: [] } };
    expect(perToolDefaults(prevMeta, alreadyPerTool, ['sleep_agent'])).toBe(alreadyPerTool);
    const unrelated = { name: 'X', metadata: { foo: 'bar' } };
    expect(perToolDefaults(prevMeta, unrelated, ['sleep_agent'])).toBe(unrelated);

    // Converts whole-list metadata update into defaultTools, stripping default keys and omitting empty metadata
    const stripped = perToolDefaults(
      prevMeta,
      { name: 'Renamed', metadata: { defaultDisabledTools: ['wake_agent'], defaultDisabledToolsVersion: 2 } },
      ['sleep_agent', 'wake_agent', 'sleep_agent'],
    );
    expect(stripped).toEqual({
      name: 'Renamed',
      defaultTools: { off: ['wake_agent'], on: ['sleep_agent'] },
    });
    expect(stripped).not.toHaveProperty('metadata');

    // Keeps unrelated metadata keys when present
    const kept = perToolDefaults(
      prevMeta,
      { metadata: { defaultDisabledTools: ['wake_agent'], defaultDisabledToolsVersion: 2, custom: 'keep' } },
      ['sleep_agent'],
    );
    expect(kept).toEqual({
      metadata: { custom: 'keep' },
      defaultTools: { off: ['wake_agent'], on: ['sleep_agent'] },
    });
  });
});

describe('a queued patch from before entries were keyed by address (#3516)', () => {
  const empty = { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [] };
  const held = { version: 1, autoJoin: false, explicit: [], excluded: [], disabledTools: { lead: ['a'] } } as unknown as GroupProjectMembership;

  it('rekeys this computer\'s bare ids to id@<self>, keeps the host\'s entries, and returns what it can\'t attribute', () => {
    const patch = {
      ...empty,
      set: { disabledTools: { lead: ['a'], builder: ['b'], ghost: ['c'] }, subscriptions: { builder: { add: ['x'], remove: [] } } },
      memberTools: { lead: { off: ['a'], on: [] }, builder: { off: ['b'], on: [] }, phantom: { off: ['c'], on: [] } },
    };
    const out = qualifyQueuedPatch(patch, OTHER, held, (id) => id === 'builder');
    // 'lead' is held by the host's record and not ours; 'builder' is ours; 'ghost'/'phantom' are neither.
    expect(out.patch.set).toEqual({
      disabledTools: { lead: ['a'], [`builder@${OTHER}`]: ['b'] },
      subscriptions: { [`builder@${OTHER}`]: { add: ['x'], remove: [] } },
    });
    expect(out.patch.memberTools).toEqual({
      lead: { off: ['a'], on: [] },
      [`builder@${OTHER}`]: { off: ['b'], on: [] },
    });
    expect(out.unattributed).toEqual(['ghost', 'phantom']);
  });

  it('leaves qualified keys and patches without these maps alone', () => {
    const patch = { ...empty, set: { disabledTools: { [`builder@${OTHER}`]: ['b'] }, autoJoin: true } };
    const noMaps: GroupProjectMembership = { version: 1, autoJoin: false, explicit: [], excluded: [] };
    const out = qualifyQueuedPatch(patch, OTHER, noMaps, () => true);
    expect(out).toEqual({ patch, unattributed: [] });
    expect(out.patch).not.toHaveProperty('memberTools');
  });
});

describe('host capability version checks', () => {
  it('exposes the frozen v1 capability literal matching current versions', () => {
    expect(GROUP_REMOTE_CREATE_V1_CAPABILITIES).toEqual({ v: 1, remoteCreate: 1, memberTools: 2, defaultTools: 1 });
    expect(GROUP_PROJECT_MEMBER_TOOLS_VERSION).toBe(2);
    expect(GROUP_PROJECT_DEFAULT_TOOLS_VERSION).toBe(1);
    expect(GROUP_PROJECT_NAME_MAX).toBe(100);
    expect(supportsRemoteCreate(GROUP_REMOTE_CREATE_V1_CAPABILITIES)).toBe(true);
    expect(supportsMemberTools(GROUP_REMOTE_CREATE_V1_CAPABILITIES)).toBe(true);
    expect(supportsDefaultTools(GROUP_REMOTE_CREATE_V1_CAPABILITIES)).toBe(true);
  });

  it.each([
    ['says version 1', '{"v":1,"memberTools":1}', false],
    ['leaves it out', '{"v":1,"remoteCreate":1}', false],
    ['says version 2', '{"v":1,"memberTools":2}', true],
    ['says version 3', '{"v":1,"memberTools":3}', true],
    ['uses wrong envelope v', '{"v":2,"memberTools":2}', false],
    ['uses non-integer version', '{"v":1,"memberTools":2.5}', false],
  ])('reads a memberTools capability answer that %s', (_name, body, takes) => {
    expect(supportsMemberTools(JSON.parse(body))).toBe(takes);
  });

  it.each([
    ['says version 0', { v: 1, defaultTools: 0 }, false],
    ['says version 1', { v: 1, defaultTools: 1 }, true],
    ['says version 2', { v: 1, defaultTools: 2 }, true],
    ['leaves it out', { v: 1 }, false],
    ['uses wrong envelope v', { v: 2, defaultTools: 1 }, false],
    ['is null', null, false],
  ])('reads a defaultTools capability answer that %s', (_name, body, takes) => {
    expect(supportsDefaultTools(body)).toBe(takes);
  });
});

describe('a refusal’s text as shown', () => {
  const LONE_SURROGATE = /\p{Cs}/u;

  it('drops direction controls and characters with no width', () => {
    const controls = [0x061C, 0x200E, 0x200F, 0x202A, 0x202B, 0x202C, 0x202D, 0x202E, 0x2066, 0x2067, 0x2068, 0x2069, 0x180E, 0x200B, 0x200C, 0x200D, 0x2060, 0x2064, 0x206A, 0x206F, 0xFEFF];
    expect(shownReason(`no${String.fromCodePoint(...controls)}pe`)).toBe('nope');
  });

  it('keeps one line and redacts local file paths', () => {
    expect(shownReason('one\r\ntwo\u{2028}three\u{2029}four\u0085five\u0000six')).toBe('one two three four five six');
    expect(shownReason('/etc/passwd failed at ~/secret and C:\\Users\\me\\file and \\\\srv\\share')).toBe(
      '(a file) failed at (a file) and (a file) and (a file)',
    );
  });

  it('keeps combining marks and characters outside the first plane', () => {
    const text = 'é å \u{1F600} \u{20000}';
    expect(shownReason(text)).toBe(text);
  });

  it.each([
    ['a lone high surrogate', 'a\uD800b', 'a\uFFFDb'],
    ['a lone low surrogate', 'a\uDC00b', 'a\uFFFDb'],
    ['a pair the wrong way round', '\uDE00\uD83D', '\uFFFD\uFFFD'],
  ])('replaces %s', (_name, text, shown) => {
    expect(shownReason(text)).toBe(shown);
  });

  it('preserves exact 300-char text without ellipsis and truncates at 301', () => {
    const exact300 = 'a'.repeat(300);
    expect(shownReason(exact300)).toBe(exact300);
    expect(shownReason('a'.repeat(301))).toBe(`${'a'.repeat(299)}…`);
  });

  it('slices raw input at exactly 4000 code units before stripping controls', () => {
    // 3999 invisible chars + 'Z' -> 'Z' is at index 3999 (kept); 'Q' at index 4000 (dropped)
    expect(shownReason(`${'\u{200B}'.repeat(3999)}ZQ`)).toBe('Z');
  });

  it.each([
    ['a character outside the first plane', `${'x'.repeat(298)}\u{1F600}tail`, `${'x'.repeat(298)}…`],
    ['one that ends just inside', `${'x'.repeat(297)}\u{1F600}tail`, `${'x'.repeat(297)}\u{1F600}…`],
    ['a combining mark', `${'x'.repeat(298)}étail`, `${'x'.repeat(298)}e…`],
  ])('cuts long text between code points: %s', (_name, text, shown) => {
    expect(shownReason(text)).toBe(shown);
    expect(shownReason(text).length).toBeLessThanOrEqual(300);
  });

  it('leaves no half pair after cutting what it reads, and is the same when applied again', () => {
    // The 4000-unit read ends inside a pair, and the controls before it leave room to show the end.
    const text = `${'\u{200B}'.repeat(3999)}\u{1F600}`;
    expect(shownReason(text)).not.toMatch(LONE_SURROGATE);
    const long = shownReason('\u{1F600}'.repeat(400));
    expect(long).not.toMatch(LONE_SURROGATE);
    expect(shownReason(long)).toBe(long);
  });
});

describe('remote create on the wire (#3547)', () => {
  const request = { v: 1, requestId: 'rc_1', name: '  Launch  ', scope: { level: 'project', projectId: 'proj_a' }, membership: { autoJoin: true, includeLinkedComputers: false, excluded: ['a', 'a', 'b@x'] } };

  it('reads a request, trimming the name, dropping repeated exclusions, and enforcing exact size limits', () => {
    expect(readRemoteCreateRequest(request)).toEqual({ ...request, name: 'Launch', membership: { ...request.membership, excluded: ['a', 'b@x'] } });
    expect(readRemoteCreateRequest({ ...request, scope: { level: 'app', projectId: 'ignored' } }).scope).toEqual({ level: 'app' });

    // Exact upper boundaries accepted: name=100, author.address=500, excluded count=500, excluded item=300
    const maxReq = {
      ...request,
      name: 'n'.repeat(100),
      author: { kind: 'agent', address: 'a'.repeat(500) },
      membership: {
        autoJoin: false,
        includeLinkedComputers: true,
        excluded: Array.from({ length: 500 }, (_, i) => `${'e'.repeat(290)}_${String(i).padStart(9, '0')}`),
      },
    };
    const parsedMax = readRemoteCreateRequest(maxReq);
    expect(parsedMax.name).toHaveLength(100);
    expect(parsedMax.author).toEqual({ kind: 'agent', address: 'a'.repeat(500) });
    expect(parsedMax.membership.excluded).toHaveLength(500);
    expect(parsedMax.membership.excluded[0]).toHaveLength(300);
  });

  it('refuses anything malformed or over size limits', () => {
    for (const bad of [
      null,
      { ...request, v: 2 },
      { ...request, requestId: 123 },
      { ...request, requestId: '../x' },
      { ...request, name: 123 },
      { ...request, name: ' ' },
      { ...request, name: 'x'.repeat(101) },
      { ...request, scope: null },
      { ...request, scope: { level: 'project' } },
      { ...request, scope: { level: 'project', projectId: '../bad' } },
      { ...request, scope: { level: 'galaxy' } },
      { ...request, membership: null },
      { ...request, membership: { ...request.membership, autoJoin: 'yes' } },
      { ...request, membership: { ...request.membership, includeLinkedComputers: 'no' } },
      { ...request, membership: { ...request.membership, excluded: 'a' } },
      { ...request, membership: { ...request.membership, excluded: [''] } },
      { ...request, membership: { ...request.membership, excluded: ['   '] } },
      { ...request, membership: { ...request.membership, excluded: ['e'.repeat(301)] } },
      { ...request, membership: { ...request.membership, excluded: Array.from({ length: 501 }, (_, i) => `a${i}`) } },
      { ...request, author: { kind: 'agent', address: 'a'.repeat(501) } },
      { ...request, author: { kind: 'agent', address: 'a', extra: true } },
    ]) expect(() => readRemoteCreateRequest(bad)).toThrow('Invalid group project network');
  });

  it('reads only an answer to the request it sent, handles all statuses, maybeCreated, and 1000-char reason cap', () => {
    expect(readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status: 'created', groupProjectId: 'gp_1' }, 'rc_1')).toEqual({
      v: 1, requestId: 'rc_1', status: 'created', groupProjectId: 'gp_1',
    });
    expect(readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status: 'waiting', expiresAt: '2026-01-01T00:00:00.000Z' }, 'rc_1')).toEqual({
      v: 1, requestId: 'rc_1', status: 'waiting', expiresAt: '2026-01-01T00:00:00.000Z',
    });
    for (const status of ['refused', 'declined', 'expired', 'busy'] as const) {
      const ans = readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status, reason: 'r'.repeat(1001) }, 'rc_1');
      expect(ans).toEqual({ v: 1, requestId: 'rc_1', status, reason: 'r'.repeat(1000) });
      expect(ans).not.toHaveProperty('maybeCreated');
    }
    expect(readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status: 'refused', reason: 'timeout', maybeCreated: true }, 'rc_1')).toEqual({
      v: 1, requestId: 'rc_1', status: 'refused', reason: 'timeout', maybeCreated: true,
    });
    expect(readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status: 'refused', reason: 'timeout', maybeCreated: false }, 'rc_1')).not.toHaveProperty('maybeCreated');

    for (const bad of [
      null,
      { v: 2, requestId: 'rc_1', status: 'created', groupProjectId: 'gp_1' },
      { v: 1, requestId: 'rc_2', status: 'created', groupProjectId: 'gp_1' },
      { v: 1, requestId: 'rc_1', status: 'created', groupProjectId: '../bad' },
      { v: 1, requestId: 'rc_1', status: 'created', groupProjectId: 123 },
      { v: 1, requestId: 'rc_1', status: 'waiting', expiresAt: 'never' },
      { v: 1, requestId: 'rc_1', status: 'waiting', expiresAt: 123 },
      { v: 1, requestId: 'rc_1', status: 'refused', reason: 123 },
      { v: 1, requestId: 'rc_1', status: 'applied' },
    ]) {
      expect(() => readRemoteCreateAnswer(bad, 'rc_1')).toThrow('create answer');
    }
  });

  it('a capability is versioned and additive', () => {
    expect(supportsRemoteCreate({ v: 1, remoteCreate: 1 })).toBe(true);
    expect(supportsRemoteCreate({ v: 1, remoteCreate: 2, more: true })).toBe(true);
    expect(supportsRemoteCreate({ v: 1, remoteCreate: 0 })).toBe(false);
    expect(supportsRemoteCreate({ v: 2, remoteCreate: 1 })).toBe(false);
    expect(supportsRemoteCreate({ v: 1 })).toBe(false);
    expect(supportsRemoteCreate(null)).toBe(false);
  });
});

it('keeps urgent on network posts and ignores unknown fields from newer peers', () => {
  const post = { op: 'post', sender: 's', topic: 'work', body: 'b', urgent: true, futureField: true };
  expect(readWriteRequest(wrapWrite(post)).writes[0].write).toEqual({ op: 'post', sender: 's', topic: 'work', body: 'b', urgent: true });
});

it('retains urgent through snapshot parsing while tolerating newer message fields', () => {
  const board = snapshot(HOST);
  Object.assign(board.board.messages[0], { urgent: true, futureField: 'ignored' });
  expect(readSyncResponse({ v: 1, projects: [board], unchanged: [], tombstones: [] }, HOST).projects[0].board.messages[0]).toMatchObject({ urgent: true });
});

it('preserves explicit person and agent authors and never promotes an older absent author', () => {
  const request = { v: 1, requestId: 'rc_author', name: 'Team', scope: { level: 'app' }, membership: { autoJoin: false, includeLinkedComputers: false, excluded: [] } };
  expect(readRemoteCreateRequest(request)).not.toHaveProperty('author');
  for (const author of [{ kind: 'person' }, { kind: 'agent', address: `a@${OTHER}` }]) expect(readRemoteCreateRequest({ ...request, author }).author).toEqual(author);
  const arrayAuthor = Object.assign([], { kind: 'person' });
  for (const author of [null, arrayAuthor, { kind: 'agent' }, { kind: 'person', address: 'a' }, { kind: 'message' }]) {
    expect(() => readRemoteCreateRequest({ ...request, author })).toThrow(GroupProjectNetworkError);
  }
});
