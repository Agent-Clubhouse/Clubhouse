/**
 * Network group projects across two desktops (#3363), split for #4526: who
 * the host lets write, durable remote writes, consistent copies, and members'
 * own tool switches and instructions keyed by address.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, B, as, down, linkFor, refusals, registerNetworkSimHooks, sharedProject, wire, type Machine,
} from './__tests__/group-project-network-sim';
import { readSyncResponse, readWriteRequest } from '../../shared/group-project-network';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

registerNetworkSimHooks();

describe('network group projects across two desktops (#3363)', () => {
  describe('the host decides who may write (#3446 review)', () => {
    const writeAs = (id: string, author: { agentId?: string; label: string }, write: unknown, writeId = `w-${Math.random()}`) =>
      as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire({ v: 1, writes: [{ id: writeId, groupProjectId: id, queuedAt: '2026-11-13T00:00:00.000Z', author, write }] }))));

    // Identity comes from the authenticated sending computer: an agent author may be bare or
    // qualified with that computer, never with another one (#3664). A forged senderAddress is
    // always discarded and rebuilt from the authenticated machine (#3666).
    it.each([['bare', 'member'], ['qualified with the sending computer', 'member@B']])('applies a valid %s author, discarding a forged senderAddress for the authenticated machine', async (_label, claimed) => {
      const id = await sharedProject();
      await as(A, h => h.groupProjectHost.updateMembership(id, d => {
        d.explicit.push({ address: `member@${B.fp}`, kind: 'durable', addedAt: 'x' });
      }));
      const agentId = claimed === 'member@B' ? `member@${B.fp}` : claimed;
      const response = await writeAs(id, { agentId, label: 'Member' }, {
        op: 'post', sender: 'Member', senderAddress: 'host-victim', topic: 'work', body: 'legitimate',
      });
      expect(response.results[0].status).toBe('applied');
      expect((await as(A, h => h.groupProjectHost.readTopic(id, 'work')))[0].senderAddress).toBe(`member@${B.fp}`);
      await as(B, h => h.groupProjectHost.syncFrom(A.fp));
      expect((await as(B, h => h.groupProjectHost.readTopic(id, 'work')))[0].senderAddress).toBe(`member@${B.fp}`);
    });

    it('refuses an author claiming another computer, even when the authenticated computer has a member of that name', async () => {
      const id = await sharedProject();
      await as(A, h => h.groupProjectHost.updateMembership(id, d => {
        d.explicit.push({ address: `member@${B.fp}`, kind: 'durable', addedAt: 'x' });
      }));
      // B claims to write as the host's agent. Before #3664 this was silently rebound to member@B;
      // now a claim that contradicts the authenticated identity fails closed and nothing is written.
      const response = await writeAs(id, { agentId: `member@${A.fp}`, label: 'Victim' }, {
        op: 'post', sender: 'Victim', senderAddress: 'host-victim', topic: 'work', body: 'forged',
      });
      expect(response.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('authenticated computer') });
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    });

    it('refuses a forged other-machine member when the authenticated sending machine has no such member', async () => {
      const id = await sharedProject();
      await as(A, h => h.groupProjectHost.updateMembership(id, d => {
        d.explicit.push({ address: 'host-victim', kind: 'durable', addedAt: 'x' });
      }));
      const response = await writeAs(id, { agentId: `host-victim@${A.fp}`, label: 'Victim' }, {
        op: 'post', sender: 'Victim', topic: 'work', body: 'must refuse',
      });
      expect(response.results[0]).toMatchObject({ status: 'refused' });
      expect(await as(A, h => h.groupProjectHost.readTopic(id, 'work'))).toEqual([]);
    });

    it('refuses an agent that is not a member, and lead or admin changes without a grant (fails closed)', async () => {
      const id = await sharedProject();
      expect((await writeAs(id, { agentId: 'outsider', label: 'o' }, { op: 'post', sender: 'o', topic: 'work', body: 'hi' })).results[0])
        .toMatchObject({ status: 'refused', reason: expect.stringContaining('member') });
      expect((await writeAs(id, { agentId: 'outsider', label: 'o' }, { op: 'update', fields: { name: 'Renamed by an outsider' } })).results[0].status).toBe('refused');
      await as(A, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.explicit.push({ address: `member@${B.fp}`, kind: 'durable', addedAt: 'x' }); }));
      expect((await writeAs(id, { agentId: 'member', label: 'm' }, { op: 'post', sender: 'm', topic: 'work', body: 'hi' })).results[0].status).toBe('applied');
      expect((await writeAs(id, { agentId: 'member', label: 'm' }, { op: 'update', fields: { name: 'Renamed' } })).results[0])
        .toMatchObject({ status: 'refused', reason: expect.stringContaining('grant') });
      expect((await as(A, (h) => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    });

    it('checks an exclusion before the explicit-entry authorization fallback', async () => {
      const id = await sharedProject();
      await as(A, (h) => h.groupProjectHost.updateMembership(id, (membership) => {
        membership.explicit.push({ address: `member@${B.fp}`, kind: 'durable', addedAt: 'x' });
        membership.excluded.push({ address: `member@${B.fp}`, excludedAt: 'x' });
      }));
      expect((await writeAs(id, { agentId: 'member', label: 'Member' }, { op: 'post', sender: 'Member', topic: 'work', body: 'excluded' })).results[0])
        .toMatchObject({ status: 'refused', reason: expect.stringContaining('member') });
    });

    it('asks the registered grant check for an agent\'s change, with its address and the action', async () => {
      const id = await sharedProject();
      const checks: unknown[] = [];
      A.host!.groupProjectHost.setRemoteWriteGate((check) => { checks.push({ address: check.address, action: check.action, isMember: check.isMember }); return undefined; });
      expect((await writeAs(id, { agentId: 'lead', label: 'l' }, { op: 'update', fields: { description: 'by a granted lead' } })).results[0].status).toBe('applied');
      expect(checks).toEqual([{ address: `lead@${B.fp}`, action: 'group_project.admin', isMember: false }]);
    });

    it('rejects a forged author machine before consulting the grant gate', async () => {
      const id = await sharedProject();
      const checks: Array<{ address: string; machine: string }> = [];
      A.host!.groupProjectHost.setRemoteWriteGate((check) => {
        checks.push({ address: check.address, machine: check.machine });
        return check.address === 'lead' ? undefined : 'No admin grant for this authenticated computer';
      });
      const answer = await writeAs(id, { agentId: `lead@${A.fp}`, label: 'user' }, { op: 'update', fields: { name: 'Spoofed host lead' } });
      expect(answer.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('authenticated computer') });
      expect(checks).toEqual([]);
      expect((await as(A, (h) => h.groupProjectHost.get(id)))!.name).toBe('Launch');
    });

    it('limits a computer\'s own housekeeping to its own agents', async () => {
      const id = await sharedProject();
      await writeAs(id, { label: 'membership' }, { op: 'membership', patch: {
        addExplicit: [{ address: `mine@${B.fp}`, kind: 'durable', addedAt: 'x' }, { address: 'host-agent', kind: 'durable', addedAt: 'x' }],
        removeExplicit: [], addExcluded: [{ address: 'lead', excludedAt: 'x' }], removeExcluded: [], set: { autoJoin: true },
      } });
      const membership = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(membership.explicit.map((e) => e.address)).toEqual([`mine@${B.fp}`]);
      expect(membership.excluded).toEqual([]);
      expect(membership.autoJoin).toBe(false);
      expect((await writeAs(id, { label: 'membership' }, { op: 'update', fields: { name: 'x' } })).results[0].status).toBe('refused');
    });

    it('answers a replayed write as the first time, without posting twice', async () => {
      const id = await sharedProject();
      const first = await writeAs(id, { label: 'user' }, { op: 'post', sender: 'user', topic: 'work', body: 'once' }, 'same-write');
      const again = await writeAs(id, { label: 'user' }, { op: 'post', sender: 'user', topic: 'work', body: 'once' }, 'same-write');
      expect(again).toEqual(first);
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['once']);
      // Even after the saved answers are lost (a crash after the post), the post is found by its id.
      A.host!.groupProjectHost._resetForTesting();
      A.host!.groupProjectHost.setNetworkLink(linkFor(A));
      await fsp.rm(path.join(A.home, '.clubhouse-dev', 'group-projects', 'network-applied.json'), { force: true });
      await writeAs(id, { label: 'user' }, { op: 'post', sender: 'user', topic: 'work', body: 'once' }, 'same-write');
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['once']);
    });
  });

  describe('a remote write is durable before it is answered (#3446 re-review)', () => {
    const write = (id: string) => ({ v: 1, writes: [{ id: 'durable-1', groupProjectId: id, queuedAt: '2026-11-13T00:00:00.000Z', author: { label: 'user' }, write: { op: 'post', sender: 'user', topic: 'work', body: 'kept' } }] });
    /** The host stops: everything in memory is lost, the files stay. */
    const crashHost = () => {
      A.host!.groupProjectHost._resetForTesting();
      A.bulletin!._resetAllBoardsForTesting();
      A.registry!.groupProjectRegistry._resetForTesting();
      A.host!.groupProjectHost.setNetworkLink(linkFor(A));
    };
    const failRenameOf = (name: string) => {
      const rename = fs.promises.rename;
      return vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(to).startsWith(A.home) && path.basename(String(to)) === name) throw new Error('power cut');
        await rename(from, to);
      });
    };

    it('crashing before the board is on disk answers nothing; the resend posts it once', async () => {
      const id = await sharedProject();
      const spy = failRenameOf('bulletin.json');
      await expect(as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(write(id)))))).rejects.toThrow('power cut');
      spy.mockRestore();
      crashHost();
      const resent = await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(write(id)))));
      expect(resent.results[0].status).toBe('applied');
      crashHost();
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['kept']);
    });

    it('crashing after the board is on disk but before the answer is saved: the resend finds the post', async () => {
      const id = await sharedProject();
      const spy = failRenameOf('network-applied.json');
      await expect(as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(write(id)))))).rejects.toThrow('power cut');
      spy.mockRestore();
      crashHost();
      const resent = await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(write(id)))));
      expect(resent.results[0].status).toBe('applied');
      crashHost();
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['kept']);
    });
  });

  describe('copies stay consistent (#3446 review)', () => {
    it('keeps every write made at once while the host is away', async () => {
      const id = await sharedProject();
      down.add('Desk');
      await Promise.all(['a', 'b', 'c', 'd'].map((body) => as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', body))));
      expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { waitingWrites: 4 } });
      down.delete('Desk');
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
      expect((await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body).sort()).toEqual(['a', 'b', 'c', 'd']);
    });

    it('a late answer from before a delete does not bring the copy back', async () => {
      const id = await sharedProject();
      const stale = await as(A, (h) => h.groupProjectHost.networkSnapshot({ v: 1, known: {} }));
      await as(A, (h) => h.groupProjectHost.delete(id));
      await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
      // The stale answer arrives now.
      const link = linkFor(B);
      B.host!.groupProjectHost.setNetworkLink({ ...link, sync: async () => readSyncResponse(wire(stale), A.fp) });
      await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      expect(await as(B, (h) => h.groupProjectHost.get(id))).toBeNull();
      B.host!.groupProjectHost.setNetworkLink(link);
    });
  });

  describe('a member\'s own tool switches and instructions are keyed by address (#3516)', () => {
    const POLICY = {
      lead: { tools: ['clear_topic'], instructions: { reviewer: 'host agent rule' } },
      builder: { tools: ['wake_agent'], instructions: { designer: 'copy agent rule' } },
    };

    /** The host's record: its own agent bare, the other computer's with its machine; both with switches and instructions. */
    async function policyProject(): Promise<string> {
      const id = await sharedProject();
      await as(A, (h) => h.groupProjectHost.updateMembership(id, (m) => {
        m.autoJoin = false;
        m.autoJoinOffer = 'dismissed';
        m.explicit.push(
          { address: 'lead', kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' },
          { address: `builder@${B.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' },
        );
        m.disabledTools = { lead: POLICY.lead.tools, [`builder@${B.fp}`]: POLICY.builder.tools };
        m.instructions = { lead: POLICY.lead.instructions, [`builder@${B.fp}`]: POLICY.builder.instructions };
      }));
      await as(B, (h) => h.groupProjectHost.syncFrom(A.fp));
      return id;
    }

    /** Bind from the record, as the app does at startup, and read the binding each of this machine's agents got. */
    async function bindingOf(m: Machine, agentId: string, id: string) {
      return as(m, async () => {
        m.persisted!.registerPersistedBindingSource(m.membership!.membershipBindingSource);
        await m.persisted!.rebuildPersistedBindings();
        await m.membership!.reconcileMembership();
        return m.bindings!.bindingManager.getBindingsForAgent(agentId).find((b) => b.targetId === id);
      });
    }

    it('a copy\'s own member gets the tool switches and instructions the host holds for its address', async () => {
      const id = await policyProject();
      const binding = await bindingOf(B, 'builder', id);
      expect(binding?.disabledTools).toEqual(POLICY.builder.tools);
      expect(binding?.instructions).toEqual(POLICY.builder.instructions);
    });

    it('the host\'s own member is unaffected, and the copy does not bind the host\'s agent', async () => {
      const id = await policyProject();
      const onHost = await bindingOf(A, 'lead', id);
      expect(onHost?.disabledTools).toEqual(POLICY.lead.tools);
      expect(onHost?.instructions).toEqual(POLICY.lead.instructions);
      // A bare id on the copy is the host's agent, never this computer's.
      expect(await as(B, async () => B.bindings!.bindingManager.getBindingsForAgent('lead'))).toEqual([]);
    });

    it('a switch saved on the copy lands under this computer\'s address on the host', async () => {
      const id = await policyProject();
      await bindingOf(B, 'builder', id);
      await as(B, () => B.membership!.recordMemberDisabledTools(id, 'builder', ['clear_topic'], { turnOn: POLICY.builder.tools }));
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(onHost.disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: ['clear_topic'] });
      await expect(as(B, () => B.membership!.savedMemberDisabledTools(id, 'builder'))).resolves.toEqual(['clear_topic']);
    });
    it('a subscription saved on the copy lands under this computer\'s address on the host and reads back', async () => {
      const id = await policyProject();
      await expect(as(B, () => B.delivery!.setTopicSubscription(id, 'builder', 'builder', 'releases', true))).resolves.toContain('releases');
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(onHost.subscriptions).toEqual({ [`builder@${B.fp}`]: { add: ['releases'], remove: [] } });
      await expect(as(B, () => B.delivery!.listTopicSubscriptions(id, 'builder', 'builder'))).resolves.toContain('releases');
      // A host-side member keeps its bare key.
      await as(A, () => A.delivery!.setTopicSubscription(id, 'lead', 'lead', 'releases', true));
      expect(Object.keys((await as(A, (h) => h.groupProjectHost.getMembership(id))).subscriptions ?? {}).sort()).toEqual([`builder@${B.fp}`, 'lead']);
    });

    /** Queues a switch change, then rewrites it as a build from before per-member changes saved it: every member's list. */
    async function queuedByOlderBuild(id: string, builder: string[]): Promise<void> {
      down.add('Desk');
      await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.disabledTools = { ...m.disabledTools, builder }; }));
      expect(await as(B, (h) => h.groupProjectHost.get(id))).toMatchObject({ network: { waitingWrites: 1 } });
      await as(B, async () => {
        const file = (await import('./group-project-paths')).networkOutboxPath();
        const stored = JSON.parse(await fsp.readFile(file, 'utf-8'));
        const patch = stored.items[0].write.patch;
        delete patch.memberTools;
        // This computer's agent named by its bare id (#3516), after the copy's view of every member.
        patch.set.disabledTools = { lead: POLICY.lead.tools, [`builder@${B.fp}`]: POLICY.builder.tools, builder };
        await fsp.writeFile(file, JSON.stringify(stored));
      });
      B.host!.groupProjectHost._resetForTesting();
      B.host!.groupProjectHost.setNetworkLink(linkFor(B));
      down.delete('Desk');
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
    }

    it('a switch queued before the fix with a bare id is applied under this computer\'s address, not dropped', async () => {
      const id = await policyProject();
      await queuedByOlderBuild(id, [...POLICY.builder.tools, 'clear_topic']);
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(onHost.disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: [...POLICY.builder.tools, 'clear_topic'] });
      expect(refusals).toEqual([]);
    });

    it('a list queued by an older build that would turn a tool back on is refused visibly', async () => {
      const id = await policyProject();
      await queuedByOlderBuild(id, ['clear_topic']);
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      expect(onHost.disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: POLICY.builder.tools });
      expect(refusals).toEqual([expect.objectContaining({ on: 'Studio', refusal: expect.objectContaining({ reason: expect.stringContaining('turn tools back on') }) })]);
    });

    it('a per-member change queued with a bare id is applied under this computer\'s address', async () => {
      const id = await policyProject();
      down.add('Desk');
      await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.disabledTools = { ...m.disabledTools, builder: ['clear_topic'] }; }));
      down.delete('Desk');
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
      const onHost = await as(A, (h) => h.groupProjectHost.getMembership(id));
      // Merged into what the host holds: the change turns nothing on.
      expect(onHost.disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: [...POLICY.builder.tools, 'clear_topic'] });
      expect(refusals).toEqual([]);
    });

    it('a bare id queued before the fix that is not one of this computer\'s agents is refused visibly, not dropped as applied', async () => {
      const id = await policyProject();
      down.add('Desk');
      await as(B, (h) => h.groupProjectHost.updateMembership(id, (m) => { m.disabledTools = { ...m.disabledTools, ghost: ['clear_topic'] }; }));
      down.delete('Desk');
      await as(B, (h) => h.groupProjectHost.flushOutbox(A.fp));
      expect((await as(A, (h) => h.groupProjectHost.getMembership(id))).disabledTools).toEqual({ lead: POLICY.lead.tools, [`builder@${B.fp}`]: POLICY.builder.tools });
      expect(refusals).toEqual([expect.objectContaining({ on: 'Studio', refusal: expect.objectContaining({ reason: expect.stringContaining('ghost') }) })]);
    });
  });
});
