/**
 * Network group projects (#3363), split for #4526: the author boundary,
 * startup and legacy migrations through a copy, the legacy message shim and
 * local provenance.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, B, as, down, refusals, registerNetworkSimHooks, sharedProject, wire,
} from './__tests__/group-project-network-sim';
import { readWriteRequest } from '../../shared/group-project-network';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { postLegacyGroupMessage } from './group-project-legacy-message';

registerNetworkSimHooks();

describe('author boundary (#3664)', () => {
  it('keeps per-write outcomes isolated across overlapping updates and never persists them', async () => {
    const id = await sharedProject();
    A.host!.groupProjectHost.setRemoteWriteGate(check =>
      check.write.write.op === 'update' && check.write.write.fields.name === 'Denied' ? 'denied' : undefined);
    down.add(A.name);
    const host = B.host!.groupProjectHost;
    const originalGet = host.get.bind(host);
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const readback = vi.spyOn(host, 'get').mockImplementationOnce(async projectId => {
      entered();
      await resume;
      return originalGet(projectId);
    });
    const first = as(B, h => h.groupProjectHost.update(id, { name: 'Denied' }, { author: { agentId: 'builder', label: 'user' } }));
    try {
      await reading;
      down.delete(A.name);
      await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
      const second = await as(B, h => h.groupProjectHost.update(id, { name: 'Applied' }, { author: { agentId: 'builder', label: 'user' } }));
      release();
      const queued = await first;
      expect(queued).toMatchObject({ name: 'Applied', writeOutcome: { status: 'queued' } });
      expect(second).toMatchObject({ name: 'Applied', writeOutcome: { status: 'applied' } });
      expect(queued!.writeOutcome).not.toBe(second!.writeOutcome);
      for (const machine of [A, B]) {
        expect(await as(machine, h => h.groupProjectHost.get(id))).not.toHaveProperty('writeOutcome');
        expect(await as(machine, () => machine.registry!.groupProjectRegistry.get(id))).not.toHaveProperty('writeOutcome');
      }
    } finally {
      release();
      await first;
      readback.mockRestore();
    }
  });

  it.each(['deliver', 'wake', 'actions'] as const)('fails closed when the %s own-grant service omits its replica author', async grant => {
    const id = await sharedProject();
    await expect(as(B, () => B.roles!.setOwnGrant(id, grant, 'off'))).rejects.toMatchObject({ code: 'invalid' });
    expect((await as(A, h => h.groupProjectHost.get(id)))?.metadata?.grants).toBeUndefined();
  });


  it.each(['deliver', 'wake', 'actions'] as const)('preserves the person IPC path for the %s own grant on a replica', async grant => {
    const id = await sharedProject();
    // The fixed SET_OWN_GRANT IPC boundary passes its explicit person author.
    // The service itself must not assume that an omitted author means the person.
    const mode = grant === 'wake' ? 'allow' : 'off';
    await as(B, () => B.roles!.setOwnGrant(id, grant, mode, { author: { label: 'user' } }));
    expect((await as(A, h => h.groupProjectHost.get(id)))?.metadata?.grants).toMatchObject({ [grant]: mode });
  });


  it.each(['', 'builder@bad', `builder@${A.fp}`, `builder@${B.fp}@${B.fp}`])('rejects malformed or foreign author %s through the real network parser', async agentId => {
    const id = await sharedProject();
    const gate = vi.fn(() => undefined);
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const request = readWriteRequest(wire({ v: 1, writes: [{
      id: 'malformed', groupProjectId: id, queuedAt: new Date().toISOString(),
      author: { agentId, label: 'user' }, write: { op: 'update', fields: { metadata: { legacyFlag: true } } },
    }] }));
    const result = await as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp.toUpperCase(), request));
    expect(result.results[0].status).toBe('refused');
    expect(gate).not.toHaveBeenCalled();
    expect((await as(A, h => h.groupProjectHost.get(id)))?.metadata?.legacyFlag).not.toBe(true);
  });

  it('rejects a forged author machine and an anonymous legacy envelope', async () => {
    const id = await sharedProject();
    const gate = vi.fn(() => undefined);
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    for (const author of [{ agentId: `lead@${A.fp}`, label: 'user' }, { label: 'unknown' }, { agentId: '', label: 'user' }]) {
      const result = await as(A, h => h.groupProjectHost.applyRemoteWrites(B.fp, { v: 1, writes: [{
        id: `forge-${author.label}-${author.agentId}`, groupProjectId: id, queuedAt: new Date().toISOString(), author,
        write: { op: 'update', fields: { metadata: { legacyFlag: true } } },
      }] }));
      expect(result.results[0].status).toBe('refused');
    }
    expect(gate).not.toHaveBeenCalled();
    expect((await as(A, h => h.groupProjectHost.get(id)))?.metadata?.legacyFlag).not.toBe(true);
  });
});

describe('startup roles migration with a replica (#3664)', () => {
  it('does not let an unmarked replica prevent later local projects from migrating', async () => {
    const remoteId = await sharedProject();
    const local = await as(B, h => h.groupProjectHost.create('Legacy local'));
    await as(B, h => h.groupProjectHost.update(local.id, { metadata: { admins: ['builder'] } }));
    // The remote group was created since the host last ran startup migration.
    // Registry order puts its unmarked replica before the legacy local group.
    expect((await as(B, h => h.groupProjectHost.list())).map(gp => gp.id)).toEqual([remoteId, local.id]);
    expect((await as(B, h => h.groupProjectHost.get(remoteId)))!.metadata.rolesMigratedAt).toBeUndefined();

    const replicaBefore = structuredClone(await as(B, () => B.registry!.groupProjectRegistry.get(remoteId)));
    const hostBefore = structuredClone(await as(A, () => A.registry!.groupProjectRegistry.get(remoteId)));
    await expect(as(B, () => B.roles!.migrateGroupProjectRoles())).resolves.toBe(1);
    expect(B.roles!.roleModeOf('builder', local.id, 'lead')).toBe('allow');
    expect(B.roles!.roleModeOf('builder', local.id, 'admin')).toBe('allow');
    expect((await as(B, h => h.groupProjectHost.get(local.id)))!.metadata.rolesMigratedAt).toBeTruthy();
    expect(await as(B, () => B.registry!.groupProjectRegistry.get(remoteId))).toEqual(replicaBefore);
    expect(await as(A, () => A.registry!.groupProjectRegistry.get(remoteId))).toEqual(hostBefore);
  });
});

describe('legacy polling migration through real storage (#3698)', () => {
  it.each(['allow', 'off'] as const)('clears the host flag, preserves deliver=%s and custom metadata, leaves replicas alone, and is idempotent', async deliver => {
    const remoteId = await sharedProject();
    await as(A, h => h.groupProjectHost.update(remoteId, { metadata: { pollingEnabled: true, custom: 'remote', grants: { deliver } } }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    const local = await as(B, h => h.groupProjectHost.create('Legacy local'));
    await as(B, h => h.groupProjectHost.update(local.id, { metadata: { pollingEnabled: true, custom: 'local', grants: { deliver } } }));
    const beforeReplica = structuredClone(await as(B, () => B.registry!.groupProjectRegistry.get(remoteId)));
    await as(B, h => h.groupProjectHost.flushRegistry());
    B.registry!.groupProjectRegistry._resetForTesting();
    const loaded = await as(B, h => h.groupProjectHost.get(local.id));
    expect(loaded!.metadata).toEqual({ custom: 'local', grants: { deliver } });
    expect(await as(B, () => B.registry!.groupProjectRegistry.get(remoteId))).toEqual(beforeReplica);
    expect((await as(A, h => h.groupProjectHost.get(remoteId)))!.metadata.pollingEnabled).toBe(true);
    const file = path.join(B.home, '.clubhouse-dev', 'group-projects', 'registry.json');
    const first = await fsp.readFile(file, 'utf-8');
    expect(JSON.parse(first).find((p: { id: string }) => p.id === local.id).metadata).toEqual(loaded!.metadata);
    B.registry!.groupProjectRegistry._resetForTesting();
    expect((await as(B, h => h.groupProjectHost.get(local.id)))!.metadata).toEqual(loaded!.metadata);
    expect(await fsp.readFile(file, 'utf-8')).toBe(first);
    // Its authoritative host migrates the other record on its own next load.
    await as(A, h => h.groupProjectHost.flushRegistry());
    A.registry!.groupProjectRegistry._resetForTesting();
    expect((await as(A, h => h.groupProjectHost.get(remoteId)))!.metadata).toEqual({ custom: 'remote', grants: { deliver } });
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    expect((await as(B, h => h.groupProjectHost.get(remoteId)))!.metadata).toEqual({ custom: 'remote', grants: { deliver } });
  });

  it('loads saved member switches containing retired or unknown names and keeps only active tools after save and reload', async () => {
    const id = await sharedProject();
    const file = path.join(A.home, '.clubhouse-dev', 'group-projects', id, 'membership.json');
    const record = await as(A, h => h.groupProjectHost.getMembership(id));
    await fsp.writeFile(file, JSON.stringify({ ...record, disabledTools: { lead: ['shoulder_tap', 'broadcast', 'query_polling', 'toggle_polling', 'nudge_polling', 'unknown', 'wake_agent'] } }));
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).disabledTools).toEqual({ lead: ['wake_agent'] });
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => { draft.autoJoin = !draft.autoJoin; }));
    expect(JSON.parse(await fsp.readFile(file, 'utf-8')).disabledTools).toEqual({ lead: ['wake_agent'] });
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).disabledTools).toEqual({ lead: ['wake_agent'] });
  });
});


describe('legacy message shim through a copy (#3702 review)', () => {
  it.each([null, 'builder'])('forwards target=%s to its authoritative host as the person', async targetAgentId => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.explicit.push({ address: `builder@${B.fp}`, name: 'Builder', kind: 'durable', addedAt: 'now' });
    }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    B.bindings!.bindingManager.bind('builder', { targetId: id, targetKind: 'group-project', label: 'Launch', agentName: 'Builder' });
    const gate = vi.fn(() => 'An agent may not post here');
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const posted = await as(B, async h => {
      const project = await h.groupProjectHost.get(id);
      expect(project!.network?.role).toBe('replica');
      return postLegacyGroupMessage(h.groupProjectHost, project!, 'Plugin user', targetAgentId, 'Through the copy', { label: 'user' });
    });
    expect(posted).toBeTruthy();
    expect(posted!.pending).toBeUndefined();
    const topic = targetAgentId ? 'inbox-builder' : 'general';
    expect(posted!.topic).toBe(topic);
    expect(await as(A, h => h.groupProjectHost.readTopic(id, topic))).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: posted!.id, body: 'Through the copy', sender: 'Plugin user', urgent: true }),
    ]));
    expect(gate).not.toHaveBeenCalled();
    expect(refusals).toEqual([]);
  });
});

it('local provenance stays on the originating computer and cannot be claimed on the wire', async () => {
  const id = await sharedProject();
  const local = await as(B, (h) => h.groupProjectHost.post(id, 'user', 'general', 'from copy', { author: { label: 'user' } }));
  expect(B.origins!.isLocalGroupPost(id, local.id)).toBe(true);
  expect(A.origins!.isLocalGroupPost(id, local.id)).toBe(false);
  const forged = readWriteRequest(wire({ v: 1, writes: [{ id: 'forged-origin', groupProjectId: id, queuedAt: new Date().toISOString(), author: { label: 'user' }, write: { op: 'post', sender: 'user', topic: 'general', body: 'claim', localOrigin: true, remoteOrigin: false } }] }));
  await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, forged));
  const received = (await as(A, (h) => h.groupProjectHost.readTopic(id, 'general'))).find((m) => m.body === 'claim')!;
  expect(received).toBeTruthy();
  expect(A.origins!.isLocalGroupPost(id, received.id)).toBe(false);
  expect(received).not.toHaveProperty('localOrigin');
});

it('snapshot departure prunes the copy member receipt when its host removes that member', async () => {
  const id = await sharedProject();
  const address = `builder@${B.fp}`;
  await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
    draft.explicit.push({ address, kind: 'durable', name: 'Builder', addedAt: 'now' });
  }));
  await as(B, h => h.groupProjectHost.syncFrom(A.fp));
  await as(B, async () => {
    await B.receipts!.markNotified(id, 'builder', 30);
    expect(await B.receipts!.lastNotified(id, 'builder')).toBe(30);
    B.delivery!.watchGroupProjectDelivery();
  });
  const arrived: import('../../shared/group-project-types').GroupProjectChange[] = [];
  const off = B.host!.groupProjectHost.onChange(c => arrived.push(c));
  try {
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.explicit = draft.explicit.filter(m => m.address !== address);
      draft.excluded.push({ address, excludedAt: 'now' });
    }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    expect(arrived).toEqual(expect.arrayContaining([expect.objectContaining({ groupProjectId: id, part: 'record', departed: [address] })]));
    await vi.waitFor(async () => {
      expect(await as(B, async () => B.receipts!.lastNotified(id, 'builder'))).toBeUndefined();
    });
    const saved = JSON.parse(await fsp.readFile(path.join(B.home, 'group-project-notification-receipts.json'), 'utf8'));
    expect(Object.hasOwn(saved.notified, JSON.stringify([id, 'builder']))).toBe(false);
  } finally { off(); }
});
