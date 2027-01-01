/**
 * Network group projects across two desktops (#3363), two desktops in one
 * process: a copy appears, reads and writes while the host is on or off, and
 * catches up. Split for #4526; the shared fixture is
 * __tests__/group-project-network-sim.ts and the other parts are the
 * group-project-network-*.sim.test.ts suites.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, B, as, down, linkFor, machines, refusals, registerNetworkSimHooks, setLinks, sharedProject, wire, type Machine,
} from './__tests__/group-project-network-sim';
import { readWriteRequest } from '../../shared/group-project-network';

registerNetworkSimHooks();

describe('network group projects across two desktops (#3363)', () => {
  it('delivers a host post to a distinct-name running replica member subscribed to its inbox', async () => {
    const id = await sharedProject();
    const address = `builder@${B.fp}`;
    await as(A, async h => {
      await h.groupProjectHost.updateMembership(id, d => {
        d.explicit.push({ address, kind: 'durable', name: 'builder', addedAt: 'x' });
        d.subscriptions = { [address]: { add: ['inbox-builder'], remove: [] } };
      });
      await h.groupProjectHost.ensureInbox(id, 'builder', address);
    });
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    const sendMessage = vi.fn(async () => ({ delivery: 'prompt' as const }));
    await as(B, async () => {
      const { registerChatRuntime } = await import('./agent-runtime');
      const { agentRegistry } = await import('./agent-registry');
      const { isAgentAlive } = await import('./group-project-lifecycle');
      agentRegistry.register('builder', { projectPath: '/b/app', orchestrator: 'claude-code', runtime: 'chat' });
      registerChatRuntime({ agentId: 'builder', kind: 'chat', isRunning: () => true, getState: () => 'idle', sendMessage } as unknown as import('../../shared/chat').AgentRuntime);
      expect(isAgentAlive('builder')).toBe(true);
      B.membership!.watchGroupProjectMembership();
      B.delivery!.watchGroupProjectDelivery();
    });
    await as(A, h => h.groupProjectHost.post(id, 'lead@Launch', 'inbox-builder', 'hello from the host'));
    // A changed notice causes syncFrom on the receiving computer; exercise its complete apply/event/delivery path.
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    await as(B, async h => {
      expect(await h.groupProjectHost.get(id)).toBeTruthy();
      const membership = await h.groupProjectHost.getMembership(id);
      const inbox = await h.groupProjectHost.inboxFor(id, 'builder', address);
      expect(B.delivery!.memberSubscriptions(membership, address, inbox).has('inbox-builder')).toBe(true);
      expect(await h.groupProjectHost.readTopic(id, 'inbox-builder')).toEqual(expect.arrayContaining([expect.objectContaining({ body: 'hello from the host' })]));
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1), { timeout: B.delivery!.COALESCE_MS + 7000 });
    });
  }, 40_000); // two simulated desktops sync and deliver; the delivery wait alone allows the coalesce window plus 7s

  it('a copy appears on the other computer, named by its host, and its posts reach the host and back', async () => {
    const id = await sharedProject();
    const copy = await as(B, (h) => h.groupProjectHost.get(id));
    expect(copy).toMatchObject({ name: 'Launch', hostName: 'Desk', host: { machine: A.fp }, network: { role: 'replica', state: 'online', waitingWrites: 0 } });
    expect(await as(A, (h) => h.groupProjectHost.get(id))).toMatchObject({ hostName: 'This computer', network: { role: 'host' } });

    // An agent on the non-host computer, a member, posts: the host applies it, and every member computer shows it.
    await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => {
      m.explicit.push({ address: `agent_b@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
    }));
    const posted = await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'from the studio', { author: { agentId: 'agent_b', label: 'builder@Studio' }, urgent: true }));
    expect(posted.urgent).toBe(true);
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work')))[0].urgent).toBe(true);
    expect(posted.senderAddress).toBe(`agent_b@${B.fp}`);
    expect(posted.pending).toBeUndefined();
    expect(posted.seq).toBeGreaterThan(1);
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work')))[0].senderAddress).toBe(`agent_b@${B.fp}`);
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['from the studio']);
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['from the studio']);
  });

  it('with the host off, reads come from the copy and writes queue; when it returns they are applied in order', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.post(id, 'lead@Desk', 'work', 'before'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    down.add('Desk');

    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['before']);
    const first = await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'one'));
    const second = await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'two'));
    expect(first.pending).toEqual({ waitingFor: 'Desk' });
    expect(second.pending).toEqual({ waitingFor: 'Desk' });
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { state: 'cached', waitingWrites: 2 } });

    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['before', 'one', 'two']);
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['before', 'one', 'two']);
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { state: 'online', waitingWrites: 0 } });
  });

  it('a queued write the host refuses tells its author why, and the copy of a deleted group project goes', async () => {
    const id = await sharedProject();
    await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => {
      m.explicit.push({ address: `agent_b@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
    }));
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.post(id, 'builder@Studio', 'work', 'too late', { author: { agentId: 'agent_b', label: 'builder@Studio' } }));
    await as(A, (h) => h.groupProjectHost.delete(id));
    down.delete('Desk');
    await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    expect(refusals).toEqual([{ on: 'Studio', refusal: expect.objectContaining({ groupProjectId: id, op: 'post', reason: expect.stringContaining('deleted'), author: { agentId: 'agent_b', label: 'builder@Studio' } }) }]);
    // A member that was offline during the delete purges its copy on reconnect (#3364).
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
  });

  it('a write refused while the host is online is refused to the caller at once', async () => {
    const id = await sharedProject();
    await expect(as(B, (h) => h.groupProjectHost.post(id, 'user', 'system', 'nope'))).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('reserved') });
  });

  it('catches up from the last sequence number it saw, dropping what the host removed', async () => {
    const id = await sharedProject();
    const keep = await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'keep'));
    const drop = await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'drop'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    down.add('Studio');
    await as(A, (h) => h.groupProjectHost.deleteMessage(id, 'work', drop.id));
    await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'new'));
    await as(A, (h) => h.groupProjectHost.update(id, { description: 'renamed while away' }));
    down.delete('Studio');
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.id)).toEqual(
      (await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.id),
    );
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['keep', 'new']);
    expect(keep.id).toBeTruthy();
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ description: 'renamed while away', seq: (await as(A, (h) => h.groupProjectHost.get(id)))!.seq });
  });

  it('unread counts match on both computers for the same read markers (#1559)', async () => {
    const id = await sharedProject();
    const base = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(base);
      await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'one'));
      const marker = (await as(A, (h) => h.groupProjectHost.readTopic(id, 'work')))[0].timestamp;
      vi.setSystemTime(base + 10);
      await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'two'));
      await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      const since = { work: marker };
      const counts = async (m: Machine) => Object.fromEntries((await as(m, (h) => h.groupProjectHost.readDigest(id, since))).map((d) => [d.topic, d.newMessageCount]));
      expect(await counts(B)).toEqual(await counts(A));
      expect((await counts(B)).work).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('membership changes on a copy are applied by the host to its own record', async () => {
    const id = await sharedProject();
    await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => {
      m.explicit.push({ address: `agent_b@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z', name: 'builder' });
    }));
    expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).explicit.map((e) => e.address)).toEqual([`agent_b@${B.fp}`]);
    expect((await as(B, (h) => h.groupProjectHost.getMembership(id))).explicit.map((e) => e.address)).toEqual([`agent_b@${B.fp}`]);
    // A copy names this computer's agents with its machine, and the host's agents bare.
    const copy = (await as(B, (h) => h.groupProjectHost.get(id)))!;
    await expect(as(B, async (h) => [h.groupProjectHost.localAgentId(copy, `agent_b@${B.fp}`), h.groupProjectHost.localAgentId(copy, 'lead')])).resolves.toEqual(['agent_b', null]);
  });

  it('an MCP membership edit carries its agent author and cannot use the housekeeping exemption', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (draft) => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'x' });
    }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    const checks: Array<{ address: string; action: string }> = [];
    A.host!.groupProjectHost.setRemoteWriteGate((check) => {
      checks.push({ address: check.address, action: check.action });
      return 'Host admin is off';
    });
    await expect(as(B, () => B.membership!.excludeMember(id, 'builder', { author: { agentId: 'builder', label: 'Builder' } })))
      .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('Host admin is off') });
    expect(checks).toEqual([{ address: `builder@${B.fp}`, action: 'group_project.admin' }]);
    expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).excluded).toEqual([]);
    A.host!.groupProjectHost.setRemoteWriteGate(() => undefined);
    await as(B, () => B.membership!.excludeMember(id, 'builder', { author: { agentId: 'builder', label: 'Builder' } }));
    expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).excluded.map((e) => e.address)).toContain(`builder@${B.fp}`);
  });

  it('reports dropped membership entries on an immediately applied first send', async () => {
    const id = await sharedProject();
    await as(B, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.subscriptions = { builder: { add: ['updates'], remove: [] }, ghost: { add: ['lost'], remove: [] } };
    }));
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).subscriptions).toEqual({ [`builder@${B.fp}`]: { add: ['updates'], remove: [] } });
    expect(refusals.some(entry => entry.on === B.name && JSON.stringify(entry.refusal).includes('ghost'))).toBe(true);
  });

  it.each([false, true])('freezes qualified membership across approval retries (offline=%s)', async (offline) => {
    const id = await sharedProject();
    let approved = false;
    const gate = vi.fn((check: import('./group-project-host').RemoteWriteCheck) => approved ? undefined : ({ status: 'needs_approval' as const, requestId: `review_${check.write.id}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    if (offline) down.add('Desk');
    await as(B, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.subscriptions = { builder: { add: ['updates'], remove: [] }, ghost: { add: ['lost'], remove: [] } };
    }, { author: { agentId: 'builder', label: 'Builder' } }));
    down.delete('Desk');
    if (offline) await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(gate).toHaveBeenCalledTimes(1);
    const first = structuredClone(gate.mock.calls[0][0].write);
    expect(first.write).toMatchObject({ op: 'membership', patch: { set: { subscriptions: { [`builder@${B.fp}`]: { add: ['updates'], remove: [] } } } } });
    expect(JSON.stringify(first)).not.toContain('ghost');
    // Agent facts can change while the human reviews. Reload the durable outbox too.
    B.projects![0].agents = [];
    await as(B, async h => { h.groupProjectHost._resetForTesting(); h.groupProjectHost.setNetworkLink(linkFor(B)); });
    approved = true;
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect(gate.mock.calls[1][0].write).toEqual(first);
    expect((await as(A, h => h.groupProjectHost.getMembership(id))).subscriptions).toEqual({ [`builder@${B.fp}`]: { add: ['updates'], remove: [] } });
    expect(refusals.some(entry => entry.on === B.name && JSON.stringify(entry.refusal).includes('ghost'))).toBe(true);
  });

  it('keeps a host batch pending in order and resumes each receipt only after approval', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.updateMembership(id, (draft) => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'x' });
    }));
    let approved = false;
    const gate = vi.fn((check: import('./group-project-host').RemoteWriteCheck) => approved ? undefined : ({ status: 'needs_approval' as const, requestId: `review_${check.write.id}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    A.host!.groupProjectHost.setRemoteWriteGate(gate);
    const request = readWriteRequest(wire({ v: 1, writes: ['First', 'Second'].map((name, index) => ({
      id: `approval-write-${index}`, groupProjectId: id, queuedAt: new Date().toISOString(), author: { agentId: 'builder', label: 'Builder' },
      write: { op: 'update', fields: { name } },
    })) }));
    const send = () => as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, request));
    expect((await send()).results).toMatchObject([{ status: 'needs_approval', requestId: 'review_approval-write-0' }]);
    expect(gate).toHaveBeenCalledTimes(1);
    expect((await as(A, h => h.groupProjectHost.get(id)))?.name).not.toBe('First');
    approved = true;
    expect((await send()).results.map(result => result.status)).toEqual(['applied', 'applied']);
    expect(gate.mock.calls[1][0].approvalRequestId).toBe('review_approval-write-0');
    expect((await as(A, h => h.groupProjectHost.get(id)))?.name).toBe('Second');
    const calls = gate.mock.calls.length;
    expect((await send()).results.map(result => result.status)).toEqual(['applied', 'applied']);
    expect(gate).toHaveBeenCalledTimes(calls);
  });

  it('a pending caller does not block unrelated direct or queued writes to the same host', async () => {
    const id = await sharedProject();
    await as(A, h => h.groupProjectHost.updateMembership(id, draft => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: 'x' });
    }));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    let approved = false;
    A.host!.groupProjectHost.setRemoteWriteGate(check => approved ? undefined : ({ status: 'needs_approval', requestId: `review_${check.write.id}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    const agentPost = (body: string) => as(B, h => h.groupProjectHost.post(id, 'builder', 'work', body, { author: { agentId: 'builder', label: 'Builder' } }));
    expect((await agentPost('agent first')).pending).toBeDefined();
    expect((await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unrelated direct'))).pending).toBeUndefined();
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(message => message.body)).toEqual(['unrelated direct']);
    down.add('Desk');
    await agentPost('agent second');
    await as(B, h => h.groupProjectHost.post(id, 'user', 'work', 'unrelated queued'));
    down.delete('Desk');
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(message => message.body)).toEqual(['unrelated direct', 'unrelated queued']);
    expect(await as(B, h => h.groupProjectHost.get(id))).toMatchObject({ network: { waitingWrites: 2 } });
    approved = true;
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).map(message => message.body)).toEqual(['unrelated direct', 'unrelated queued', 'agent first', 'agent second']);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work')))).toHaveLength(4);
  });

  it('removing the host leaves a read-only copy with a message', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.post(id, 'a', 'work', 'kept'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    down.add('Desk');
    await as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'waiting'));
    await as(B, (h) => h.groupProjectHost.machineRemoved(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { state: 'host-removed', waitingWrites: 0 } });
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['kept']);
    await expect(as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', 'no'))).rejects.toMatchObject({ code: 'read_only', message: expect.stringContaining('Desk left your network') });
    expect(refusals.map((r) => r.refusal.reason)).toEqual([expect.stringContaining('left your network')]);
  });

  it('only the host deletes, clears or rescopes; a copy says who can', async () => {
    const id = await sharedProject();
    await expect(as(B, (h) => h.groupProjectHost.delete(id))).rejects.toMatchObject({ code: 'not_host', message: 'Only Desk can delete this group project.' });
    await expect(as(B, (h) => h.groupProjectHost.clearAll(id))).rejects.toMatchObject({ code: 'not_host' });
    await expect(as(B, (h) => h.groupProjectHost.setScope(id, { level: 'app', reach: 'local' }))).rejects.toMatchObject({ code: 'not_host' });
  });

  it('narrowing the host to this computer stops sharing: the copy goes', async () => {
    const id = await sharedProject();
    await as(A, (h) => h.groupProjectHost.setScope(id, { level: 'app', reach: 'local' }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
  });

  it('an existing project group keeps repository coverage unchanged', async () => {
    const project = await as(A, (h) => h.groupProjectHost.create('App team', { scope: { level: 'project', projectId: 'proj_a', reach: 'network' } }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    // A pre-3546 record keeps its exact previous behaviour.
    await as(A, (h) => h.groupProjectHost.updateMembership(project.id, (m) => { delete m.membershipPolicy; delete m.includeLinkedComputers; }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.get(project.id))).toMatchObject({ scopeProjectKey: 'github.com/org/app' });
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'builder'))).toBe(true);
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'stranger'))).toBe(false);
    expect(await as(B, (h) => h.groupProjectHost.admits(project.id, 'builder'))).toBe(true);
    expect(await as(B, (h) => h.groupProjectHost.admits(project.id, 'stranger'))).toBe(false);
  });

  it('new project groups require explicit links on both host and replica, then keep joining future agents', async () => {
    const project = await as(A, (h) => h.groupProjectHost.create('Linked team', { projectId: 'proj_a', scope: { level: 'project', projectId: 'proj_a', reach: 'network' } }));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'builder'))).toBe(false);
    setLinks([[{ machine: A.fp, projectId: 'proj_a' }, { machine: B.fp, projectId: 'proj_b' }]]);
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'builder'))).toBe(true);
    expect(await as(B, (h) => h.groupProjectHost.inScope(project.id, 'stranger'))).toBe(false);
    for (const m of machines) await as(m, async () => {
      m.persisted!.registerPersistedBindingSource(m.membership!.membershipBindingSource);
      await m.persisted!.rebuildPersistedBindings();
    });
    await as(A, () => A.membership!.reconcileMembership());
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    await as(B, () => B.membership!.reconcileMembership());
    expect(await as(B, async () => B.bindings!.bindingManager.getBindingsForAgent('builder').map((b) => b.targetId))).toContain(project.id);
    B.projects![0].agents.push({ id: 'later', name: 'Later' });
    await as(A, () => A.membership!.reconcileMembership());
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    await as(B, () => B.membership!.reconcileMembership());
    expect(await as(B, async () => B.bindings!.bindingManager.getBindingsForAgent('later').map((b) => b.targetId))).toContain(project.id);
    await expect(as(B, () => B.membership!.setAutomaticMembership(project.id, { autoJoin: false, includeLinkedComputers: false }))).rejects.toMatchObject({ code: 'not_host' });
    await expect(as(B, (h) => h.groupProjectHost.updateMembership(project.id, (m) => { m.autoJoin = false; }))).rejects.toMatchObject({ code: 'not_host', message: expect.stringContaining('Only the computer that holds this group project') });
    const attempted = await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes: [{
      id: 'replica-policy', groupProjectId: project.id, queuedAt: new Date().toISOString(), author: { label: 'user' },
      write: { op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: { autoJoin: false } } },
    }] }))));
    expect(attempted.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('Only the computer that holds this group project') });
    expect((await as(A, (h) => h.groupProjectHost.getMembership(project.id))).autoJoin).toBe(true);
    await as(B, () => B.membership!.excludeMember(project.id, 'builder'));
    await as(B, () => B.membership!.addMember(project.id, 'builder'));
    const includedAgain = (await as(A, (h) => h.groupProjectHost.getMembership(project.id))).explicit.find((entry) => entry.address === `builder@${B.fp}`);
    expect(includedAgain?.autoProject).toEqual({ machine: B.fp, projectId: 'proj_b' });

  });

  it('adopts a new boardIncarnation on the replica after host clearAll and keeps syncing', async () => {
    const project = await as(A, (h) => h.groupProjectHost.create('Cleared Board', { scope: { level: 'app', reach: 'network' } }));
    await as(A, (h) => h.groupProjectHost.post(project.id, 'user', 'general', 'before clear'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));

    const incBefore = (await as(B, (h) => h.groupProjectHost.deliveryIdentity(project.id))).boardIncarnation;
    expect(incBefore).toBeTruthy();
    expect((await as(B, (h) => h.groupProjectHost.readAll(project.id))).map((m) => m.body)).toContain('before clear');

    await as(A, (h) => h.groupProjectHost.clearAll(project.id));
    const hostIncAfter = (await as(A, (h) => h.groupProjectHost.deliveryIdentity(project.id))).boardIncarnation;
    expect(hostIncAfter).toBeTruthy();
    expect(hostIncAfter).not.toBe(incBefore);

    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect((await as(B, (h) => h.groupProjectHost.deliveryIdentity(project.id))).boardIncarnation).toBe(hostIncAfter);
    expect((await as(B, (h) => h.groupProjectHost.get(project.id)))?.deliveryHold).toBeUndefined();
    expect((await as(B, (h) => h.groupProjectHost.get(project.id)))?.hostNotice).toBe('Board was cleared on the host.');
    expect(await as(B, (h) => h.groupProjectHost.readAll(project.id))).toEqual([]);

    await as(A, (h) => h.groupProjectHost.post(project.id, 'user', 'general', 'after clear'));
    await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
    expect((await as(B, (h) => h.groupProjectHost.readAll(project.id))).map((m) => m.body)).toEqual(['after clear']);
  });
});
