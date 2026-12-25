import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { canonical } from '../../shared/canonical';
import { readWriteResponse, type MemberSwitchChange, type QueuedWrite, type WriteAuthor, type WriteOp, type WriteResponse } from '../../shared/group-project-network';
import { GROUP_SAVED_ON_HOST_MESSAGE, type GroupProject, type GroupProjectMembership } from '../../shared/group-project-types';
import { replaceFile as atomicReplace } from '../util/atomic-file';
import { ControlRequestError } from './annex-control-types';
import { _resetAllBoardsForTesting, getBulletinBoard } from './group-project-bulletin';
import type { ReplicaState } from './group-project-copies';
import type { groupProjectHost, GroupProjectNetworkLink } from './group-project-host';
import { noteLocalGroupRequest, noteLocalGroupRequestResult } from './group-project-local-origin';
import type { OutboxAttempt, OutboxItem } from './group-project-outbox';
import { groupProjectRegistry } from './group-project-registry';
import { GroupWriteSender } from './group-project-sending';
import { forwardedMessageId } from './group-project-write-rules';
import { bindCreatedRecords } from './pairing-bindings';
import { replaceFile } from './settings-store';

const state = vi.hoisted(() => ({ home: '', generation: 0, inactive: new Set<string>() }));
vi.mock('electron', () => ({ app: { getPath: () => state.home, isPackaged: false } }));
vi.mock('./settings-store', async () => ({ replaceFile: vi.fn((await import('../util/atomic-file')).replaceFile) }));
vi.mock('../telemetry/facade', () => ({ tel: { count: vi.fn() } }));
vi.mock('../telemetry/persist', () => ({ persist: { timed: (_key: string, run: () => Promise<void>) => run() } }));
vi.mock('./annex-control', () => import('./annex-control-types'));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./group-change-signal', () => ({ markBoardChanged: vi.fn() }));
vi.mock('./group-project-local-origin', () => ({ noteLocalGroupRequest: vi.fn(), noteLocalGroupRequestResult: vi.fn() }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { touch: vi.fn(), get: async () => project } }));
vi.mock('./group-project-membership-file', () => ({ readMembershipFile: async () => membership }));
vi.mock('./pairing-bindings', () => ({
  capturePairing: () => {
    const captured = state.generation;
    return () => captured === state.generation;
  },
  bindCreatedRecords: vi.fn(),
  remotePeers: (peers: string[]) => peers,
  recordActive: (_kind: string, id: string) => !state.inactive.has(id),
}));

const self = Array(16).fill('aa').join(':');
const remote = Array(16).fill('bb').join(':');
const project: GroupProject = {
  id: 'gp_one', name: 'One', description: '', instructions: '', createdAt: new Date(0).toISOString(),
  metadata: {}, host: { machine: remote },
};
const membership: GroupProjectMembership = { version: 1, explicit: [], excluded: [], autoJoin: false };
const agent = { agentId: 'writer', label: 'Writer' };
const post = { op: 'post', sender: 'Writer', topic: ' General ', body: 'hello' } as const;

function item(id: string, overrides: Partial<OutboxItem> = {}): OutboxItem {
  return { id, groupProjectId: project.id, host: remote, author: agent, queuedAt: new Date().toISOString(), write: post, ...overrides };
}

function attempt(): OutboxAttempt {
  return { version: 1, batchId: 'batch', host: remote, sourceMachine: self, since: new Date().toISOString(), payloadHash: 'hash' };
}

const address = agent.agentId + '@' + self;
function switches(change: MemberSwitchChange, member = address): Extract<WriteOp, { op: 'membership' }> {
  return { op: 'membership', patch: {
    addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {}, memberTools: { [member]: change },
  } };
}

const ask = (id: string) => ({ id, status: 'needs_approval' as const, requestId: 'ask', expiresAt: new Date().toISOString() });

function setup() {
  const send = vi.fn(async (_host: string, writes: QueuedWrite[]): Promise<WriteResponse> => ({
    v: 1, results: writes.map(({ id }) => ({ id, status: 'applied', seq: 8, result: { id: 'msg_' + id } })),
  }));
  const link = {
    connected: vi.fn(() => true), isMember: vi.fn(() => true), machineName: () => 'Hub', sendWrites: send, sync: vi.fn(),
    memberToolsSupport: vi.fn(async (): Promise<boolean | null> => true),
    defaultToolsSupport: vi.fn(async (): Promise<boolean | null> => true),
  };
  const host = {
    selfMachine: vi.fn((): string | null => self), hostNameOf: () => 'Hub', syncFrom: vi.fn(async () => {}),
    getMembership: vi.fn(async () => membership), isReplica: () => true, localAgentId: () => agent.agentId,
  };
  const inner = {
    link: vi.fn((): GroupProjectNetworkLink => link),
    replicaFor: vi.fn(async (): Promise<GroupProject | null> => project),
    replicaState: vi.fn(async (): Promise<ReplicaState> => ({ version: 1 })),
    hostMachineOf: () => remote, seqOf: vi.fn(async () => 7),
    agentFacts: vi.fn(async () => new Map([[agent.agentId, { projectId: 'local' }]])),
  };
  // A fresh sender reads the same real files without sharing any outbox cache.
  const restart = () => new GroupWriteSender(host as unknown as typeof groupProjectHost, inner);
  const sender = restart();
  const forward = (write: WriteOp = post, author: WriteAuthor = agent) =>
    sender.forward(project, write, author, (result): unknown => result, (entry) => ({ queued: entry.id }));
  const seed = (...items: OutboxItem[]) => sender.outbox.edit(() => ({ items, result: undefined }));
  return { sender, restart, forward, seed, inner, host, link, send };
}

beforeEach(() => {
  state.home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sending-')));
});

afterEach(() => {
  _resetAllBoardsForTesting();
  state.inactive.clear();
  state.generation = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  removeTestTempDirSync(state.home);
});

describe('replica write admission', () => {
  it('requires an explicit person or a valid agent on this computer', () => {
    const { sender } = setup();
    for (const author of [undefined, { label: 'other' }, ...['', '../bob', 'a\nb', 'a'.repeat(201), 'a@bad', 'a@' + remote]
      .map(agentId => ({ agentId, label: 'user' }))]) {
      expect(() => sender.replicaAuthor(author)).toThrow(expect.objectContaining({ code: 'invalid' }));
    }
    for (const author of [{ label: 'user' }, agent, { ...agent, agentId: 'a'.repeat(200) + '@' + self.toUpperCase() }]) {
      expect(sender.replicaAuthor(author)).toEqual(author);
    }
  });

  it.each(['removed', 'nonmember'])('records a read-only refusal without queueing for a %s host', async reason => {
    const { inner, link, send, forward, restart } = setup();
    if (reason === 'removed') inner.replicaState.mockResolvedValue({ version: 1, hostRemoved: true });
    else link.isMember.mockReturnValue(false);
    await expect(forward()).rejects.toMatchObject({ code: 'read_only', operationId: expect.any(String) });
    expect(send).not.toHaveBeenCalled();
    expect(bindCreatedRecords).not.toHaveBeenCalled();
    expect(await restart().outbox.load()).toEqual([]);
    expect((await restart().operations(project.id)).operations).toMatchObject([{ outcome: { status: 'refused' } }]);
  });

  it('claims the exact wire payload on disk before dispatch and records the host post even if sync fails', async () => {
    const { forward, send, host, restart } = setup();
    host.syncFrom.mockRejectedValue(new Error('offline'));
    let claimed: OutboxItem[] = [];
    send.mockImplementationOnce(async (_, writes) => {
      claimed = await restart().outbox.load();
      return { v: 1, results: [{ id: writes[0].id, status: 'applied', seq: 8, result: { id: 'msg_host' } }] };
    });
    const body = { ...post, body: 'first', urgent: true };
    const author = { ...agent };
    const sending = forward(body, author);
    body.body = 'changed';
    author.label = 'changed';
    expect(await sending).toEqual({ id: 'msg_host' });
    const [target, writes] = send.mock.calls[0];
    expect(target).toBe(remote);
    const [{ id, queuedAt }] = claimed;
    expect(writes).toStrictEqual([{ id, queuedAt, author: agent, groupProjectId: project.id, write: { ...post, body: 'first', urgent: true } }]);
    expect(claimed).toMatchObject([{ id, attempt: {
      version: 1, host: remote, sourceMachine: self, payloadHash: createHash('sha256').update(canonical(writes)).digest('hex'),
    } }]);
    expect(bindCreatedRecords).toHaveBeenCalledWith('group-write', [{ key: id, peers: [remote] }]);
    expect(noteLocalGroupRequest).toHaveBeenCalledWith(id, forwardedMessageId(self, writes[0]));
    expect(noteLocalGroupRequestResult).toHaveBeenCalledWith(id, project.id, 'msg_host');
    expect(host.syncFrom).toHaveBeenCalledWith(remote);
    expect(await restart().outbox.load()).toEqual([]);
    expect((await restart().operations(project.id)).operations).toMatchObject([{ id, outcome: { status: 'applied' } }]);
  });

  it('holds an unanswered lane across restart while other authors can still post', async () => {
    const { forward, send, restart } = setup();
    send.mockRejectedValueOnce(new Error('connection lost'));
    await expect(forward()).rejects.toMatchObject({ code: 'outcome_unknown', operationId: expect.any(String) });
    expect(await forward()).toEqual({ queued: expect.any(String) });
    expect(await forward(post, { agentId: 'another', label: 'Another' })).toEqual({ id: expect.any(String) });
    await restart().flushOutbox(remote);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1][0].author.agentId).toBe('another');
    const [unknown, waiting] = await restart().outbox.load();
    expect(unknown.attempt).toBeDefined();
    expect(waiting.attempt).toBeUndefined();
  });
});

describe('dispatch and recovery', () => {
  it('delivers a 100 KiB UTF-8 post intact and persists the bounded, sanitized wire refusal for one byte more', async () => {
    const { forward, send, restart } = setup();
    const board = getBulletinBoard(project.id);
    // Size belongs to the receiving board and display sanitization to the response decoder.
    send.mockImplementation(async (_, [{ id, write }]) => {
      if (write.op !== 'post') throw new Error('expected post');
      try {
        const result = await board.postMessage(write.sender, write.topic, write.body);
        await board.flush();
        return readWriteResponse({ v: 1, results: [{ id, status: 'applied', result, seq: 1 }] });
      } catch (err) {
        const reason = String(err) + '\n\u0000\u202e /private/secret ' + 'x'.repeat(500);
        return readWriteResponse({ v: 1, results: [{ id, status: 'refused', reason }] });
      }
    });
    const body = 'é'.repeat(50 * 1024);
    expect(await forward({ ...post, body })).toMatchObject({ topic: 'general', body });
    await expect(forward({ ...post, body: body + 'a' })).rejects.toMatchObject({
      code: 'refused', message: expect.stringContaining('102400 byte limit'),
    });
    const { operations } = await restart().operations(project.id);
    expect(operations.map(op => op.outcome.status)).toEqual(['applied', 'refused']);
    const refusal = operations[1].outcome;
    if (refusal.status !== 'refused') throw new Error('missing refusal');
    expect(refusal.reason).toHaveLength(300);
    expect(refusal.reason).toContain('(a file)');
    expect(refusal.reason).toMatch(/…$/);
    expect(refusal.reason).not.toMatch(/[\p{Cc}\p{Bidi_Control}]|secret/u);
    expect(await restart().outbox.load()).toEqual([]);
  });

  it.each(['link replacement', 'disconnect', 'membership loss', 'pairing change', 'inactive record'])(
    'clears the claim without dispatch on last-moment %s', async event => {
      const { link, inner, sender, send, forward, restart } = setup();
      // Emitted after persisting the claim, immediately before final authorization.
      sender.outbox.onOperationsChanged(() => {
        if (event === 'link replacement') inner.link.mockReturnValue({ ...inner.link() });
        if (event === 'disconnect') link.connected.mockReturnValue(false);
        if (event === 'membership loss') link.isMember.mockReturnValue(false);
        if (event === 'pairing change') state.generation++;
        if (event === 'inactive record') state.inactive.add(vi.mocked(bindCreatedRecords).mock.calls[0][1][0].key);
      });
      expect(await forward()).toEqual({ queued: expect.any(String) });
      expect(send).not.toHaveBeenCalled();
      const stored = await restart().outbox.load();
      expect(stored).toHaveLength(1);
      expect(stored[0].attempt).toBeUndefined();
    },
  );

  it('leaves a stale enqueue unadmitted and keeps the requested restrictions on this copy', async () => {
    const { sender, forward, restart, send } = setup();
    vi.mocked(bindCreatedRecords).mockImplementationOnce(() => { state.generation++; });
    const failure = await forward(switches({ off: ['clear_topic'], on: [] })).catch(error => error);
    expect(failure).toMatchObject({ code: 'refused', message: expect.stringContaining('pairing') });
    expect(failure).not.toHaveProperty('operationId');
    expect(send).not.toHaveBeenCalled();
    expect(await restart().outbox.load()).toEqual([]);
    expect(await sender.localDisabledTools(project.id, address)).toEqual(['clear_topic']);
  });

  it.each([false, true])('reloads after a failed claim save to distinguish commit=%s from non-dispatch', async committed => {
    const { forward, restart, send } = setup();
    vi.mocked(replaceFile).mockImplementationOnce(atomicReplace).mockImplementationOnce(async (...args) => {
      if (committed) await atomicReplace(...args);
      throw new Error('claim save failed');
    });
    if (committed) await expect(forward()).rejects.toMatchObject({ code: 'outcome_unknown' });
    else expect(await forward()).toEqual({ queued: expect.any(String) });
    expect(send).not.toHaveBeenCalled();
    const fresh = restart();
    const [pending] = await fresh.outbox.load();
    expect(!!pending.attempt).toBe(committed);
    await fresh.flushOutbox(remote);
    expect(send).toHaveBeenCalledTimes(committed ? 0 : 1);
  });

  it.each([true, false])('retries a control failure only with proof it never dispatched (indeterminate=%s)', async indeterminate => {
    const { forward, send, restart } = setup();
    send.mockRejectedValueOnce(new ControlRequestError('timeout', indeterminate, 'request'));
    if (indeterminate) await expect(forward()).rejects.toMatchObject({ code: 'outcome_unknown' });
    else expect(await forward()).toEqual({ queued: send.mock.calls[0][1][0].id });
    await restart().flushOutbox(remote);
    expect(send).toHaveBeenCalledTimes(indeterminate ? 1 : 2);
    if (!indeterminate) expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  });

  it('ignores a reply from an ended pairing and never replays the claimed write', async () => {
    const { forward, send, restart } = setup();
    send.mockImplementationOnce(async (_, [{ id }]) => {
      state.generation++;
      return { v: 1, results: [{ id, status: 'applied', seq: 8, result: { id: 'msg_sent' } }] };
    });
    await expect(forward()).rejects.toMatchObject({ code: 'outcome_unknown' });
    await restart().flushOutbox(remote);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await restart().operations(project.id)).operations).toMatchObject([{ outcome: { status: 'unknown' } }]);
    expect(noteLocalGroupRequestResult).not.toHaveBeenCalled();
  });

  it('reports a host save despite local removal failure and cleans up the answered claim without reposting', async () => {
    const { forward, send, sender, restart } = setup();
    vi.spyOn(sender.outbox, 'remove').mockRejectedValueOnce(new Error('disk full'));
    await expect(forward()).rejects.toMatchObject({ code: 'outcome_unknown', message: GROUP_SAVED_ON_HOST_MESSAGE });
    const fresh = restart();
    expect(await fresh.outbox.load()).toHaveLength(1);
    expect((await fresh.operations(project.id)).operations).toMatchObject([{ outcome: { status: 'applied' } }]);
    await fresh.flushOutbox(remote);
    expect(await restart().outbox.load()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('allows a new explicit person edit past an unknown one only while its pairing holds', async () => {
    const { seed, forward, send, sender } = setup();
    const person = { label: 'user' };
    await seed(item('prior', { author: person, attempt: attempt() }));
    expect(await forward(post, person)).toEqual({ id: expect.any(String) });
    state.inactive.add('prior');
    expect(await forward(post, person)).toEqual({ queued: expect.any(String) });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await sender.operations(project.id)).operations[1].outcome).toMatchObject({ waitingFor: 'an earlier change for Hub' });
  });

  it('requires a current human window and a matching project and claim to archive an unknown without sending', async () => {
    const { seed, sender, send, restart } = setup();
    await seed(item('claimed', { attempt: attempt() }), item('waiting'));
    const dismiss = (id: string, key: string, current = () => {}) => sender.dismissUnknown(id, key, current);
    await expect(sender.dismissUnknown(project.id, 'claimed', null as never)).rejects.toThrow(/human_window_required/);
    expect(await dismiss('other', 'claimed')).toBe(false);
    expect(await dismiss(project.id, 'waiting')).toBe(false);
    await expect(dismiss(project.id, 'claimed', () => { throw new Error('stale'); })).rejects.toThrow('stale');
    expect(await dismiss(project.id, 'claimed')).toBe(true);
    expect(await restart().outbox.load()).toMatchObject([{ id: 'waiting' }]);
    expect(await restart().outbox.settled.load()).toMatchObject([{ id: 'claimed', outcome: { status: 'unknown' } }]);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('outbox limits, ordering and status', () => {
  it.each(['project', 'total'])('admits exactly the last free %s slot, ignoring claimed writes', async limit => {
    const { link, seed, forward, restart } = setup();
    link.connected.mockReturnValue(false);
    const count = limit === 'project' ? 199 : 999;
    await seed(...Array.from({ length: count }, (_, i) => item(String(i), {
      groupProjectId: limit === 'project' ? project.id : 'gp_' + Math.floor(i / 200),
    })), item('unknown', { attempt: attempt() }));
    expect(await forward()).toEqual({ queued: expect.any(String) });
    await expect(forward()).rejects.toMatchObject({ code: 'queue_full', operationId: expect.any(String) });
    expect(await restart().outbox.load()).toHaveLength(count + 2);
    expect(await restart().outbox.settled.load()).toMatchObject([{ outcome: { status: 'refused' } }]);
  });

  it('expires only active, unsent writes for this host strictly older than a day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { seed, sender, restart } = setup();
    const day = Date.now() - 86_400_000;
    const old = { queuedAt: new Date(day - 1).toISOString() };
    state.inactive.add('unpaired');
    await seed(item('expired', old), item('boundary', { queuedAt: new Date(day).toISOString() }),
      item('foreign', { ...old, host: 'other' }), item('unknown', { ...old, attempt: attempt() }), item('unpaired', old));
    await sender.expireOutbox(remote);
    expect((await restart().outbox.load()).map(i => i.id)).toEqual(['boundary', 'foreign', 'unknown', 'unpaired']);
    expect(await restart().outbox.refusals.load()).toMatchObject([{ id: 'expired', reason: expect.stringContaining('Hub') }]);
    await sender.expireOutbox(remote);
    expect(groupProjectRegistry.touch).toHaveBeenCalledTimes(1);
  });

  it('lists the newest 50 waiting and 20 recent answers, excluding housekeeping, other projects and expired history', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { seed, sender } = setup();
    const now = new Date().toISOString();
    const queued = Array.from({ length: 52 }, (_, i) => item('q' + i));
    await seed(...queued, item('other', { groupProjectId: 'elsewhere' }), item('hidden', { write: { op: 'ensureChannels' } }));
    const answered = Array.from({ length: 21 }, (_, i) => ({
      id: 'a' + i, groupProjectId: project.id, op: 'post', section: 'posts' as const, author: agent,
      since: now, settledAt: now, outcome: { status: 'applied' as const },
    }));
    await sender.outbox.settled.save([...answered, {
      ...answered[0], id: 'expired', settledAt: new Date(Date.now() - 3_600_000).toISOString(),
    }]);
    const result = await sender.operations(project.id);
    expect(result.omittedQueued).toBe(2);
    expect(result.operations.map(op => op.id)).toEqual([...queued.slice(2), ...answered.slice(1)].map(op => op.id));
  });

  it('sends only this host’s contiguous runs, in batches of 20, and suppresses unchanged polling notices', async () => {
    const { seed, sender, send } = setup();
    const writes = Array.from({ length: 21 }, (_, i) => item(String(i)));
    await seed(...writes, item('other', { author: { label: 'user' } }), item('again'), item('foreign', { host: 'other' }));
    await sender.flushOutbox(remote, { onlyIfChanged: true });
    await sender.flushOutbox(remote, { onlyIfChanged: true });
    expect(send.mock.calls.map(([, batch]) => batch.map(i => i.id))).toEqual([
      writes.slice(0, 20).map(i => i.id), ['20', 'other'], ['again'],
    ]);
    expect(noteLocalGroupRequestResult).toHaveBeenCalledWith('again', project.id, 'msg_again');
    expect(await sender.outbox.load()).toMatchObject([{ id: 'foreign' }]);
    expect(groupProjectRegistry.touch).toHaveBeenCalledTimes(1);
  });

  it('clears only approval and skipped same-lane claims, retaining an unrelated missing answer as unknown', async () => {
    const { seed, sender, send, restart } = setup();
    await seed(item('ask'), item('skipped'), item('lost', { author: { label: 'user' } }), item('refused', {
      author: { agentId: 'other', label: 'Other' },
    }));
    send.mockResolvedValueOnce({ v: 1, results: [ask('ask'), { id: 'refused', status: 'refused', reason: 'denied' }] });
    await sender.flushOutbox(remote);
    expect(send).toHaveBeenCalledTimes(1);
    const remaining = await restart().outbox.load();
    expect(remaining.map(i => [i.id, !!i.attempt])).toEqual([['ask', false], ['skipped', false], ['lost', true]]);
    expect(await restart().outbox.refusals.load()).toMatchObject([{ id: 'refused', reason: 'denied' }]);
  });

  it('reconciles only an exact, current board record under the original pairing, source, host and replica', async () => {
    const { seed, sender, inner, restart } = setup();
    const board = getBulletinBoard(project.id);
    const writes = ['exact', 'wrong body', 'wrong topic', 'wrong sender', 'absent', 'ended', 'wrong host']
      .map(id => item(id, { attempt: { ...attempt(), host: id === 'wrong host' ? 'different' : remote } }));
    state.inactive.add('ended');
    await seed(...writes);
    for (const entry of writes) {
      const id = entry.id;
      await board.postMessage(id === 'wrong sender' ? 'Other' : post.sender, id === 'wrong topic' ? 'other' : post.topic,
        id === 'wrong body' ? 'other' : post.body, 1, forwardedMessageId(id === 'absent' ? remote : self, entry));
    }
    await board.flush();
    inner.replicaFor.mockResolvedValue({ ...project, host: { machine: 'moved' } });
    await sender.reconcileUnknown(remote);
    expect(await sender.outbox.load()).toHaveLength(writes.length);
    inner.replicaFor.mockResolvedValue(project);
    await expect(sender.reconcileUnknown(remote, () => { throw new Error('stale'); })).rejects.toThrow('stale');
    expect(await restart().outbox.load()).toHaveLength(writes.length);
    await sender.reconcileUnknown(remote);
    expect(await restart().outbox.load()).toEqual(writes.slice(1));
    expect(await restart().outbox.settled.load()).toMatchObject([{ id: 'exact', outcome: { status: 'applied' } }]);
  });
});

describe('member and default tool permissions', () => {
  it('diffs host-relative aliases, never inferring a turn-on from an omitted or still-disabled tool', () => {
    const { sender } = setup();
    const current = { ...membership, disabledTools: { ['local@' + remote]: ['post_bulletin', 'read_topic'], [address]: ['clear_topic'] } };
    const next = { ...membership, disabledTools: { local: ['post_bulletin', 'delete_messages'], [address]: [] } };
    expect(sender.memberToolChanges(project, current, next, 'local', ['read_topic', 'read_topic', 'post_bulletin']))
      .toEqual({ local: { off: ['delete_messages'], on: ['read_topic'] } });
    expect(sender.memberToolChanges(project, current, current, undefined)).toBeUndefined();
  });

  it('keeps unknown and pending restrictions by project and address but ignores already settled writes', async () => {
    const { seed, sender, inner } = setup();
    const defaults = (tool: string): WriteOp => ({ op: 'update', fields: { defaultTools: { off: [tool], on: [] } } });
    const done = item('done', { write: switches({ off: ['wake_agent'], on: [] }) });
    const saved = item('saved', { write: defaults('sleep_agent') });
    const pending = switches({ off: ['read_topic'], on: [], held: ['clear_topic'] });
    const unknown = item('unknown', { write: switches({ off: ['post_bulletin'], on: [] }), attempt: attempt() });
    await seed(done, saved, unknown, item('pending', { write: pending }), item('waiting', { write: defaults('clear_topic') }),
      item('other', { write: switches({ off: ['delete_messages'], on: [] }, 'other') }),
      item('foreign', { groupProjectId: 'other', write: pending }));
    expect(await sender.unansweredSwitchChanges(project.id, address)).toEqual({ waiting: ['done', 'pending'], unconfirmed: ['unknown'] });
    for (const entry of [done, saved]) await sender.outbox.settle(entry, { status: 'applied' });
    expect(await sender.waitingDefaultToolsOff(project.id)).toEqual(['clear_topic']);
    expect(await sender.waitingDefaultToolsOff('other')).toBeUndefined();
    expect(await sender.heldTools(project.id, address, ['read_topic', 'list_members', 'invalid'], ['clear_topic']))
      .toEqual(['read_topic', 'list_members', 'post_bulletin']);
    inner.seqOf.mockRejectedValue(new Error('unreadable copy'));
    await expect(sender.heldTools(project.id, address, [], [])).rejects.toMatchObject({ code: 'refused' });
  });

  it('caches definite answers for less than a minute and forgets them on reconnect', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { sender, link, inner } = setup();
    const probe = () => sender.hostTakesMemberTools(project.id);
    inner.replicaFor.mockResolvedValueOnce(null);
    expect(await probe()).toBeNull();
    link.connected.mockReturnValueOnce(false);
    expect(await probe()).toBeNull();
    expect(link.memberToolsSupport).not.toHaveBeenCalled();
    link.memberToolsSupport.mockResolvedValueOnce(null).mockResolvedValueOnce(false);
    expect(await probe()).toBeNull();
    expect(await probe()).toBe(false);
    vi.setSystemTime(Date.now() + 59_999);
    expect(await probe()).toBe(false);
    vi.setSystemTime(Date.now() + 1);
    expect(await probe()).toBe(true);
    sender.forgetHostSupport(remote.toUpperCase());
    link.memberToolsSupport.mockResolvedValueOnce(false);
    expect(await probe()).toBe(false);
  });

  it('defers unknown capabilities and refuses only incompatible writes in a mixed batch', async () => {
    const { seed, sender, send, link } = setup();
    const change = switches({ off: ['clear_topic'], on: [] });
    await seed(item('toggle', { write: change }), item('post'));
    link.memberToolsSupport.mockResolvedValueOnce(null).mockResolvedValue(false);
    await sender.flushOutbox(remote);
    expect(send).not.toHaveBeenCalled();
    expect((await sender.outbox.load()).every(entry => !entry.attempt)).toBe(true);
    await sender.flushOutbox(remote);
    expect(send.mock.calls[0][1].map(entry => entry.id)).toEqual(['post']);
    expect(await sender.outbox.load()).toEqual([]);
    expect(await sender.outbox.refusals.load()).toMatchObject([{ id: 'toggle', reason: expect.stringContaining('older') }]);
  });

  it('requires explicit acknowledgments for held and default changes even on a nominal success', async () => {
    const { forward, host, send, restart } = setup();
    send.mockImplementationOnce(async (_, [{ id }]) => ({
      v: 1, results: [{ id, status: 'applied', seq: 8, result: { memberTools: 1 } }],
    }));
    await expect(forward(switches({ off: ['clear_topic'], on: [], held: ['read_topic'] }))).rejects.toMatchObject({ code: 'refused' });
    await expect(forward({ op: 'update', fields: { description: 'updated', defaultTools: { off: ['wake_agent'], on: [] } } }))
      .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('rest of it was saved') });
    host.getMembership.mockResolvedValue({ ...membership, disabledTools: { [address]: ['read_topic'] } });
    expect((await restart().operations(project.id)).keptOff).toEqual([{ agentId: 'writer', tools: ['clear_topic'], host: 'Hub' }]);
  });

  it('freezes legacy qualification across approval and restart and holds accepted tools until replica catch-up', async () => {
    const { forward, restart, send, inner } = setup();
    const change = { off: ['clear_topic'], on: [] };
    send.mockImplementationOnce(async (_, [{ id }]) => ({ v: 1, results: [ask(id)] }));
    const write = switches(change, agent.agentId);
    write.patch.set.subscriptions = { orphan: { add: ['general'] } };
    expect(await forward(write)).toEqual({ queued: expect.any(String) });
    const fresh = restart();
    const [pending] = await fresh.outbox.load();
    expect(pending.attempt).toBeUndefined();
    expect(pending.membershipQualified).toBe(true);
    expect(send.mock.calls[0][1][0].write).toMatchObject({ patch: { memberTools: { [address]: change }, set: { subscriptions: {} } } });
    inner.agentFacts.mockRejectedValue(new Error('facts no longer available'));
    send.mockImplementationOnce(async (_, [{ id }]) => ({
      v: 1, results: [{ id, status: 'applied', seq: 8, result: { memberTools: 1 } }],
    }));
    await fresh.flushOutbox(remote);
    expect(send.mock.calls[1]).toStrictEqual(send.mock.calls[0]);
    expect(await fresh.outbox.refusals.load()).toMatchObject([{ reason: expect.stringContaining('orphan') }]);
    expect(await fresh.outbox.settled.load()).toMatchObject([{ outcome: { status: 'applied' } }]);
    expect(await restart().localDisabledTools(project.id, address)).toEqual(['clear_topic']);
    inner.seqOf.mockResolvedValue(8);
    expect(await restart().localDisabledTools(project.id, address)).toEqual([]);
  });

  it('releases held tools only after acceptance, preserving frozen payloads and subsequent turn-offs', async () => {
    const { seed, sender, send } = setup();
    const tool = 'post_bulletin';
    const held = switches({ off: [], on: [], held: [tool, 'clear_topic'] });
    await seed(item('on', { write: switches({ off: [], on: [tool] }) }), item('later', { write: held }),
      item('frozen', { write: held, membershipQualified: true }), item('off', { write: switches({ off: [tool], on: [] }) }),
      item('last', { write: held }));
    send.mockImplementation(async (_, writes) => ({
      v: 1, results: writes.map(({ id }) => ({ id, status: 'applied', seq: 8, result: { memberTools: 1, heldTools: 1 } })),
    }));
    await sender.flushOutbox(remote);
    expect(send.mock.calls.map(([, batch]) => batch.map(i => i.id))).toEqual([['on'], ['later', 'frozen', 'off', 'last']]);
    expect(send.mock.calls[1][1].map(i => i.write)).toEqual([
      switches({ off: [], on: [], held: ['clear_topic'] }), held, switches({ off: [tool], on: [] }), held,
    ]);
  });
});
