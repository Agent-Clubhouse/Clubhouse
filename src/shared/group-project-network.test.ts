import { describe, expect, it } from 'vitest';
import {
  readRemoteCreateAnswer, readRemoteCreateRequest, supportsRemoteCreate,
  applyMembershipPatch, isEmptyPatch, membershipPatch, qualifyQueuedPatch, readSyncResponse, readWriteRequest, shownReason, supportsMemberTools,
} from './group-project-network';
import type { GroupProjectMembership } from './group-project-types';

const HOST = Array.from({ length: 32 }, () => 'aa').join(':');
const OTHER = Array.from({ length: 32 }, () => 'bb').join(':');

function snapshot(machine: string) {
  return {
    record: { id: 'gp_1', name: 'Launch', description: '', instructions: '', createdAt: 'x', metadata: {}, scope: { level: 'app', reach: 'network' }, host: { machine } },
    seq: 3,
    membership: { version: 1, autoJoin: false, explicit: [], excluded: [] },
    board: { messages: [{ id: 'm1', sender: 's', topic: 'work', body: 'b', timestamp: 't', seq: 3 }], ids: { work: ['m1'] }, protectedTopics: [], inboxOwners: {} },
  };
}

describe('group project network protocol (#3363)', () => {
  it('accepts a host speaking for its own group projects only', () => {
    expect(readSyncResponse({ v: 1, projects: [snapshot(HOST)], unchanged: [], tombstones: [] }, HOST).projects).toHaveLength(1);
    expect(() => readSyncResponse({ v: 1, projects: [snapshot(OTHER)], unchanged: [], tombstones: [] }, HOST)).toThrow('snapshot host');
  });

  it('refuses a copy of a group project that is not shared with the network', () => {
    const local = snapshot(HOST);
    local.record.scope = { level: 'app', reach: 'local' };
    expect(() => readSyncResponse({ v: 1, projects: [local], unchanged: [], tombstones: [] }, HOST)).toThrow();
  });

  it('marks tombstones as the answering host\'s, and drops unsafe ids', () => {
    const response = readSyncResponse({ v: 1, projects: [], unchanged: ['../x', 'gp_2'], tombstones: [{ groupProjectId: 'gp_9', seq: 4, deletedAt: 't', host: { machine: OTHER } }] }, HOST);
    expect(response.unchanged).toEqual(['gp_2']);
    expect(response.tombstones).toEqual([{ groupProjectId: 'gp_9', host: { machine: HOST }, seq: 4, deletedAt: 't', state: 'deleted' }]);
  });

  it('validates every write it is asked to apply', () => {
    const write = (w: unknown) => ({ v: 1, writes: [{ id: 'w1', groupProjectId: 'gp_1', queuedAt: 't', author: { label: 'a' }, write: w }] });
    expect(readWriteRequest(write({ op: 'post', sender: 's', topic: 'work', body: 'b' })).writes[0].write).toEqual({ op: 'post', sender: 's', topic: 'work', body: 'b' });
    expect(() => readWriteRequest(write({ op: 'post', sender: 's', topic: 'work' }))).toThrow();
    expect(() => readWriteRequest(write({ op: 'rm -rf' }))).toThrow();
    expect(() => readWriteRequest(write({ op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: { explicit: [] } } }))).toThrow();
    expect(() => readWriteRequest({ v: 1, writes: Array.from({ length: 101 }, () => write({ op: 'ensureChannels' }).writes[0]) })).toThrow();
  });

  it('turns one membership into another with a patch the host applies to its own current record', () => {
    const base: GroupProjectMembership = { version: 1, autoJoin: true, explicit: [{ address: 'a', kind: 'durable', addedAt: 't' }], excluded: [] };
    const next: GroupProjectMembership = {
      ...base, explicit: [...base.explicit, { address: `b@${OTHER}`, kind: 'durable', addedAt: 't' }], excluded: [{ address: 'c', excludedAt: 't' }], autoJoinOffer: 'accepted',
    };
    const patch = membershipPatch(base, next);
    expect(isEmptyPatch(patch)).toBe(false);
    expect(isEmptyPatch(membershipPatch(base, base))).toBe(true);
    // The host's record changed meanwhile: the patch keeps that change.
    const hostNow: GroupProjectMembership = { ...base, explicit: [...base.explicit, { address: 'd', kind: 'helper', addedAt: 't' }] };
    expect(applyMembershipPatch(hostNow, patch)).toEqual({
      ...hostNow,
      explicit: [...hostNow.explicit, { address: `b@${OTHER}`, kind: 'durable', addedAt: 't' }],
      excluded: [{ address: 'c', excludedAt: 't' }],
      autoJoinOffer: 'accepted',
    });
  });
});

describe('a queued patch from before entries were keyed by address (#3516)', () => {
  const empty = { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [] };
  const held = { version: 1, autoJoin: false, explicit: [], excluded: [], disabledTools: { lead: ['a'] } } as unknown as GroupProjectMembership;

  it('rekeys this computer\'s bare ids to id@<self>, keeps the host\'s entries, and returns what it can\'t attribute', () => {
    const patch = { ...empty, set: { disabledTools: { lead: ['a'], builder: ['b'], ghost: ['c'] }, subscriptions: { builder: { add: ['x'], remove: [] } } } };
    const out = qualifyQueuedPatch(patch, OTHER, held, (id) => id === 'builder');
    // 'lead' is held by the host's record and not ours; 'builder' is ours; 'ghost' is neither.
    expect(out.patch.set).toEqual({
      disabledTools: { lead: ['a'], [`builder@${OTHER}`]: ['b'] },
      subscriptions: { [`builder@${OTHER}`]: { add: ['x'], remove: [] } },
    });
    expect(out.unattributed).toEqual(['ghost']);
  });

  it('leaves qualified keys and patches without these maps alone', () => {
    const patch = { ...empty, set: { disabledTools: { [`builder@${OTHER}`]: ['b'] }, autoJoin: true } };
    expect(qualifyQueuedPatch(patch, OTHER, held, () => true)).toEqual({ patch, unattributed: [] });
  });
});

describe('whether a host takes per-member tool changes', () => {
  it.each([
    ['says version 1', '{"v":1,"memberTools":1}', false],
    ['leaves it out', '{"v":1,"remoteCreate":1}', false],
    ['says version 2', '{"v":1,"memberTools":2}', true],
  ])('reads a capability answer that %s', (_name, body, takes) => {
    expect(supportsMemberTools(JSON.parse(body))).toBe(takes);
  });
});

describe('a refusal’s text as shown', () => {
  const LONE_SURROGATE = /\p{Cs}/u;

  it('drops direction controls and characters with no width', () => {
    const controls = [0x061C, 0x200E, 0x200F, 0x202A, 0x202B, 0x202C, 0x202D, 0x202E, 0x2066, 0x2067, 0x2068, 0x2069, 0x180E, 0x200B, 0x200C, 0x200D, 0x2060, 0x2064, 0x206A, 0x206F, 0xFEFF];
    expect(shownReason(`no${String.fromCodePoint(...controls)}pe`)).toBe('nope');
  });

  it('keeps one line', () => {
    expect(shownReason('one\r\ntwo\u{2028}three\u{2029}four\u0085five\u0000six')).toBe('one two three four five six');
  });

  it('keeps combining marks and characters outside the first plane', () => {
    const text = 'é å \u{1F600} \u{20000}';
    expect(shownReason(text)).toBe(text);
  });

  it.each([
    ['a lone high surrogate', 'a\uD800b', 'a�b'],
    ['a lone low surrogate', 'a\uDC00b', 'a�b'],
    ['a pair the wrong way round', '\uDE00\uD83D', '��'],
  ])('replaces %s', (_name, text, shown) => {
    expect(shownReason(text)).toBe(shown);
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

  it('reads a request, trimming the name and dropping repeated exclusions', () => {
    expect(readRemoteCreateRequest(request)).toEqual({ ...request, name: 'Launch', membership: { ...request.membership, excluded: ['a', 'b@x'] } });
    expect(readRemoteCreateRequest({ ...request, scope: { level: 'app', projectId: 'ignored' } }).scope).toEqual({ level: 'app' });
  });

  it('refuses anything malformed', () => {
    for (const bad of [
      { ...request, v: 2 }, { ...request, requestId: '../x' }, { ...request, name: ' ' }, { ...request, name: 'x'.repeat(101) },
      { ...request, scope: { level: 'project' } }, { ...request, scope: { level: 'galaxy' } },
      { ...request, membership: { ...request.membership, autoJoin: 'yes' } }, { ...request, membership: { ...request.membership, excluded: [''] } },
    ]) expect(() => readRemoteCreateRequest(bad)).toThrow('Invalid group project network');
  });

  it('reads only an answer to the request it sent', () => {
    expect(readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status: 'created', groupProjectId: 'gp_1' }, 'rc_1')).toMatchObject({ status: 'created' });
    expect(readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status: 'declined', reason: 'no' }, 'rc_1')).toMatchObject({ status: 'declined', reason: 'no' });
    expect(() => readRemoteCreateAnswer({ v: 1, requestId: 'rc_2', status: 'created', groupProjectId: 'gp_1' }, 'rc_1')).toThrow();
    expect(() => readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status: 'waiting', expiresAt: 'never' }, 'rc_1')).toThrow();
    expect(() => readRemoteCreateAnswer({ v: 1, requestId: 'rc_1', status: 'applied' }, 'rc_1')).toThrow();
  });

  it('a capability is versioned and additive', () => {
    expect(supportsRemoteCreate({ v: 1, remoteCreate: 1 })).toBe(true);
    expect(supportsRemoteCreate({ v: 1, remoteCreate: 2, more: true })).toBe(true);
    expect(supportsRemoteCreate({ v: 1 })).toBe(false);
    expect(supportsRemoteCreate(null)).toBe(false);
  });
});


it('keeps urgent on network posts and ignores unknown fields from newer peers', () => {
  const post = { op: 'post', sender: 's', topic: 'work', body: 'b', urgent: true, futureField: true };
  const write = (w: unknown) => ({ v: 1, writes: [{ id: 'w1', groupProjectId: 'gp_1', queuedAt: 't', author: { label: 'a' }, write: w }] });
  expect(readWriteRequest(write(post)).writes[0].write).toEqual({ op: 'post', sender: 's', topic: 'work', body: 'b', urgent: true });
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
  for (const author of [null, { kind: 'agent' }, { kind: 'person', address: 'a' }, { kind: 'message' }]) expect(() => readRemoteCreateRequest({ ...request, author })).toThrow();
});
