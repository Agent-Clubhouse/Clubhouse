/**
 * A member’s turned-off tools on a copy of a group project (#5096 follow-up,
 * split for #4526): member connected under a default the host has since allowed.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, ALLOWED, B, BUILDER, DENIED, WRITES, arrive, as, broken, copy, down, hostAge, hostSays, noSync, onSend, own, registerCopyToolsSimHooks, sendFault, sent, turnedOffFor, wholeList,
} from './__tests__/group-project-copy-tools-sim';
import * as fsp from 'fs/promises';

registerCopyToolsSimHooks();

describe('a member connected under a default the host has since allowed', () => {
  const X = 'post_bulletin', Y = 'read_topic', Z = 'delete_messages';
  const setup = async () => {
    const c = await copy();
    const hostDefaults = (off: string[], on: string[] = []) => as(A, () => A.host!.groupProjectHost.update(c.id, { ...wholeList(off), defaultToolsOn: on }));
    await hostDefaults([X]);
    await c.sync();
    await c.rebindRemoved();
    expect(c.live()?.disabledTools).toEqual([X]);
    await hostDefaults([], [X]);
    await c.sync();
    const rebound = async () => {
      await c.restart();
      await c.rebindRemoved();
      return c.live()?.disabledTools ?? [];
    };
    return { ...c, hostDefaults, rebound };
  };
  const sorted = async (tools: Promise<string[] | undefined>) => [...(await tools) ?? []].sort();
  const BOTH = [X, Y].sort();
  const hostPost = (id: string) => arrive(id, WRITES[0][1]('late'), BUILDER);
  const switches = (change: Record<string, unknown>, address = own('builder')) => ({
    op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {}, memberTools: { [address]: { off: [], on: [], ...change } } },
  });

  // What the change below is measured against: with no change, the host's default decides at the next binding.
  it('comes back on at the next binding when nothing is changed', async () => {
    const c = await setup();
    expect(await hostPost(c.id)).toMatchObject({ status: 'applied' });
    expect(await c.rebound()).toEqual([]);
    expect(await c.call()).toEqual(ALLOWED);
  });

  it('stays off, here and at the host, when a different tool is turned off', async () => {
    const c = await setup();
    await c.save([], [Y]);
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect(await c.call()).toEqual(DENIED);
    expect(await hostPost(c.id)).toMatchObject(turnedOffFor(X));
    await c.sync();
    expect((await c.rebound()).sort()).toEqual(BOTH);
    expect(await c.call()).toEqual(DENIED);
    expect(await c.operations()).not.toHaveProperty('keptOff');
  });

  it('stays off through a restart while the change waits', async () => {
    const c = await setup();
    down.add('Desk');
    await c.save([], [Y]);
    expect((await c.rebound()).sort()).toEqual(BOTH);
    await c.reconnect();
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect((await c.rebound()).sort()).toEqual(BOTH);
  });

  it('is the same after saving the same list again, whatever the defaults do next', async () => {
    const c = await setup();
    await c.save([], [Y]);
    await c.save([], [Y]);
    await c.sync();
    await c.hostDefaults([Z]);
    await c.sync();
    await c.save([], [Y]);
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
  });

  it('keeps a default turned off since, as well', async () => {
    const c = await setup();
    await c.hostDefaults([Z]);
    await c.save([], [Y]);
    expect(await sorted(c.hostRecord())).toEqual([X, Y, Z].sort());
  });

  it('is not added to the member’s list by a canvas wire bound again', async () => {
    const c = await setup();
    await as(B, () => B.grants!.applyConnectionTools('builder', c.id, [], { restore: true }));
    expect(await c.hostRecord()).toEqual([]);
    await c.restart();
    await c.sync();
    expect(await c.hostRecord()).toEqual([]);
  });

  it('stays off when defaults are applied to existing connections', async () => {
    const c = await setup();
    await c.manage('set_group_project_default_tools', { disabled_tools: [Y], apply_to_existing: true });
    await c.sync();
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect((await c.rebound()).sort()).toEqual(BOTH);
    // The other member was connected without it, and gets only what was asked.
    expect((await c.hostMap())[own('admin')]).toEqual([Y]);
  });

  it('comes on when it is named to turn on', async () => {
    const c = await setup();
    await c.save([X], [Y]);
    expect(await c.hostRecord()).toEqual([Y]);
    expect(await c.rebound()).toEqual([Y]);
  });

  it('is not taken back off by a change made while its turn-on waits', async () => {
    const c = await setup();
    down.add('Desk');
    await c.save([X], []);
    await c.save([], [Y]);
    await c.restart();
    await c.save([], [Y]);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Y]);
  });

  it('is kept off here when the host refuses the change', async () => {
    const c = await setup();
    sendFault.value = 'refuse';
    await c.save([], [Y]).catch(() => {});
    sendFault.value = null;
    expect(await c.hostRecord()).toBeUndefined();
    expect((await c.rebound()).sort()).toEqual(BOTH);
  });

  it('is kept off here when the host reads past what the connection has off', async () => {
    const c = await setup();
    hostAge.value = 'before-held';
    await c.save([], [Y]).catch(() => {});
    expect(await c.hostRecord()).toEqual([Y]);
    expect((await c.rebound()).sort()).toEqual(BOTH);
  });

  it('is not sent, and nothing is turned on, while what is off here can’t be read', async () => {
    const c = await setup();
    const repair = await broken((paths) => paths.networkKeptToolsPath());
    await c.restart();
    await c.switched(true);
    const before = sent.count;
    const refused = await c.save([], [Y]).then(() => undefined, (err: Error) => err);
    expect(refused?.message).toContain('can’t read what is off');
    // Refused before there was a change, so it names none.
    expect(refused).not.toHaveProperty('operationId');
    expect(sent.count).toBe(before);
    expect(await c.call()).toEqual(DENIED);
    await repair();
  });

  it.each([
    ['an empty list', { held: [] }],
    ['a partial list', { held: [Y] }],
    ['no list', {}],
    ['a list of unknown tools', { held: ['nothing_here'] }],
  ])('and other denies the host has accepted are not removed by %s', async (_name, change) => {
    const c = await setup();
    await c.hostSets([X, Z]);
    expect(await arrive(c.id, switches(change), { label: 'membership' })).toMatchObject({ status: 'applied' });
    expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Z]));
    expect(await c.hostRecord()).not.toContain('nothing_here');
  });

  it('can’t be named as off for a member by another computer’s say-so', async () => {
    const c = await setup();
    const refused = { status: 'refused', reason: 'What is off for a member can only come from its own computer, while it is a member.' };
    for (const address of ['lead', `stranger@${B.fp}`]) {
      expect(await arrive(c.id, switches({ held: [X] }, address), { label: 'user' })).toMatchObject(refused);
    }
    expect(await c.hostMap()).toEqual({});
  });

  it('is never turned on by what the connection has off', async () => {
    const c = await setup();
    await c.hostSets([Z]);
    await arrive(c.id, switches({ held: [Z] }), { label: 'membership' });
    expect(await c.hostRecord()).toEqual([Z]);
    expect(await c.hostMap()).toEqual({ [own('builder')]: [Z] });
  });

  // A named turn-on is a request. Until the host accepts it, a change captures the tool as off.
  const xHere = async (c: Awaited<ReturnType<typeof setup>>) => (await c.call()).results[1];
  const X_OFF = `${X} is turned off on this connection.`;
  const turnOnX = (c: Awaited<ReturnType<typeof setup>>) => c.save([X], []).catch(() => {});
  const turnOffY = (c: Awaited<ReturnType<typeof setup>>) => c.save([], [Y]).catch(() => {});
  const unknownIds = async (c: Awaited<ReturnType<typeof setup>>) => (await c.operations()).operations.filter((operation) => operation.outcome.status === 'unknown').map((operation) => operation.id);

  it.each([
    ['on the way to the host', 'vanish' as const],
    ['on the way back, after the host applied it', 'lost' as const],
  ])('stays off when its turn-on is lost %s', async (_name, fault) => {
    const c = await setup();
    sendFault.value = fault;
    await turnOnX(c);
    sendFault.value = null;
    const [unknown] = await unknownIds(c);
    await turnOffY(c);
    expect(await xHere(c)).toBe(X_OFF);
    expect(await c.rebound()).toContain(X);
    expect(await xHere(c)).toBe(X_OFF);
    await c.reconnect();
    expect(await c.rebound()).toContain(X);
    expect(await xHere(c)).toBe(X_OFF);
    // The same change stays unknown, and the turn-on went once.
    expect(await unknownIds(c)).toEqual([unknown]);
    expect(sent.switches).toBe(1);
  });

  it('stays off, here and at the host, when its turn-on is refused', async () => {
    const c = await setup();
    sendFault.value = 'refuse-turn-ons';
    await turnOnX(c);
    sendFault.value = null;
    await turnOffY(c);
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect(await hostPost(c.id)).toMatchObject(turnedOffFor(X));
    expect((await c.rebound()).sort()).toEqual(BOTH);
    expect(await xHere(c)).toBe(X_OFF);
  });

  it('stays off when its waiting turn-on is refused, with the other change waiting behind it', async () => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    sendFault.value = 'refuse-turn-ons';
    await c.reconnect();
    expect(await sorted(c.hostRecord())).toEqual(BOTH);
    expect(await hostPost(c.id)).toMatchObject(turnedOffFor(X));
    expect((await c.rebound()).sort()).toEqual(BOTH);
    expect(await xHere(c)).toBe(X_OFF);
  });

  it('stays off when its waiting turn-on is lost, with the other change waiting behind it', async () => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    sendFault.value = 'vanish';
    down.delete('Desk');
    await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp)).catch(() => {});
    sendFault.value = null;
    await c.reconnect();
    expect(await c.hostRecord()).toBeUndefined();
    expect(await c.rebound()).toContain(X);
    expect(await xHere(c)).toBe(X_OFF);
    expect(await unknownIds(c)).toHaveLength(1);
  });

  it.each([
    ['at once', false, false],
    ['from the queue, with the other change behind it', true, false],
    ['from the queue, while this copy hasn’t caught up', true, true],
  ])('is on, and stays on, once the host accepts its turn-on %s', async (_name, queued, behind) => {
    const c = await setup();
    if (queued) down.add('Desk');
    await turnOnX(c);
    if (behind) {
      noSync.add('Studio');
      down.delete('Desk');
      await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp)).catch(() => {});
    }
    await turnOffY(c);
    noSync.clear();
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Y]);
    expect(await hostPost(c.id)).toMatchObject({ status: 'applied' });
    expect(await c.rebound()).toEqual([Y]);
    expect(await xHere(c)).toBe('allowed');
  });

  const queueFile = () => as(B, async () => (await import('./group-project-paths')).networkOutboxPath());
  const queued = async () => (JSON.parse(await fsp.readFile(await queueFile(), 'utf-8')) as { items: Array<Record<string, unknown>> }).items;
  const heldIn = (item: Record<string, unknown>) => (
    Object.values((item.write as { patch: { memberTools: Record<string, { held?: string[] }> } }).patch.memberTools)[0].held?.slice().sort());
  /** The host takes what is sent first, then goes away before anything else leaves. */
  const sendOnlyTheFirst = async () => {
    onSend.run = () => down.add('Desk');
    down.delete('Desk');
    await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp)).catch(() => {});
    onSend.run = null;
  };

  it('keeps the edit to a waiting change through a restart, under its id and author', async () => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    const [, before] = await queued();
    expect(heldIn(before)).toEqual(BOTH);
    await sendOnlyTheFirst();
    await c.restart();
    const [left, ...more] = await queued();
    expect(more).toEqual([]);
    expect(left).toMatchObject({ id: before.id, author: before.author, queuedAt: before.queuedAt, groupProjectId: before.groupProjectId });
    // Only what this change turns off itself is left.
    expect(heldIn(left)).toEqual([Y]);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Y]);
    expect((await c.operations()).operations.find((operation) => operation.id === before.id)?.outcome.status).toBe('applied');
  });

  type Queued = Record<string, unknown>;
  /** A later change that can't leave yet: another author's, behind one of theirs still unanswered. */
  const stuck = (off: Queued, over: Queued = {}) => {
    const waiting: Queued = { ...off, ...over, id: 'behind', author: { label: 'builder', agentId: 'builder' } };
    return [{ ...waiting, id: 'unanswered', attempt: { version: 1, batchId: 'sent', since: new Date().toISOString(), sourceMachine: B.fp, host: A.fp, payloadHash: 'x' } }, waiting];
  };
  it.each<[string, (on: Queued, off: Queued) => Queued[], boolean, number]>([
    ['the change behind it holds the tool off', (on, off) => [on, off], false, 1],
    ['only another group project’s change holds it off', (on, off) => [on, ...stuck(off, { groupProjectId: 'gp_other' })], false, 0],
    ['only a change ahead of it holds it off', (on, off) => [...stuck(off), on], false, 0],
    ['the change holding it off is gone once the queue is locked', (on) => [on], true, 0],
  ])('saves the queue after an applied turn-on only when it changes it: %s', async (_name, arrange, seenBefore, saves) => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    const [on, off] = await queued();
    await fsp.writeFile(await queueFile(), JSON.stringify({ version: 1, items: arrange(on, off) }));
    await c.restart();
    type Sender = { releaseHeld(...args: unknown[]): Promise<void>; outbox: { save(...args: unknown[]): Promise<void>; load(): Promise<unknown[]> } };
    const { sender } = B.host!.groupProjectHost as unknown as { sender: Sender };
    const save = vi.spyOn(sender.outbox, 'save');
    const release = sender.releaseHeld.bind(sender);
    const made: number[] = [];
    const spy = vi.spyOn(sender, 'releaseHeld').mockImplementation(async (...args) => {
      // The first read sees a change that the read under the lock doesn't.
      if (seenBefore) vi.spyOn(sender.outbox, 'load').mockResolvedValueOnce([...await sender.outbox.load(), off]);
      const before = save.mock.calls.length;
      await release(...args);
      made.push(save.mock.calls.length - before);
    });
    await sendOnlyTheFirst();
    spy.mockRestore();
    save.mockRestore();
    expect(made).toEqual([saves]);
  });

  it.each([
    // Another author's, so its missing answer doesn't also hold up the turn-on.
    ['waiting for its answer',() => ({ author: { label: 'builder', agentId: 'builder' }, attempt: { version: 1, batchId: 'sent', since: new Date().toISOString(), sourceMachine: B.fp, host: A.fp, payloadHash: 'x' } })],
    ['sent once and waiting to go again', () => ({ membershipQualified: true })],
  ])('does not edit a change that is %s', async (_name, sentOnce) => {
    const c = await setup();
    down.add('Desk');
    await turnOnX(c);
    await turnOffY(c);
    const [on, off] = await queued();
    await fsp.writeFile(await queueFile(), JSON.stringify({ version: 1, items: [on, { ...off, ...sentOnce() }] }));
    await c.restart();
    const [, before] = await queued();
    await sendOnlyTheFirst();
    expect(await queued()).toEqual([before]);
  });

  it.each([
    ['says version 1', { v: 1, memberTools: 1 }],
    ['leaves it out', { v: 1 }],
  ])('sends nothing to a host whose capability answer %s', async (_name, body) => {
    const c = await setup();
    hostSays.body = body;
    await as(B, async () => B.host!.groupProjectHost.forgetHostSupport(A.fp));
    const before = sent.count;
    await turnOffY(c);
    await c.reconnect();
    expect(sent.count).toBe(before);
    expect(await c.hostRecord()).toBeUndefined();
    expect([...c.live()?.disabledTools ?? []].sort()).toEqual(BOTH);
  });

  it('keeps both members’ changes made while the host was away', async () => {
    const c = await setup();
    down.add('Desk');
    await c.save([], [Y]);
    await as(B, () => B.grants!.applyConnectionTools('admin', c.id, [Z], { turnOn: [] }));
    await c.reconnect();
    const map = await c.hostMap();
    expect([...map[own('builder')]].sort()).toEqual(BOTH);
    expect(map[own('admin')]).toEqual([Z]);
  });
});
