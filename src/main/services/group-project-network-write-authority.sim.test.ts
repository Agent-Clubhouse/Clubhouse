/**
 * Network group projects (#3363), split for #4526: the original write
 * authority a host applies to another computer's writes, from admission
 * through native effects, receipts and the write clock.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, B, as, linkFor, network, registerNetworkSimHooks, sharedProject, wire,
} from './__tests__/group-project-network-sim';
import { readWriteRequest, readWriteResponse } from '../../shared/group-project-network';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { QueuedWrite, WriteOp } from '../../shared/group-project-network';
import type { GroupWriteAuthority } from './group-project-write-authority';

registerNetworkSimHooks();

describe('original group write authority', () => {
  const admission = (key = 'original-pairing') => {
    const live = { operation: true, request: true };
    const authority: GroupWriteAuthority = { key, assertOperation: () => { if (!live.operation) throw new Error('original pairing retired'); },
      assertRequest: () => { if (!live.operation || !live.request) throw new Error('original request retired'); } };
    return { live, authority };
  };
  const item = (id: string, write: WriteOp, author: QueuedWrite['author'] = { label: 'user' }): QueuedWrite =>
    ({ id: 'fenced-write', groupProjectId: id, queuedAt: new Date().toISOString(), author, write });
  const send = (write: QueuedWrite, authority: GroupWriteAuthority) => as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, { v: 1, writes: [write] }, authority));
  const retireAfterSync = (filePart: string, retire: () => void) => {
    const open = fs.promises.open;
    return vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).startsWith(A.home) && String(args[0]).includes(filePart)) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); retire(); });
      }
      return handle;
    });
  };

  it('executes unchanged authority once for concurrent and later duplicates, with no wire authority fields', async () => {
    const id = await sharedProject();
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'one effect' });
    const { authority } = admission();
    const [first, concurrent] = await Promise.all([send(write, authority), send(write, authority)]);
    expect(first).toEqual(concurrent);
    expect(first.results[0].status).toBe('applied');
    expect(await send(write, admission().authority)).toEqual(first);
    const posts = await as(A, h => h.groupProjectHost.readTopic(id, 'work'));
    expect(posts.filter(post => post.body === 'one effect')).toHaveLength(1);
    const saved = await as(A, async () => fsp.readFile(A.paths!.networkAppliedPath(), 'utf8'));
    expect(saved).toContain('authorityKey');
    expect(saved).not.toContain('assertRequest');
    expect(JSON.stringify(first)).not.toContain('authorityKey');
  });

  describe('foreign address policy/membership boundary (#4111 item 8)', () => {
    const authors = ['bare', 'qualified'] as const;
    const authorFor = (form: typeof authors[number]) => ({ agentId: form === 'bare' ? 'builder' : `builder@${B.fp.toUpperCase()}`, label: 'Builder' });
    const setup = async (id: string, address: string) => as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, address, 'admin', 'allow');
      const gate = vi.fn(A.gate!.remoteGroupProjectGrantGate); h.groupProjectHost.setRemoteWriteGate(gate); return gate;
    });

    it.each([false, true])('refuses authenticated self-loop batches before policy, membership or effects (authority=%s)', async guarded => {
      const id = await sharedProject(), gate = await setup(id, 'builder');
      const host = A.host!.groupProjectHost;
      const discovery = vi.spyOn(host, 'resolveMembers');
      const policy = vi.spyOn(A.grants!, 'getAgentGrantChanges');
      const revision = vi.spyOn(A.grants!, 'getAgentGrantRevision');
      const before = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
      const authors: QueuedWrite['author'][] = [
        { agentId: 'builder', label: 'Builder' },
        { agentId: `builder@${A.fp.toUpperCase()}`, label: 'Builder' },
        { agentId: `builder@${B.fp}`, label: 'Forged qualifier' },
        { label: 'user' }, { label: 'system' },
      ];
      const writes = authors.map((author, index) => ({
        ...item(id, { op: 'update', fields: { name: 'self-loop must not mutate' } }, author), id: `self-loop-${index}`,
      }));
      const response = await as(A, h => h.groupProjectHost.applyRemoteWrites(A.fp.toUpperCase(), readWriteRequest(wire({ v: 1, writes })), guarded ? admission().authority : undefined));
      expect(response).toEqual({ v: 1, results: writes.map(write => ({ id: write.id, status: 'refused', reason: 'A network group write cannot originate from this host. Use the local write path.' })) });
      expect(gate).not.toHaveBeenCalled(); expect(discovery).not.toHaveBeenCalled();
      expect(policy).not.toHaveBeenCalled(); expect(revision).not.toHaveBeenCalled();
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
      expect(await as(A, h => h.groupProjectHost.get(id))).toMatchObject({ name: 'Launch', seq: before });
      expect(await as(A, async () => fsp.access(A.paths!.networkAppliedPath()).then(() => true, () => false))).toBe(false);
      // Own-host operations still use the local path without network admission.
      await as(A, h => h.groupProjectHost.update(id, { name: 'local update' }));
      expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('local update');
    });

    it.each(authors)('%s author: normalized authenticated sender, gate and durable policy revision name the same foreign principal', async form => {
      const id = await sharedProject(), who = `builder@${B.fp}`, gate = await setup(id, who);
      const revision = await as(A, async () => A.grants!.getAgentGrantRevision(who));
      expect(revision).not.toBe('legacy');
      const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'one foreign effect' }, authorFor(form));
      const sendValidated = () => as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp.toUpperCase(), readWriteRequest(wire({ v: 1, writes: [write] })), admission().authority));
      const first = await sendValidated(); expect(first.results[0].status).toBe('applied');
      expect(await sendValidated()).toEqual(first);
      expect(gate).toHaveBeenCalledOnce(); expect(gate.mock.calls[0][0]).toMatchObject({ machine: B.fp, address: who, isMember: true });
      const saved = JSON.parse(await as(A, async () => fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
      expect(saved.items[0]).toMatchObject({ machine: B.fp, provenance: { policyRevision: revision, phase: 'settled' } });
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'one foreign effect')).toHaveLength(1);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });

    it.each(authors)('%s author: a host-local same-id member/grant cannot authorize the foreign principal', async form => {
      const id = await sharedProject(), gate = await setup(id, 'builder');
      const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'not local' }, authorFor(form));
      expect((await send(write, admission().authority)).results[0].status).toBe('refused');
      expect(gate.mock.calls[0][0]).toMatchObject({ address: `builder@${B.fp}`, isMember: false });
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });

    it.each(authors.flatMap(form => ['local', 'foreign'].map(changed => ({ form, changed }))))('$form author: deferred discovery checks the $changed revision independently', async ({ form, changed }) => {
      const id = await sharedProject(), who = `builder@${B.fp}`, gate = await setup(id, who);
      const host = A.host!.groupProjectHost, resolve = host.resolveMembers.bind(host);
      const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'revision boundary' }, authorFor(form));
      const before = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
      const spy = vi.spyOn(host, 'resolveMembers').mockImplementationOnce(async group => {
        const rows = await resolve(group);
        // Reapply identical scalar policy: only this principal's revision changes.
        await as(A, async () => A.grants!.updateAgentGrantChanges(changed === 'foreign' ? who : 'builder', old => old));
        return rows;
      });
      try { expect((await send(write, admission().authority)).results[0].status).toBe(changed === 'foreign' ? 'refused' : 'applied'); }
      finally { spy.mockRestore(); }
      expect(gate).toHaveBeenCalledTimes(changed === 'foreign' ? 0 : 1);
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).length).toBe(changed === 'foreign' ? 0 : 1);
      if (changed === 'foreign') expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(before);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });

    it.each(authors)('%s author: an allowed-but-replaced foreign membership cannot resume the original native Ask', async form => {
      const id = await sharedProject(), who = `builder@${B.fp}`; await setup(id, who);
      await as(A, async () => A.roles!.setGroupProjectRole(id, who, 'admin', 'ask'));
      const write = item(id, { op: 'update', fields: { name: 'membership replacement withheld' } }, authorFor(form));
      const pending = (await send(write, admission().authority)).results[0];
      if (pending.status !== 'needs_approval') throw new Error('missing original native Ask');
      await as(A, async h => {
        await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.find(entry => entry.address === who)!.addedAt = 'replacement'; });
        A.requests!.takeGrantRequest(pending.requestId, true); A.requests!.finishGrantAnswer(pending.requestId);
      });
      expect((await send(write, admission().authority)).results[0].status).toBe('refused');
      expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });

    it('cannot substitute the receiver-qualified id for the authenticated foreign author', async () => {
      const id = await sharedProject(), gate = await setup(id, 'builder');
      const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'forged host identity' }, { agentId: `builder@${A.fp}`, label: 'Builder' });
      expect((await send(write, admission().authority)).results[0]).toMatchObject({ status: 'refused', reason: 'An agent author must belong to the authenticated computer.' });
      expect(gate).not.toHaveBeenCalled(); expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    });
  });

  it('retires during actual member discovery before approval or sequence reservation', async () => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'original' }); }));
    const write = item(id, { op: 'post', sender: 'builder', topic: 'work', body: 'withheld' }, { agentId: 'builder', label: 'Builder' });
    const { live, authority } = admission();
    const host = A.host!.groupProjectHost;
    const resolve = host.resolveMembers.bind(host);
    const spy = vi.spyOn(host, 'resolveMembers').mockImplementationOnce(async group => { const rows = await resolve(group); live.operation = false; return rows; });
    const seq = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    try { expect((await send(write, authority)).results[0].status).toBe('refused'); }
    finally { spy.mockRestore(); }
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(seq);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
  });

  it('keeps the original pairing across a native Ask answer and denies a replacement with valid membership', async () => {
    const id = await sharedProject();
    const who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'ask');
      h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const write = item(id, { op: 'update', fields: { name: 'not saved by replacement' } }, { agentId: 'builder', label: 'Builder' });
    const { live, authority } = admission();
    const pending = (await send(write, authority)).results[0];
    expect(pending.status).toBe('needs_approval');
    if (pending.status !== 'needs_approval') throw new Error('no native pending request');
    live.operation = false;
    await as(A, async () => { A.requests!.takeGrantRequest(pending.requestId, true); A.requests!.finishGrantAnswer(pending.requestId); });
    await expect(send(write, admission('replacement-pairing').authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).explicit.some(entry => entry.address === who)).toBe(true);
    expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
  });

  it('continues a native Ask only once under unchanged original authority and a fresh request', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'ask'); h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const write = item(id, { op: 'update', fields: { name: 'Reviewed' } }, { agentId: 'builder', label: 'Builder' });
    const pending = (await send(write, admission().authority)).results[0];
    if (pending.status !== 'needs_approval') throw new Error('no native pending request');
    await as(A, async () => { A.requests!.takeGrantRequest(pending.requestId, true); A.requests!.finishGrantAnswer(pending.requestId); });
    const completed = await send(write, admission().authority);
    expect(completed.results[0].status).toBe('applied');
    expect(await send(write, admission().authority)).toEqual(completed);
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Reviewed');
  });

  it('refuses an original Ask after a policy change and admits only a fresh operation under the new grant', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'ask'); h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const original = item(id, { op: 'update', fields: { name: 'old policy must not run' } }, { agentId: 'builder', label: 'Builder' });
    expect((await send(original, admission().authority)).results[0].status).toBe('needs_approval');
    await as(A, async () => A.roles!.setGroupProjectRole(id, who, 'admin', 'allow'));
    await expect(send(original, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect((await send({ ...original, id: 'fresh-policy-intent', write: { op: 'update', fields: { name: 'fresh policy operation' } } }, admission().authority)).results[0].status).toBe('applied');
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('fresh policy operation');
  });

  it('keeps original recipient grants through deferred discovery, rather than adopting a later policy', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow'); h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const host = A.host!.groupProjectHost, resolve = host.resolveMembers.bind(host);
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(r => { entered = r; }), barrier = new Promise<void>(r => { release = r; });
    const spy = vi.spyOn(host, 'resolveMembers').mockImplementationOnce(async group => { const rows = await resolve(group); entered(); await barrier; return rows; });
    const write = item(id, { op: 'update', fields: { name: 'withheld after grant retirement' } }, { agentId: 'builder', label: 'Builder' });
    const before = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    const pending = send(write, admission().authority);
    try {
      await ready;
      await as(A, async () => { await A.roles!.setGroupProjectRole(id, who, 'admin', 'off'); await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow'); });
      release(); expect((await pending).results[0].status).toBe('refused');
    } finally { release(); spy.mockRestore(); }
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(before);
    expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
  });

  it('rejects a replaced member source after native approval even when the address is still a member', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'admin', 'ask'); h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const write = item(id, { op: 'update', fields: { name: 'withheld after membership replacement' } }, { agentId: 'builder', label: 'Builder' });
    const pending = (await send(write, admission().authority)).results[0];
    if (pending.status !== 'needs_approval') throw new Error('no native pending request');
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.find(entry => entry.address === who)!.addedAt = 'replacement'; });
      A.requests!.takeGrantRequest(pending.requestId, true); A.requests!.finishGrantAnswer(pending.requestId);
    });
    expect((await send(write, admission().authority)).results[0].status).toBe('refused');
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
  });

  it('does not execute again after the actual control receipt TTL has elapsed', async () => {
    const id = await sharedProject();
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'survives control expiry once' });
    const first = await send(write, admission().authority);
    const { SEEN_TTL_MS } = await import('./annex-control');
    const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now + SEEN_TTL_MS + 1);
    try { expect(await send(write, admission().authority)).toEqual(first); }
    finally { clock.mockRestore(); }
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'survives control expiry once')).toHaveLength(1);
  });

  it('stops native post preparation after reservation, reports possible partial work and never repeats it', async () => {
    const id = await sharedProject();
    const board = A.bulletin!.getBulletinBoard(id);
    const post = board.postMessage.bind(board);
    const { live, authority } = admission();
    const spy = vi.spyOn(board, 'postMessage').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return post(...args); });
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'not posted' });
    const initial = (await as(A, h => h.groupProjectHost.get(id)))!.seq!;
    try { await expect(send(write, authority)).rejects.toMatchObject({ code: 'outcome_unknown', message: expect.stringContaining('sequence') }); } finally { spy.mockRestore(); }
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(initial + 1);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(initial + 1);
  });

  it.each(['host.json', 'membership.json'])('fences actual atomic %s replacement after its staging await', async (file) => {
    const id = await sharedProject();
    const beforeSeq = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    const beforeMembership = await as(A, h => h.groupProjectHost.getMembership(id));
    const { live, authority } = admission();
    const spy = retireAfterSync(file, () => { live.request = false; });
    const op: WriteOp = file === 'host.json' ? { op: 'post', sender: 'user', topic: 'work', body: 'not posted' }
      : { op: 'membership', patch: { addExplicit: [{ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'new' }], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {} } };
    try { await expect(send(item(id, op), authority)).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { spy.mockRestore(); }
    expect(await as(A, h => h.groupProjectHost.getMembership(id))).toEqual(beforeMembership);
    if (file === 'host.json') expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(beforeSeq);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
  });

  it.each(['post', 'delete-message', 'delete-topic', 'topic-protection', 'record', 'inbox-owner'] as const)('fences the final native %s change after preparation', async (effect) => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.post(id, 'user', 'work', 'seed'));
    const board = A.bulletin!.getBulletinBoard(id);
    const before = await as(A, h => h.groupProjectHost.readTopic(id, 'work'));
    const { live, authority } = admission();
    let op: WriteOp;
    let restore: () => void;
    if (effect === 'record') {
      op = { op: 'update', fields: { name: 'withheld' } };
      const native = A.registry!.groupProjectRegistry.update.bind(A.registry!.groupProjectRegistry);
      restore = vi.spyOn(A.registry!.groupProjectRegistry, 'update').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    } else if (effect === 'topic-protection') {
      op = { op: 'setTopicProtected', topic: 'work', isProtected: true };
      const native = board.setTopicProtected.bind(board);
      restore = vi.spyOn(board, 'setTopicProtected').mockImplementationOnce((...args) => { live.request = false; return native(...args); }).mockRestore;
    } else if (effect === 'inbox-owner') {
      op = { op: 'ensureInbox', agentName: 'late', address: `builder@${B.fp}` };
      const native = board.claimInbox.bind(board);
      restore = vi.spyOn(board, 'claimInbox').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    } else if (effect === 'delete-message') {
      op = { op: 'deleteMessage', topic: 'work', messageId: before[0].id };
      const native = board.deleteMessage.bind(board);
      restore = vi.spyOn(board, 'deleteMessage').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    } else if (effect === 'delete-topic') {
      op = { op: 'deleteTopic', topic: 'work' };
      const native = board.deleteTopic.bind(board);
      restore = vi.spyOn(board, 'deleteTopic').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    } else {
      op = { op: 'post', sender: 'user', topic: 'work', body: 'withheld' };
      const native = board.postMessage.bind(board);
      restore = vi.spyOn(board, 'postMessage').mockImplementationOnce(async (...args) => { await Promise.resolve(); live.request = false; return native(...args); }).mockRestore;
    }
    try { await expect(send(item(id, op), authority)).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { restore(); }
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual(before);
    expect(board.isTopicProtected('work')).toBe(false);
    expect(await board.inboxOwner('inbox-late')).toBeUndefined();
    expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
  });

  it('reports membership already saved when late role cleanup retires, without retrying cleanup', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'old' }); });
      await A.roles!.setGroupProjectRole(id, who, 'lead', 'allow'); await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow');
    });
    const { live, authority } = admission();
    // Each simulated computer has its own module graph. Keep the host's late
    // dynamic cleanup import in that same graph, as it is in the real process.
    vi.doMock('./group-project-roles', () => A.roles!);
    const spy = retireAfterSync('agent-grants.json', () => { live.request = false; });
    const write = item(id, { op: 'membership', patch: { addExplicit: [], removeExplicit: [who], addExcluded: [], removeExcluded: [], set: {} } });
    try { await expect(send(write, authority)).rejects.toMatchObject({ code: 'outcome_unknown', message: expect.stringContaining('membership') }); } finally { spy.mockRestore(); vi.doUnmock('./group-project-roles'); }
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).explicit.some(entry => entry.address === who)).toBe(false);
    expect(await as(A, async () => A.roles!.roleModeOf(who, id, 'admin'))).toBe('allow');
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(await as(A, async () => A.roles!.roleModeOf(who, id, 'admin'))).toBe('allow');
  });

  it('refuses a detached late continuation and a different group instead of falling back to an ordinary local write', async () => {
    const id = await sharedProject();
    const other = await as(A, h => h.groupProjectHost.create('Other', network));
    const board = A.bulletin!.getBulletinBoard(id), otherBoard = A.bulletin!.getBulletinBoard(other.id);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let late!: Promise<unknown>;
    await as(A, async () => A.authority!.withGroupWriteScope({ groupProjectId: id, active: true, effects: new Set(), check: () => {} }, async () => {
      await expect(otherBoard.postMessage('user', 'work', 'escaped target')).rejects.toThrow('another target');
      late = barrier.then(() => board.postMessage('user', 'work', 'escaped lifetime'));
    }));
    const refused = expect(late).rejects.toThrow('retired'); release(); await refused;
    expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    expect(await as(A, h => h.groupProjectHost.readTopic(other.id, 'work'))).toEqual([]);
  });

  it('keeps a recovered legacy post unknown when durability fails, even without a new native effect', async () => {
    const id = await sharedProject();
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'legacy post before lost receipt' });
    const { createHash } = await import('crypto');
    const messageId = `msg_${Date.parse(write.queuedAt)}_${createHash('sha256').update(`${B.fp}\u0000${write.id}`).digest('hex').slice(0, 12)}`;
    // Actual state of an older host interrupted after its board write but before saving its receipt.
    await as(A, async h => {
      await h.groupProjectHost.post(id, 'user', 'work', 'legacy post before lost receipt', { messageId });
      await h.groupProjectHost.flushBoards();
    });
    const board = A.bulletin!.getBulletinBoard(id);
    const flush = vi.spyOn(board, 'flush').mockRejectedValueOnce(new Error('durability unavailable'));
    try { await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { flush.mockRestore(); }
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(row => row.id === messageId)).toHaveLength(1);
  });

  it('clears write authority for host/registry/app listeners and their promises/timers, preserving normal local queues', async () => {
    const id = await sharedProject();
    const other = await as(A, h => h.groupProjectHost.create('Independent', network));
    const tasks: Promise<unknown>[] = [];
    const snapshots: unknown[] = [];
    let hostSeen = false, registrySeen = false, eventSeen = false;
    const later = (timer: boolean, operation: () => Promise<unknown>) => {
      const task = (timer ? new Promise<void>(resolve => { setTimeout(resolve, 0); }) : Promise.resolve()).then(async () => {
        snapshots.push(A.authority!.currentGroupWriteScope(id));
        return operation();
      });
      void task.catch(() => undefined); tasks.push(task);
    };
    // Whichever listener's update changes the registry first queues the registry
    // timer, perhaps after the wait began, so wait for the list as it grows (#4653).
    const settle = async (from = 0) => { for (let i = from; i < tasks.length; i++) await tasks[i]; };
    const stopHost = A.host!.groupProjectHost.onChange(change => {
      if (change.groupProjectId !== id || change.part !== 'board' || hostSeen) return;
      hostSeen = true;
      later(false, () => A.host!.groupProjectHost.update(id, { description: 'ordinary queued listener' }));
    });
    const stopRegistry = A.registry!.groupProjectRegistry.onChange(() => {
      if (registrySeen) return; registrySeen = true;
      later(true, () => A.host!.groupProjectHost.update(other.id, { description: 'registry timer' }));
    });
    const stopEvent = A.events!.onAppEvent(event => {
      if (event.type !== 'group_project.message_posted' || event.groupProjectId !== id || eventSeen) return;
      eventSeen = true;
      later(true, () => A.host!.groupProjectHost.update(other.id, { instructions: 'app event timer' }));
    });
    const update = A.registry!.groupProjectRegistry.update.bind(A.registry!.groupProjectRegistry);
    const spy = vi.spyOn(A.registry!.groupProjectRegistry, 'update').mockImplementation(async (group, fields) => {
      if (fields.description === 'ordinary queued listener') {
        const ledger = JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8'));
        expect(ledger.items.find((row: { id: string }) => row.id === 'fenced-write').provenance.phase).toBe('settled');
      }
      return update(group, fields);
    });
    try {
      expect((await send(item(id, { op: 'post', sender: 'user', topic: 'work', body: 'event origin' }), admission().authority)).results[0].status).toBe('applied');
      await settle();
      expect([hostSeen, registrySeen, eventSeen]).toEqual([true, true, true]);
      expect(snapshots).toEqual([undefined, undefined, undefined]);
      expect(await as(A, h => h.groupProjectHost.get(id))).toMatchObject({ description: 'ordinary queued listener' });
      expect(await as(A, h => h.groupProjectHost.get(other.id))).toMatchObject({ description: 'registry timer', instructions: 'app event timer' });
      // Exercise registry.markDirty dispatch inside another actual fenced write, not only a later local reaction.
      const previous = tasks.length; registrySeen = false;
      expect((await send({ ...item(id, { op: 'update', fields: { description: 'fenced registry update' } }), id: 'registry-write' }, admission().authority)).results[0].status).toBe('applied');
      await settle(previous);
      expect(registrySeen).toBe(true); expect(snapshots.every(scope => scope === undefined)).toBe(true);
    } finally { stopHost(); stopRegistry(); stopEvent(); spy.mockRestore(); }
  });

  it('clears operation-listener and direct app-event authority for deferred ordinary local writes', async () => {
    const id = await sharedProject();
    const local = await as(B, h => h.groupProjectHost.create('Local status reaction'));
    const tasks: Promise<unknown>[] = [];
    let once = false;
    const stop = B.host!.groupProjectHost.onOperationsChanged(group => {
      if (group !== id || once) return; once = true;
      const task = Promise.resolve().then(async () => {
        expect(B.authority!.currentGroupWriteScope(id)).toBeUndefined();
        await B.host!.groupProjectHost.update(local.id, { description: 'ordinary status listener' });
      });
      void task.catch(() => undefined); tasks.push(task);
    });
    const stopEvent = B.events!.onAppEvent(event => {
      if (event.type !== 'actions.changed') return;
      const task = new Promise<void>(resolve => { setTimeout(resolve, 0); }).then(async () => {
        expect(B.authority!.currentGroupWriteScope(id)).toBeUndefined();
        await B.host!.groupProjectHost.update(local.id, { instructions: 'ordinary direct app reaction' });
      });
      void task.catch(() => undefined); tasks.push(task);
    });
    try {
      await as(B, async h => B.authority!.withGroupWriteScope({ groupProjectId: id, active: true, effects: new Set(), check: () => {} }, async () => {
        B.events!.publishAppEvent({ type: 'actions.changed' });
        await h.groupProjectHost.post(id, 'user', 'work', 'status origin');
      }));
      await Promise.all(tasks);
      expect(once).toBe(true);
      expect(await as(B, h => h.groupProjectHost.get(local.id))).toMatchObject({ description: 'ordinary status listener', instructions: 'ordinary direct app reaction' });
    } finally { stop(); stopEvent(); }
  });

  it('finishes verified self-departure by removing lead and admin without resurrecting them on rejoin', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'lead', 'allow'); await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow');
      h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    vi.doMock('./group-project-roles', () => A.roles!);
    try {
      const write = item(id, { op: 'membership', patch: { addExplicit: [], removeExplicit: [who], addExcluded: [], removeExcluded: [], set: {} } }, { agentId: 'builder', label: 'Builder' });
      expect((await send(write, admission().authority)).results[0].status).toBe('applied');
      expect((await as(A, h => h.groupProjectHost.getMembership(id))).explicit.some(entry => entry.address === who)).toBe(false);
      for (const role of ['lead', 'admin'] as const) expect(await as(A, async () => A.roles!.roleModeOf(who, id, role))).toBe('off');
      await as(A, h => h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'rejoined' }); }));
      for (const role of ['lead', 'admin'] as const) expect(await as(A, async () => A.roles!.roleModeOf(who, id, role))).toBe('off');
      const attempt = { ...item(id, { op: 'update', fields: { name: 'not admin after rejoin' } }, { agentId: 'builder', label: 'Builder' }), id: 'new-after-rejoin' };
      expect((await send(attempt, admission().authority)).results[0].status).toBe('refused');
      expect((await as(A, h => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    } finally { vi.doUnmock('./group-project-roles'); }
  });

  it('stops between self-departure role reductions when the original request retires and reports partial effects', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'original' }); });
      await A.roles!.setGroupProjectRole(id, who, 'lead', 'allow'); await A.roles!.setGroupProjectRole(id, who, 'admin', 'allow');
      h.groupProjectHost.setRemoteWriteGate(A.gate!.remoteGroupProjectGrantGate);
    });
    const { live, authority } = admission(), rename = fs.promises.rename;
    vi.doMock('./group-project-roles', () => A.roles!);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      const result = await rename(from, to);
      if (String(to).startsWith(A.home) && path.basename(String(to)) === 'agent-grants.json') live.request = false;
      return result;
    });
    const write = item(id, { op: 'membership', patch: { addExplicit: [], removeExplicit: [who], addExcluded: [], removeExcluded: [], set: {} } }, { agentId: 'builder', label: 'Builder' });
    try { await expect(send(write, authority)).rejects.toMatchObject({ code: 'outcome_unknown' }); }
    finally { spy.mockRestore(); vi.doUnmock('./group-project-roles'); }
    expect(await as(A, async () => A.roles!.roleModeOf(who, id, 'lead'))).toBe('off');
    expect(await as(A, async () => A.roles!.roleModeOf(who, id, 'admin'))).toBe('allow');
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).explicit.some(entry => entry.address === who)).toBe(false);
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
  });

  it('write clock: retains an admissible future-skew receipt across TTL housekeeping and restart without another effect', async () => {
    const ttl = 7 * 24 * 60 * 60_000, start = Date.now();
    const id = await sharedProject();
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'clock original effect' }), queuedAt: new Date(start + 30_000).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const read = () => as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
    const tick = async (at: number, suffix: string) => {
      clock.mockReturnValue(at);
      const fresh = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: suffix }), id: suffix, queuedAt: new Date(at).toISOString() };
      expect((await send(fresh, admission().authority)).results[0].status).toBe('applied');
    };
    try {
      const first = await send(original, admission().authority); expect(first.results[0].status).toBe('applied');
      await tick(start + ttl + 15_000, 'housekeeping-in-skew-gap');
      expect((await read()).items.some((row: { id: string }) => row.id === original.id)).toBe(true);
      expect(await send(original, admission().authority)).toEqual(first);
      await as(A, async () => { A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A)); });
      expect(await send(original, admission().authority)).toEqual(first);
      await tick(start + ttl + 59_999, 'before-safe-retention-boundary');
      expect((await read()).items.some((row: { id: string }) => row.id === original.id)).toBe(true);
      await tick(start + ttl + 60_000, 'at-safe-retention-boundary');
      expect((await read()).items.some((row: { id: string }) => row.id === original.id)).toBe(false);
      await expect(send(original, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'clock original effect')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it.each([30_001, 60_000])('write clock: refuses sender ahead by %sms deterministically before a claim or native effect', async offset => {
    const id = await sharedProject(), start = Date.now(), before = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'future not admitted' }), queuedAt: new Date(start + offset).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const result = await send(original, admission().authority);
      expect(result.results).toEqual([{ id: original.id, status: 'refused', reason: expect.stringContaining('clock') }]);
      expect(await as(A, async () => fs.existsSync(A.paths!.networkAppliedPath()))).toBe(false);
      expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(before);
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
      expect(await as(A, async () => A.requests!.listGrantRequests())).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it.each([-30_000, 0, 30_000])('write clock: preserves accepted %sms timestamp boundary and duplicate identity', async offset => {
    const id = await sharedProject(), start = Date.now();
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'accepted clock effect' }), queuedAt: new Date(start + offset).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const first = await send(original, admission().authority); expect(first.results[0].status).toBe('applied');
      expect(await send(original, admission().authority)).toEqual(first);
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'accepted clock effect')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it('write clock: keeps legacy admission and legacy receipt TTL behavior unchanged', async () => {
    const id = await sharedProject(), start = Date.now(), ttl = 7 * 24 * 60 * 60_000;
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'legacy clock effect' }), queuedAt: new Date(start + 60_000).toISOString() };
    const legacy = (write: QueuedWrite) => as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, { v: 1, writes: [write] }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const first = await legacy(original); expect(first.results[0].status).toBe('applied'); expect(await legacy(original)).toEqual(first);
      const initial = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
      const retiredAt = Date.parse(initial.items[0].at) + ttl + 1;
      clock.mockReturnValue(retiredAt);
      const fresh = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'legacy housekeeping' }), id: 'legacy-fresh', queuedAt: new Date(retiredAt).toISOString() };
      expect((await legacy(fresh)).results[0].status).toBe('applied');
      const receipts = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
      expect(receipts.items.some((row: { id: string }) => row.id === original.id)).toBe(false);
      await expect(legacy(original)).rejects.toMatchObject({ code: 'outcome_unknown' });
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'legacy clock effect')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it.each(['invalid', 'expired'] as const)('write clock: keeps %s provenance uncertain instead of claiming a new write', async kind => {
    const id = await sharedProject(), start = Date.now(), ttl = 7 * 24 * 60 * 60_000;
    const write = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'not admitted' }), queuedAt: kind === 'invalid' ? 'not-a-time' : new Date(start - ttl).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
      expect(await as(A, async () => fs.existsSync(A.paths!.networkAppliedPath()))).toBe(false);
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('write clock: a pre-claim skew refusal leaves later valid work in the same batch available', async () => {
    const id = await sharedProject(), start = Date.now();
    const bad = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'bad clock' }), queuedAt: new Date(start + 30_001).toISOString() };
    const good = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'fresh valid clock' }), id: 'fresh-valid', queuedAt: new Date(start).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const result = await as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, { v: 1, writes: [bad, good] }, admission().authority));
      expect(result.results.map(row => row.status)).toEqual(['refused', 'applied']);
      const receipts = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
      expect(receipts.items.map((row: { id: string }) => row.id)).toEqual([good.id]);
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(post => post.body)).toEqual(['fresh valid clock']);
    } finally { clock.mockRestore(); }
  });

  it('write clock: the actual connected sender settles a host skew refusal without retaining an unknown claim', async () => {
    const id = await sharedProject();
    const sendWrites = vi.fn(async (_machine: string, writes: unknown[]) => {
      const result = await as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes })), admission().authority));
      return readWriteResponse(wire(result));
    });
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    // The sender uses a fresh Date; host admission reads Date.now. No process or live peer is involved.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60_000);
    try {
      await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'not admitted for skew'))).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('clock') });
      expect(sendWrites).toHaveBeenCalledOnce();
      const operations = await as(B, h => h.groupProjectHost.operations(id));
      expect(operations.operations).toHaveLength(1); expect(operations.operations[0].outcome.status).toBe('refused');
      const outbox = await as(B, async () => JSON.parse(await fsp.readFile(B.paths!.networkOutboxPath(), 'utf8')));
      expect(outbox.items).toEqual([]);
      await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(sendWrites).toHaveBeenCalledOnce();
      expect(await as(A, async () => fs.existsSync(A.paths!.networkAppliedPath()))).toBe(false);
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('write clock: a host rollback cannot label an already-applied identity as a definite pre-claim refusal', async () => {
    const id = await sharedProject(), start = Date.now();
    const original = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'effect before rollback' }), queuedAt: new Date(start).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const first = await send(original, admission().authority); expect(first.results[0].status).toBe('applied');
      clock.mockReturnValue(start - 30_001);
      await expect(send(original, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown', message: expect.stringContaining('may have been admitted') });
      clock.mockReturnValue(start);
      expect(await send(original, admission().authority)).toEqual(first);
      // An evicted receipt's persisted barrier is also evidence of possible prior admission.
      await as(A, async () => {
        const file = A.paths!.networkAppliedPath(), saved = JSON.parse(await fsp.readFile(file, 'utf8'));
        saved.items = saved.items.filter((row: { id: string }) => row.id !== original.id);
        saved.watermarks = { [B.fp]: Date.parse(original.queuedAt) };
        await fsp.writeFile(file, JSON.stringify(saved));
        A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A));
      });
      clock.mockReturnValue(start - 30_001);
      await expect(send(original, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown', message: expect.stringContaining('may have been admitted') });
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'effect before rollback')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it('evicts settled receipts atomically with sender watermarks, permits safe out-of-order/equal-time new work and retains uncertain claims', async () => {
    const id = await sharedProject(), old = Date.now() - 60_000;
    const first = { ...item(id, { op: 'post', sender: 'user', topic: 'work', body: 'old real effect' }), queuedAt: new Date(old).toISOString() };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(old);
    try { expect((await send(first, admission().authority)).results[0].status).toBe('applied'); }
    finally { clock.mockRestore(); }
    const { createHash } = await import('crypto'), { canonical } = await import('../../shared/canonical');
    const protectedBody = { ...first, id: 'protected-unknown', queuedAt: new Date(old - 1).toISOString() };
    await as(A, async () => {
      const file = A.paths!.networkAppliedPath(), saved = JSON.parse(await fsp.readFile(file, 'utf8')), base = saved.items[0];
      const uncertain = { ...base, id: protectedBody.id, queuedAt: protectedBody.queuedAt, at: new Date(old - 1).toISOString(),
        result: { id: protectedBody.id, status: 'refused', reason: 'unknown fixture claim' },
        provenance: { ...base.provenance, payloadHash: createHash('sha256').update(canonical(protectedBody)).digest('hex'), phase: 'uncertain' } };
      saved.items = [base, uncertain, ...Array.from({ length: 1998 }, (_, n) => ({ ...base,
        id: `settled-fixture-${n}`, queuedAt: new Date(old + n + 1).toISOString(), at: new Date(old + n + 1).toISOString(),
        result: { ...base.result, id: `settled-fixture-${n}` }, provenance: { ...base.provenance, payloadHash: `fixture-${n}`, phase: 'settled' } }))];
      await fsp.writeFile(file, JSON.stringify(saved));
      A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A));
    });
    const fresh = (key: string, time: number) => ({ ...item(id, { op: 'post', sender: 'user', topic: 'work', body: key }), id: key, queuedAt: new Date(time).toISOString() });
    expect((await send(fresh('new-equal-first', old + 500), admission().authority)).results[0].status).toBe('applied');
    await expect(send(first, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    // Same-time IDs are legitimate above the retired barrier; global newest-time ordering would reject the next call incorrectly.
    expect((await send(fresh('new-equal-second', old + 500), admission().authority)).results[0].status).toBe('applied');
    expect((await send(fresh('new-out-of-order', old + 300), admission().authority)).results[0].status).toBe('applied');
    await expect(send(fresh('unknown-behind-barrier', old + 1), admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    await expect(send(fresh('unknown-equal-barrier', old + 2), admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    await expect(send(protectedBody, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    let saved = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
    expect(saved.items).toHaveLength(2000); expect(saved.watermarks[B.fp]).toBe(old + 2);
    expect(saved.items.find((row: { id: string }) => row.id === 'protected-unknown').provenance.phase).toBe('uncertain');
    const third = Array(16).fill('cc').join(':');
    A.host!.groupProjectHost.setNetworkLink({ ...linkFor(A), isMember: machine => machine === third || linkFor(A).isMember(machine) });
    expect((await as(A, h => h.groupProjectHost.applyRemoteWrites(third, { v: 1, writes: [fresh('different-sender-old-time', old)] }, admission().authority))).results[0].status).toBe('applied');
    await as(A, async () => { A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A)); });
    await expect(send(first, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    saved = await as(A, async () => JSON.parse(await fsp.readFile(A.paths!.networkAppliedPath(), 'utf8')));
    expect(saved.watermarks[B.fp]).toBeGreaterThanOrEqual(old + 2);
    expect(saved.items.some((row: { id: string }) => row.id === 'protected-unknown')).toBe(true);
    const posts = await as(A, h => h.groupProjectHost.readTopic(id, 'work'));
    expect(posts.map(row => row.body)).toEqual(['old real effect', 'new-equal-first', 'new-equal-second', 'new-out-of-order', 'different-sender-old-time']);
  });

  it('refuses capacity with only protected receipts and rejects replacement pairing before any claim', async () => {
    const id = await sharedProject();
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'original once' });
    await send(write, admission().authority);
    await as(A, async () => {
      const file = A.paths!.networkAppliedPath(), saved = JSON.parse(await fsp.readFile(file, 'utf8')), base = saved.items[0];
      saved.items = Array.from({ length: 2000 }, (_, n) => ({ ...base, id: n ? `protected-${n}` : base.id,
        result: { id: n ? `protected-${n}` : base.id, status: 'refused', reason: 'unknown' }, provenance: { ...base.provenance, phase: n % 2 ? 'uncertain' : 'claimed' } }));
      await fsp.writeFile(file, JSON.stringify(saved));
      A.host!.groupProjectHost._resetForTesting(); A.host!.groupProjectHost.setNetworkLink(linkFor(A));
    });
    const before = await as(A, async () => fsp.readFile(A.paths!.networkAppliedPath(), 'utf8'));
    const seq = (await as(A, h => h.groupProjectHost.get(id)))!.seq;
    const response = await send({ ...write, id: 'new-at-capacity', write: { op: 'post', sender: 'user', topic: 'work', body: 'not started' } }, admission().authority);
    expect(response.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('pending or uncertain') });
    await expect(send(write, admission('replacement-pairing').authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(await as(A, async () => fsp.readFile(A.paths!.networkAppliedPath(), 'utf8'))).toBe(before);
    expect((await as(A, h => h.groupProjectHost.get(id)))!.seq).toBe(seq);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['original once']);
  });

  it('retains a durable non-replayable claim when final receipt persistence fails after a post', async () => {
    const id = await sharedProject();
    const rename = fs.promises.rename;
    let saves = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).startsWith(A.home) && path.basename(String(to)) === 'network-applied.json' && ++saves === 2) throw new Error('settlement unavailable');
      return rename(from, to);
    });
    const write = item(id, { op: 'post', sender: 'user', topic: 'work', body: 'survives lost receipt' });
    try { await expect(send(write, admission().authority)).rejects.toThrow('settlement unavailable'); }
    finally { spy.mockRestore(); }
    await expect(send(write, admission().authority)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(post => post.body === 'survives lost receipt')).toHaveLength(1);
  });
});
