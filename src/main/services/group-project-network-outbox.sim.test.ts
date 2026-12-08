/**
 * Network group projects (#3363), split for #4526: a copy's outbox, its
 * contiguous batches and the durable uncertain claims it keeps.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, B, as, down, linkFor, registerNetworkSimHooks, sharedProject, wire,
} from './__tests__/group-project-network-sim';
import { readWriteRequest, readWriteResponse } from '../../shared/group-project-network';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { QueuedWrite } from '../../shared/group-project-network';
import type { GroupWriteAuthority } from './group-project-write-authority';

registerNetworkSimHooks();

describe('contiguous group outbox batches', () => {
  const stored = () => as(B, async () => JSON.parse(await fsp.readFile(B.paths!.networkOutboxPath(), 'utf8')).items as Array<QueuedWrite & { attempt?: { batchId: string; payloadHash: string } }>);
  const authority: GroupWriteAuthority = { key: 'outbox-batch-pairing', assertRequest: () => {}, assertOperation: () => {} };
  const receive = async (_host: string, writes: QueuedWrite[]) => readWriteResponse(wire(await as(A, h =>
    h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes })), authority))));
  const submit = (id: string, body: string, agent = false) => as(B, h => h.groupProjectHost.post(id, agent ? 'builder' : 'user', 'work', body,
    agent ? { author: { agentId: 'builder', label: 'Builder' } } : undefined));
  const memberProject = async () => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'x' });
    }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    return id;
  };

  it('flushes a contiguous author run in order, caps batches at 20 and durably claims every original ID before send', async () => {
    const id = await sharedProject();
    down.add('Desk');
    for (let index = 0; index < 23; index++) await submit(id, `ordered-${index}`);
    const original = await stored();
    const batches: string[][] = [];
    const sendWrites = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      batches.push(writes.map(write => write.id));
      const saved = await stored();
      const claims = writes.map(write => saved.find(row => row.id === write.id)!.attempt);
      expect(claims.every(claim => claim?.batchId === claims[0]?.batchId)).toBe(true);
      expect(claims[0]).toMatchObject({ version: 1, host: A.fp, sourceMachine: B.fp, batchId: expect.any(String) });
      const { createHash } = await import('crypto');
      const { canonical } = await import('../../shared/canonical');
      expect(claims[0]?.payloadHash).toBe(createHash('sha256').update(canonical(writes)).digest('hex'));
      for (const write of writes) expect(write).toEqual((({ host: _host, ...item }) => item)(original.find(row => row.id === write.id)! as QueuedWrite & { host: string }));
      return receive(host, writes);
    });
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(batches.map(batch => batch.length)).toEqual([20, 3]);
    expect(batches.flat()).toEqual(original.map(row => row.id));
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(Array.from({ length: 23 }, (_, index) => `ordered-${index}`));
    expect(await stored()).toEqual([]);
  });

  it('does not reopen an author run after another author, while both lanes retain their order', async () => {
    const id = await memberProject();
    down.add('Desk');
    await submit(id, 'person first'); await submit(id, 'agent', true);
    await submit(id, 'person second'); await submit(id, 'person third');
    const original = await stored(), batches: string[][] = [];
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites: async (host, writes) => {
      batches.push(writes.map(write => write.id)); return receive(host, writes);
    } });
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(batches).toEqual([original.slice(0, 2).map(row => row.id), original.slice(2).map(row => row.id)]);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['person first', 'agent', 'person second', 'person third']);
  });

  it('stops an Ask lane inside the batch and across batches, leaves other authors available, and resumes only skipped entries', async () => {
    const id = await memberProject();
    down.add('Desk');
    await submit(id, 'agent first', true); await submit(id, 'agent second', true);
    await submit(id, 'person'); await submit(id, 'agent third', true);
    let approved = false;
    const gate = vi.fn((check: import('./group-project-host').RemoteWriteCheck) => approved ? undefined : ({ status: 'needs_approval' as const,
      requestId: `ask_${check.write.id}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const sendWrites = vi.fn(receive);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites });
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledTimes(1);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['person']);
    expect((await stored()).map(row => row.attempt)).toEqual([undefined, undefined, undefined]);
    approved = true;
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(2);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['person', 'agent first', 'agent second', 'agent third']);
    expect(await stored()).toEqual([]);
  });

  it('does not send a later batch from the lane after an ambiguous reply, including after reopening', async () => {
    const id = await sharedProject();
    down.add('Desk');
    for (let index = 0; index < 22; index++) await submit(id, `uncertain-${index}`);
    const original = await stored();
    const sendWrites = vi.fn(async (host: string, writes: QueuedWrite[]) => { await receive(host, writes); throw new Error('reply lost'); });
    const link = { ...linkFor(B), sendWrites, sync: async () => ({ v: 1 as const, projects: [], unchanged: [id], tombstones: [] }) };
    B.host!.groupProjectHost.setNetworkLink(link);
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink(link);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect(sendWrites.mock.calls[0][1].map(row => row.id)).toEqual(original.slice(0, 20).map(row => row.id));
    expect((await stored()).slice(20).map(row => row.attempt)).toEqual([undefined, undefined]);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work')))).toHaveLength(20);
  });

  it('the ordered receiver admits no later effect after an uncertain settlement inside a multi-item batch', async () => {
    const id = await sharedProject();
    down.add('Desk');
    await submit(id, 'first uncertain'); await submit(id, 'never reached'); await submit(id, 'also never reached');
    const sendWrites = vi.fn(receive);
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites,
      sync: async () => ({ v: 1 as const, projects: [], unchanged: [id], tombstones: [] }) });
    const rename = fs.promises.rename;
    let saves = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).startsWith(A.home) && path.basename(String(to)) === 'network-applied.json' && ++saves === 2) throw new Error('settlement unavailable');
      return rename(from, to);
    });
    down.delete('Desk');
    try { await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); }
    finally { spy.mockRestore(); }
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect(sendWrites.mock.calls[0][1]).toHaveLength(3);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['first uncertain']);
    expect((await stored()).every(row => row.attempt !== undefined)).toBe(true);
  });

  it.each([false, true])('never resends an interrupted claim or any later write in its lane (agent=%s)', async agent => {
    const id = await memberProject();
    const lost = vi.fn(async () => { throw new Error('unknown dispatch'); });
    const sync = async () => ({ v: 1 as const, projects: [], unchanged: [id], tombstones: [] });
    B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites: lost, sync });
    await expect(submit(id, 'interrupted', agent)).rejects.toMatchObject({ code: 'outcome_unknown' });
    const original = (await stored())[0];
    down.add('Desk');
    await submit(id, 'later one', agent); await submit(id, 'later two', agent); await submit(id, 'other author', !agent);
    const sendWrites = vi.fn(receive);
    B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink({ ...linkFor(B), sendWrites, sync });
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect(sendWrites.mock.calls[0][1]).toMatchObject([{ write: { body: 'other author' } }]);
    expect(await stored()).toHaveLength(3);
    expect((await stored())[0]).toEqual(original);
    expect((await stored()).slice(1).every(row => row.attempt === undefined)).toBe(true);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['other author']);
  });
});

describe('durable uncertain group outbox', () => {
  const stored = () => as(B, async () => JSON.parse(await fsp.readFile(B.paths!.networkOutboxPath(), 'utf8')).items);
  const reopen = () => { B.host!.groupProjectHost._resetForTesting(); B.host!.groupProjectHost.setNetworkLink(linkFor(B)); };

  it.each(['connected', 'flush'] as const)('%s send persists BEFORE POST and never posts again on reconnect or reopen after lost reply', async entry => {
    const id = await sharedProject();
    const real = linkFor(B), calls: QueuedWrite[][] = [];
    const sendWrites = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      calls.push(writes);
      const saved = await stored();
      expect(saved.find((row: QueuedWrite) => row.id === writes[0].id).attempt).toMatchObject({ version: 1, host: A.fp, sourceMachine: B.fp, batchId: expect.any(String), payloadHash: expect.any(String) });
      expect(Object.keys(writes[0]).sort()).toEqual(['author', 'groupProjectId', 'id', 'queuedAt', 'write']);
      await real.sendWrites(host, writes);
      throw new Error('reply lost after host applied');
    });
    const sync = vi.fn(async () => ({ v: 1 as const, projects: [], unchanged: [id], tombstones: [] }));
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites, sync });
    if (entry === 'flush') down.add('Desk');
    const submit = () => as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'lost answer'));
    if (entry === 'connected') await expect(submit()).rejects.toMatchObject({ code: 'outcome_unknown' });
    else { expect((await submit()).pending).toBeDefined(); down.delete('Desk'); await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); }
    // Force an inconclusive read: absence must not settle or requeue the claim.
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites, sync });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ outcome: { status: 'unknown' } }]);
    const original = (await stored())[0];
    reopen();
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites, sync });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect((await stored())[0]).toEqual(original);
    // An actual exact deterministic host record settles only its own operation.
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: original.id, outcome: { status: 'applied' } }]);
    expect(await stored()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(row => row.body === 'lost answer')).toHaveLength(1);
  });

  it('keeps interrupted pre-POST claims unknown, rejects field-only evidence, and accepts a fresh human edit with fresh provenance', async () => {
    const id = await sharedProject();
    const real = linkFor(B);
    const sendWrites = vi.fn(async () => { throw new Error('connection lost; dispatch unknown'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'same fields'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const original = (await stored())[0];
    // The host independently has the same content, but it does not identify this intent.
    await as(A, h => h.groupProjectHost.post(id, 'user', 'work', 'same fields'));
    reopen();
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sendWrites).toHaveBeenCalledTimes(1);
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: original.id, outcome: { status: 'unknown' } }]);
    const gate = vi.fn(() => undefined);
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const fresh = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      const saved = (await stored()).find((row: QueuedWrite) => row.id === writes[0].id);
      expect(saved.id).not.toBe(original.id);
      expect(saved.attempt.batchId).not.toBe(original.attempt.batchId);
      expect(saved.author).toEqual({ label: 'user' });
      return real.sendWrites(host, writes);
    });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: fresh });
    await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'fresh explicit human edit'));
    expect(fresh).toHaveBeenCalledTimes(1);
    // The native author policy admits the person, not an old agent approval.
    expect(gate).not.toHaveBeenCalled();
    expect(await stored()).toEqual([original]);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('retains unknown through host removal and preserves definitely unsent offline operations', async () => {
    const id = await sharedProject();
    const real = linkFor(B);
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: async () => { throw new Error('lost'); } });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unknown'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const unknown = (await stored())[0];
    down.add('Desk');
    expect((await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'offline'))).pending).toBeDefined();
    expect((await stored()).find((row: QueuedWrite) => row.id !== unknown.id).attempt).toBeUndefined();
    await as(B, h => h.groupProjectHost.machineRemoved(A.fp));
    expect(await stored()).toEqual([]);
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === unknown.id)).toMatchObject({ outcome: { status: 'unknown' }, settledAt: expect.any(String) });
  });
  it('makes unknown housekeeping dismissible and preserves its Unknown history without replay', async () => {
    const id = await sharedProject(), real = linkFor(B), post = vi.fn(async () => { throw new Error('lost inbox setup reply'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await expect(as(B, h => h.groupProjectHost.ensureInbox(id, 'Builder', 'builder'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const old = (await stored())[0];
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: old.id, op: 'ensureInbox', outcome: { status: 'unknown' } }]);
    await as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, () => {}));
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(post).toHaveBeenCalledTimes(1);
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: old.id, outcome: { status: 'unknown' }, settledAt: expect.any(String) }]);
  });

  it('does not charge unknown claims to unsent admission capacity', async () => {
    const id = await sharedProject(), real = linkFor(B);
    const post = vi.fn(async () => { throw new Error('lost'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unknown'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const original = (await stored())[0];
    await as(B, async () => fsp.writeFile(B.paths!.networkOutboxPath(), JSON.stringify({ version: 1, items: Array.from({ length: 200 }, (_, index) => ({ ...original, id: index ? `unknown-${index}` : original.id })) })));
    reopen(); down.add('Desk');
    const queued = await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'new definitely unsent'));
    expect(queued.pending).toBeDefined(); expect(await stored()).toHaveLength(201);
    expect((await as(B, h => h.groupProjectHost.get(id)))!.network!.waitingWrites).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('human dismissal durably archives Unknown, releases its lane and never reposts it after restart', async () => {
    const id = await sharedProject(), who = `builder@${B.fp}`, real = linkFor(B);
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => { draft.explicit.push({ address: who, kind: 'durable', addedAt: 'member' }); }));
    const sends: QueuedWrite[][] = [];
    const sendWrites = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      sends.push(writes);
      if (sends.length === 1) throw new Error('unknown first outcome');
      return real.sendWrites(host, writes);
    });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    const submit = (body: string) => as(B, h => h.groupProjectHost.post(id, 'builder', 'work', body, { author: { agentId: 'builder', label: 'Builder' } }));
    await expect(submit('old unknown')).rejects.toMatchObject({ code: 'outcome_unknown' });
    const old = (await stored())[0];
    await expect(as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, undefined as never))).rejects.toThrow('human_window_required');
    expect((await submit('fresh queued intent')).pending).toBeDefined(); expect(sendWrites).toHaveBeenCalledTimes(1);
    const fresh = (await stored()).find((row: QueuedWrite) => row.id !== old.id);
    await as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, () => {}));
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === old.id)).toMatchObject({ outcome: { status: 'unknown' }, settledAt: expect.any(String) });
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(sends.map(batch => batch.map(row => row.id))).toEqual([[old.id], [fresh.id]]);
    expect(fresh.id).not.toBe(old.id);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(row => row.body)).toEqual(['fresh queued intent']);
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(sendWrites).toHaveBeenCalledTimes(2);
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === old.id)?.outcome.status).toBe('unknown');
  });

  it.each(['history', 'release'] as const)('retains the original human window fence through actual %s persistence', async phase => {
    const id = await sharedProject(), real = linkFor(B), post = vi.fn(async () => { throw new Error('lost'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unknown'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const old = (await stored())[0]; let live = true;
    const open = fs.promises.open, file = phase === 'history' ? 'network-operations.json' : 'network-outbox.json';
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).startsWith(B.home) && String(args[0]).includes(file)) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); live = false; });
      }
      return handle;
    });
    try { await expect(as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, () => { if (!live) throw new Error('original window retired'); }))).rejects.toThrow(); }
    finally { spy.mockRestore(); }
    expect(await stored()).toEqual([old]);
    const status = (await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === old.id)!;
    expect(status.outcome.status).toBe('unknown');
    expect(!!status.settledAt).toBe(phase === 'release');
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(post).toHaveBeenCalledTimes(1);
    if (phase === 'release') expect(await stored()).toEqual([]);
  });

  it('archives unknown on actual replica deletion without manufacturing refusal or resubmitting', async () => {
    const id = await sharedProject(), real = linkFor(B), post = vi.fn(async () => { throw new Error('lost'); });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await expect(as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unknown'))).rejects.toMatchObject({ code: 'outcome_unknown' });
    const old = (await stored())[0];
    await as(A, h => h.groupProjectHost.delete(id));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    expect(await stored()).toEqual([]); expect(await as(B, h => h.groupProjectHost.get(id))).toBeNull();
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations).toMatchObject([{ id: old.id, outcome: { status: 'unknown' }, settledAt: expect.any(String) }]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(['lost', 'success'] as const)('keeps a dismissed in-flight outcome truthful after its late %s reply', async reply => {
    const id = await sharedProject(), real = linkFor(B);
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
    const post = vi.fn(async (host: string, writes: QueuedWrite[]) => {
      entered(); await barrier; const result = await real.sendWrites(host, writes);
      if (reply === 'lost') throw new Error('late reply lost'); return result;
    });
    B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    const pending = as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'one in-flight original'));
    void pending.catch(() => undefined); await ready;
    const old = (await stored())[0];
    await as(B, h => h.groupProjectHost.dismissUnknown(id, old.id, () => {})); release();
    if (reply === 'lost') await expect(pending).rejects.toMatchObject({ code: 'outcome_unknown' }); else await pending;
    expect((await as(B, h => h.groupProjectHost.operations(id))).operations.find(row => row.id === old.id)?.outcome.status).toBe(reply === 'lost' ? 'unknown' : 'applied');
    reopen(); B.host!.groupProjectHost.setNetworkLink({ ...real, sendWrites: post });
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp)); expect(post).toHaveBeenCalledTimes(1);
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).filter(row => row.body === 'one in-flight original')).toHaveLength(1);
  });

});
