/**
 * A member’s turned-off tools on a copy of a group project (#5096 follow-up,
 * split for #4526): host-side enforcement on remote writes, copy turn-offs for
 * the host’s own agent and default switches changed from a copy.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, B, BACK_ON, BUILDER, DENIED, SWITCHED, WRITES, arrive, as, copy, down, forgetHostAge, hostAge, manageB, membershipWrite, onHost, own, registerCopyToolsSimHooks, turnedOffFor, wholeList, worldGrants,
} from './__tests__/group-project-copy-tools-sim';

registerCopyToolsSimHooks();

describe('a write from another computer, at the host', () => {
  const setup = async () => {
    const c = await copy();
    // Grants that would allow every one of these, so only the switch decides.
    worldGrants().set(own('builder'), { changes: (['group_project.lead', 'group_project.admin'] as const).map((action) => ({ action, target: { kind: 'group_project', id: c.id }, mode: 'allow', by: 'user' })) });
    const messageId = (await as(A, () => A.host!.groupProjectHost.readTopic(c.id, 'work')))[0].id;
    return { ...c, messageId };
  };

  it.each(WRITES)('is refused with no effect when %s is off for that member', async (tool, write, author) => {
    const c = await setup();
    await c.hostSets([tool]);
    const before = await onHost(c.id);
    expect(await arrive(c.id, write(c.messageId), author)).toMatchObject(turnedOffFor(tool));
    expect(await onHost(c.id)).toEqual(before);
  });

  it.each(WRITES)('is applied when %s is on, whatever else is off', async (tool, write, author) => {
    const c = await setup();
    await c.hostSets(WRITES.map(([other]) => other).filter((other) => other !== tool));
    const before = await onHost(c.id);
    expect(await arrive(c.id, write(c.messageId), author)).toMatchObject({ status: 'applied' });
    expect(await onHost(c.id)).not.toEqual(before);
  });

  it('asks nobody about a change the switch refuses', async () => {
    const c = await setup();
    worldGrants().set(own('builder'), { changes: [{ action: 'group_project.admin', target: { kind: 'group_project', id: c.id }, mode: 'ask', by: 'user' }] });
    await c.hostSets(['set_project_info']);
    expect(await arrive(c.id, { op: 'update', fields: { instructions: 'Changed' } }, BUILDER)).toMatchObject(turnedOffFor('set_project_info'));
  });

  it.each([
    ['its full address', `builder@${B.fp}`, `builder@${B.fp}`],
    ['its address in capitals', `builder@${B.fp.toUpperCase()}`, `builder@${B.fp}`],
    ['a record keyed in capitals', 'builder', `builder@${B.fp.toUpperCase()}`],
  ])('is refused however the member is named: %s', async (_name, agentId, key) => {
    const c = await setup();
    await c.hostMapSets({ [key]: ['post_bulletin'] });
    const before = await onHost(c.id);
    expect(await arrive(c.id, WRITES[0][1](c.messageId), { agentId, label: 'builder' })).toMatchObject(turnedOffFor('post_bulletin'));
    expect(await onHost(c.id)).toEqual(before);
  });

  it.each([
    ['another computer’s agent', `builder@${A.fp}`],
    ['the host’s agent', 'lead'],
    ['an agent that is no member', 'ghost'],
  ])('is refused when it claims to be from %s', async (_name, agentId) => {
    const c = await setup();
    const before = await onHost(c.id);
    expect(await arrive(c.id, WRITES[0][1](c.messageId), { agentId, label: agentId })).toMatchObject({ status: 'refused' });
    expect(await onHost(c.id)).toEqual(before);
  });

  it('is refused when it is a kind of change the host doesn’t know', async () => {
    const c = await setup();
    expect(await arrive(c.id, { op: 'somethingNew' }, BUILDER, false)).toMatchObject({ status: 'refused', reason: 'This computer can’t check that kind of change.' });
  });

  it('is still refused after an older computer’s list tries to turn the tool back on', async () => {
    const c = await setup();
    await c.hostSets(['post_bulletin']);
    expect(await arrive(c.id, membershipWrite({ disabledTools: { [own('builder')]: [] } }), { label: 'membership' })).toMatchObject({ status: 'refused' });
    expect(await arrive(c.id, WRITES[0][1](c.messageId), BUILDER)).toMatchObject(turnedOffFor('post_bulletin'));
  });

  it('from a person there is not held to a member’s switches', async () => {
    const c = await setup();
    await c.hostSets(['post_bulletin']);
    expect(await arrive(c.id, { op: 'post', sender: 'user', topic: 'work', body: 'from a person' }, { label: 'user' })).toMatchObject({ status: 'applied' });
  });
});

describe('a copy’s turn-off for the host’s own agent', () => {
  const setup = async () => {
    const c = await copy();
    await as(A, async () => {
      // With an entry of its own, which is how a copy's change names it by bare id.
      await A.host!.groupProjectHost.updateMembership(c.id, (m) => {
        m.explicit.push({ address: 'lead', kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
        m.disabledTools = { ...m.disabledTools, lead: [] };
      });
      A.persisted!.registerPersistedBindingSource(A.membership!.membershipBindingSource);
      await A.persisted!.rebuildPersistedBindings();
    });
    await as(B, () => B.host!.groupProjectHost.syncFrom(A.fp));
    const binding = () => A.bindings!.bindingManager.getBindingsForAgent('lead').find((b) => b.targetId === c.id)!;
    const use = async (tool: string) => {
      const name = A.tools!.buildToolName(binding(), tool);
      const result = await as(A, () => A.tools!.callTool('lead', name, { topic: 'work', body: 'from lead' }));
      return result.isError ? (result.content[0] as { text: string }).text : 'allowed';
    };
    const post = () => use('post_bulletin');
    const uses = async () => [await use('read_topic'), await use('post_bulletin')];
    const turnOff = () => as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => { m.disabledTools = { ...m.disabledTools, lead: SWITCHED }; }, { author: { agentId: 'admin', label: 'admin' } }));
    /** A save from the host's own tools dialog. */
    const saveHere = (tools: string[], turnOn: string[]) => as(A, () => A.grants!.applyConnectionTools('lead', c.id, tools, { turnOn }));
    const recorded = async () => (await as(A, () => A.host!.groupProjectHost.getMembership(c.id))).disabledTools?.lead;
    return { ...c, binding, post, uses, turnOff, saveHere, recorded };
  };
  const OFF = 'post_bulletin is turned off on this connection.';

  it('applies to its live binding at once, for reading and posting', async () => {
    const c = await setup();
    expect(await c.uses()).toEqual(['allowed', 'allowed']);
    await c.turnOff();
    expect(c.binding().disabledTools).toEqual(expect.arrayContaining(SWITCHED));
    expect(await c.uses()).toEqual(DENIED.results);
  });

  it('is not undone by a save from a dialog on the host opened before it', async () => {
    const c = await setup();
    await c.turnOff();
    await c.saveHere(['delete_messages'], []);
    expect(await c.recorded()).toEqual(expect.arrayContaining([...SWITCHED, 'delete_messages']));
    expect(await c.uses()).toEqual(DENIED.results);
  });

  it('is undone for the tool the host turns on', async () => {
    const c = await setup();
    await c.turnOff();
    await c.saveHere([], ['read_topic']);
    expect(await c.recorded()).toEqual(['post_bulletin']);
    expect(await c.uses()).toEqual(['allowed', OFF]);
  });

  it('is applied again after an earlier change on the host that was still landing', async () => {
    const c = await setup();
    await c.turnOff();
    A.bindings!.bindingManager.setDisabledTools('lead', c.id, []);
    await as(A, async () => { A.grants!.holdCopyMemberTools(c.id); });
    await vi.waitFor(() => expect(c.binding().disabledTools).toContain('post_bulletin'), { timeout: 4_000 });
    expect(await c.post()).toBe(OFF);
  });
});

describe('default switches changed from a copy', () => {
  const X = 'post_bulletin', Y = 'read_topic';
  const setup = async (hostOff: string[] = [], synced = true) => {
    const c = await copy();
    await as(A, () => A.host!.groupProjectHost.update(c.id, wholeList(hostOff)));
    if (synced) await c.sync();
    const defaults = async () => (await as(A, () => A.host!.groupProjectHost.get(c.id)))!.metadata.defaultDisabledTools;
    const set = (disabled: string[], enable?: string[], apply = false) => manageB(c.id, 'set_group_project_default_tools', { disabled_tools: disabled, apply_to_existing: apply, ...(enable && { enable_tools: enable }) });
    return { ...c, defaults, set };
  };

  it('are merged into the host’s current ones while the copy is behind', async () => {
    const c = await setup([X], false);
    expect((await c.set([Y])).isError).toBe(false);
    expect(await c.defaults()).toEqual([X, Y]);
  });

  it('turn on only what enable_tools names', async () => {
    const c = await setup([X, Y]);
    await c.set([]);
    expect(await c.defaults()).toEqual([X, Y]);
    const { reply } = await c.set([], [X]);
    expect(await c.defaults()).toEqual([Y]);
    expect(reply.result.defaults).toMatchObject({ disabledTools: [Y], stillOff: [] });
  });

  it('report a turn-on that is waiting as still off', async () => {
    const c = await setup([X]);
    down.add('Desk');
    const { reply } = await c.set([], [X]);
    expect(reply.result.defaults).toMatchObject({ disabledTools: [X], stillOff: [X] });
    await c.reconnect();
    expect(await c.defaults()).toEqual([]);
  });

  it('need the host’s admin grant', async () => {
    const c = await setup([X]);
    worldGrants().delete(own('admin'));
    expect((await c.set([], [X])).isError).toBe(true);
    expect(await c.defaults()).toEqual([X]);
  });

  it.each(['old', 'rolled-back'] as const)('are never taken as applied by a %s host', async (age) => {
    const c = await setup([X]);
    hostAge.value = age;
    forgetHostAge();
    const { isError, reply } = await c.set([Y], [X]);
    expect(isError).toBe(true);
    expect(reply.error.message).toContain('older Clubhouse');
    expect(await c.defaults()).toEqual([X]);
  });

  it('leave the rest of a save that doesn’t touch them going to an older host', async () => {
    const c = await setup([X]);
    hostAge.value = 'old';
    forgetHostAge();
    await as(B, () => B.host!.groupProjectHost.update(c.id, { description: 'New', ...wholeList([X]), defaultToolsOn: [] }, { author: { label: 'user' } }));
    expect((await as(A, () => A.host!.groupProjectHost.get(c.id)))!.description).toBe('New');
    expect(await c.defaults()).toEqual([X]);
  });

  it('refuses a whole list from this computer that would turn one back on', async () => {
    const c = await setup([X]);
    await expect(as(B, () => B.host!.groupProjectHost.update(c.id, wholeList([]), { author: { label: 'user' } }))).rejects.toThrow(BACK_ON);
    expect((await c.operations()).operations.filter((operation) => operation.op === 'update')).toEqual([]);
  });

  it('are refused by the host as a whole list from another computer unless it only adds', async () => {
    const c = await setup([X]);
    expect(await arrive(c.id, { op: 'update', fields: wholeList([Y]) }, { label: 'user' })).toMatchObject({ status: 'refused', reason: BACK_ON });
    expect(await c.defaults()).toEqual([X]);
    expect(await arrive(c.id, { op: 'update', fields: wholeList([X, Y]) }, { label: 'user' })).toMatchObject({ status: 'applied' });
    expect(await c.defaults()).toEqual([X, Y]);
  });

  it('turn a named tool on for existing members only when applied to them', async () => {
    const c = await setup([X, Y]);
    await c.switchOff([X, Y]);
    await c.set([], [X]);
    expect((await c.call()).results).toEqual([DENIED.results[0], DENIED.results[1]]);
    const { reply } = await c.set([], [X], true);
    expect(await c.hostRecord()).toEqual([Y]);
    await c.offAt([Y]);
    expect(reply.result.members).toContainEqual(expect.objectContaining({ agentId: 'builder', disabledTools: [Y], stillOff: [] }));
  });
});
