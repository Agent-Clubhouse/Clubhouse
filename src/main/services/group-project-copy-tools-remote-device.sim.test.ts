/**
 * A member’s turned-off tools on a copy of a group project (#5096 follow-up,
 * split for #4526): switches changed on the host, copy members changed from
 * another device and default switches saved locally or remotely.
 */
import { describe, expect, it } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, ALLOWED, B, BACK_ON, HOST_WORDS, UNAVAILABLE, as, broken, copy, down, forgetHostAge, hostAge, hosted, onSend, registerCopyToolsSimHooks, restartB, sendFault, sent, wholeList,
} from './__tests__/group-project-copy-tools-sim';

registerCopyToolsSimHooks();

describe('switches changed on the computer that holds the group project', () => {
  const X = 'post_bulletin', Y = 'read_topic';
  const OFF = `${X} is turned off on this connection.`;

  it('keep an inherited default off for a member with no list of its own, through a restart', async () => {
    const h = await hosted([X]);
    expect(await h.own()).toBeUndefined();
    expect((await h.settings([Y])).reply.result.disabledTools).toEqual(expect.arrayContaining([X, Y]));
    expect(await h.own()).toEqual(expect.arrayContaining([X, Y]));
    await restartB();
    expect(await h.use(X)).toBe(OFF);
  });

  it('keep what a member was connected with off after the defaults change', async () => {
    const h = await hosted([X]);
    await h.setDefaults([], false, [X]);
    expect(await h.use(X)).toBe(OFF);
    await h.settings([Y]);
    await restartB();
    expect(await h.use(X)).toBe(OFF);
  });

  it('don’t give an existing member a default turned off after it was connected', async () => {
    const h = await hosted([]);
    await h.setDefaults([X], false);
    expect(await h.use(X)).toBe('allowed');
    await h.settings([Y]);
    expect(await h.own()).toEqual([Y]);
    await restartB();
    expect(await h.use(X)).toBe('allowed');
  });

  it('turn on only what enable_tools names', async () => {
    const h = await hosted([]);
    await h.settings([X, Y]);
    await h.settings([]);
    expect(await h.own()).toEqual([X, Y]);
    const { reply } = await h.settings([], [X]);
    expect(await h.own()).toEqual([Y]);
    expect(reply.result).toMatchObject({ disabledTools: [Y], stillOff: [] });
    expect(await h.use(X)).toBe('allowed');
  });

  it('do the same when defaults are applied to existing members', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    await h.setDefaults([Y], true);
    expect(await h.own()).toEqual(expect.arrayContaining([X, Y]));
    expect(await h.use(X)).toBe(OFF);
    await h.setDefaults([], true, [X]);
    expect(await h.own()).toEqual([Y]);
    expect(await h.use(X)).toBe('allowed');
  });

  it('are refused with nothing changed for a member with neither a list nor a connection here', async () => {
    const h = await hosted([X]);
    await as(B, () => B.host!.groupProjectHost.updateMembership(h.id, (m) => {
      m.explicit.push({ address: `lead@${A.fp}`, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
    })).catch(() => undefined);
    const before = await as(B, () => B.host!.groupProjectHost.getMembership(h.id));
    await expect(as(B, () => B.membership!.recordMemberDisabledTools(h.id, `lead@${A.fp}`, [Y], { turnOn: [] }))).rejects.toThrow('Nothing was changed.');
    expect(await as(B, () => B.host!.groupProjectHost.getMembership(h.id))).toEqual(before);
  });
});

describe('a copy’s member changed from another device', () => {
  const X = 'post_bulletin', Y = 'read_topic', Z = 'delete_messages';
  const setup = async (off: string[] = [X]) => {
    const c = await copy();
    if (off.length) await c.switchOff(off);
    const remote = async (disabledTools: string[], options?: Record<string, unknown>, authorized = () => true) => {
      const parity = (await import('./annex-connections-parity')).createDefaultAnnexConnectionsParityHost();
      return as(B, () => parity.setDisabledToolsForRemote({ agentId: 'builder', targetId: c.id, disabledTools, ...(options && { options }) }, authorized));
    };
    const state = async () => ({ record: await c.hostMap(), live: c.live()?.disabledTools, operations: await c.operations(), sends: sent.count });
    return { ...c, remote, state };
  };

  it('takes a list that only turns tools off, and says what is off', async () => {
    const c = await setup();
    expect(await c.remote([X, Z])).toEqual({ status: 200, body: { ok: true, disabledTools: expect.arrayContaining([X, Z]) } });
    expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Z]));
  });

  it.each([
    ['an older client leaving it out', undefined],
    ['a client naming another tool', { turnOn: [Y] }],
  ])('refuses the whole change, touching nothing, for %s', async (_name, options) => {
    const c = await setup();
    const before = await c.state();
    expect(await c.remote([Z], options)).toMatchObject(UNAVAILABLE);
    expect(await c.state()).toEqual(before);
    await c.restart();
    expect(await c.remote([Z], options)).toMatchObject(UNAVAILABLE);
    expect(await c.hostRecord()).toEqual([X]);
  });

  it('refuses the whole change toward a host that can’t take a turn-on', async () => {
    const c = await setup();
    hostAge.value = 'old';
    forgetHostAge();
    const before = await c.state();
    expect(await c.remote([Z], { turnOn: [X] })).toMatchObject(UNAVAILABLE);
    expect(await c.state()).toEqual(before);
  });

  it('refuses it while the saved switches can’t be read', async () => {
    const c = await setup();
    const repair = await broken((paths) => paths.networkOutboxPath());
    await c.restart();
    expect(await c.remote([])).toMatchObject(UNAVAILABLE);
    await repair();
  });

  it('turns on a named tool the host takes', async () => {
    const c = await setup();
    expect(await c.remote([], { turnOn: [X] })).toEqual({ status: 200, body: { ok: true, disabledTools: [] } });
    expect(await c.call()).toEqual(ALLOWED);
  });

  it('answers a named turn-on as pending while the host is away', async () => {
    const c = await setup();
    down.add('Desk');
    expect(await c.remote([Z], { turnOn: [X] })).toEqual({ status: 200, body: { ok: true, disabledTools: expect.arrayContaining([X, Z]), waitingForHost: true, operationId: expect.any(String) } });
    expect((await c.call()).results[1]).toBe(`${X} is turned off on this connection.`);
    await c.restart();
    expect((await c.call()).results[1]).toBe(`${X} is turned off on this connection.`);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Z]);
  });

  it.each([
    ['refuses it', () => { sendFault.value = 'refuse'; }],
    ['no longer takes switches after saying it did', () => { hostAge.value = 'rolled-back'; }],
  ])('says what stays off when the host %s', async (_name, break_) => {
    const c = await setup();
    // As the app runs it: what is kept off goes off on the live connection too.
    c.watch();
    break_();
    const reply = await c.remote([Z], { turnOn: [X] });
    expect(reply).toMatchObject({ status: 409, body: { error: 'set_disabled_tools_refused', disabledTools: expect.arrayContaining([X, Z]), keptOff: [Z] } });
    const body = reply.body as { message: string; operationId: string };
    expect(body.message).toBe('The group project’s computer didn’t take this change. Tools you turned off stay off for this member on that computer.');
    expect(JSON.stringify(reply.body)).not.toContain(HOST_WORDS);
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: body.operationId, outcome: expect.objectContaining({ status: 'refused' }) }));
    await c.offAt(expect.arrayContaining([X, Z]) as unknown as string[]);
    await c.restart();
    expect(c.live()?.disabledTools).toContain(Z);
  });

  it('says it is unconfirmed when the host’s answer is lost, and doesn’t send it again', async () => {
    const c = await setup();
    sendFault.value = 'lost';
    const reply = await c.remote([Z], { turnOn: [X] });
    expect(reply).toMatchObject({ status: 409, body: { error: 'set_disabled_tools_unconfirmed', disabledTools: expect.arrayContaining([X, Z]) } });
    const body = reply.body as { message: string; operationId: string };
    expect(body.message).toContain('may have applied');
    expect((await c.operations()).operations.map((operation) => operation.id)).toContain(body.operationId);
    expect((await c.call()).results[1]).toBe(`${X} is turned off on this connection.`);
    sendFault.value = null;
    const sends = sent.count;
    await c.reconnect();
    expect(sent.count).toBe(sends);
  });

  it('keeps the offs and says so when an older host can’t take an off-only change', async () => {
    const c = await setup();
    c.watch();
    hostAge.value = 'old';
    forgetHostAge();
    const reply = await c.remote([X, Z]);
    expect(reply).toMatchObject({ status: 409, body: { error: 'set_disabled_tools_refused', disabledTools: expect.arrayContaining([X, Z]), keptOff: [Z] } });
    expect(await c.hostRecord()).toEqual([X]);
    await c.restart();
    expect((await c.operations()).keptOff).toEqual([{ agentId: 'builder', tools: [Z], host: 'Desk' }]);
    expect(c.live()?.disabledTools).toEqual(expect.arrayContaining([X, Z]));
  });

  it('shows the host’s reason bounded, on one line and without its file paths', async () => {
    const c = await setup();
    sendFault.value = 'refuse';
    await c.remote([X, Z]);
    const reasons = (await c.operations()).operations.flatMap((operation) => (operation.outcome.status === 'refused' ? [operation.outcome.reason] : []));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('text the host wrote about (a file) and (a file)');
    expect(reasons[0]).not.toContain('someone');
    expect(reasons[0]).not.toContain('\n');
    expect(reasons[0].length).toBeLessThan(400);
  });

  // The host's answer, the route's reply, this app's own reading of it and the change list.
  it('is unknown at every step when the answer is lost, under one change id, also after a restart', async () => {
    const c = await setup();
    sendFault.value = 'lost';
    const reply = await c.remote([Z], { turnOn: [X] });
    const { readSetDisabledToolsReply } = await import('../../shared/__test-utils__/set-disabled-tools-reply');
    let read: unknown;
    try { readSetDisabledToolsReply(reply.status, JSON.stringify(reply.body)); } catch (err) { read = err; }
    expect(read).toMatchObject({ outcome: 'unknown', details: { code: 'set_disabled_tools_unconfirmed', operationId: expect.any(String) } });
    const operationId = (read as { details: { operationId: string } }).details.operationId;
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: operationId, outcome: expect.objectContaining({ status: 'unknown' }) }));
    sendFault.value = null;
    await c.restart();
    // A further change waits behind the unknown one: it names itself, and the unknown one stays listed.
    const after = await c.remote([X, Z]);
    expect(after).toMatchObject({ status: 200, body: { ok: true, unconfirmed: true, waitingForHost: true, operationId: expect.any(String) } });
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: operationId, outcome: expect.objectContaining({ status: 'unknown' }) }));
  });

  it('still says a queued turn-on is waiting after a restart, under the same id', async () => {
    const c = await setup();
    down.add('Desk');
    const first = await c.remote([], { turnOn: [X] });
    expect(first).toMatchObject({ status: 200, body: { waitingForHost: true, operationId: expect.any(String) } });
    const { operationId } = first.body as { operationId: string };
    await c.restart();
    expect(await c.remote([X])).toMatchObject({ status: 200, body: { ok: true, disabledTools: [X], waitingForHost: true, operationId: expect.any(String) } });
    expect((await c.operations()).operations.map((operation) => operation.id)).toContain(operationId);
  });

  const unwire = (c: { id: string }) => B.bindings!.bindingManager.unbind('builder', c.id);
  const reading = async (reply: { status: number; body: unknown }) => {
    const { readSetDisabledToolsReply } = await import('../../shared/__test-utils__/set-disabled-tools-reply');
    try { return readSetDisabledToolsReply(reply.status, JSON.stringify(reply.body)); } catch (err) { return err; }
  };

  it.each([
    ['the answer is lost', 'lost' as const, 'unknown', 'unknown', 'set_disabled_tools_unconfirmed'],
    ['the host doesn’t take it', 'refuse' as const, 'refused', 'refused', 'set_disabled_tools_refused'],
  ])('keeps the change’s id and its own words when the connection is removed and %s', async (_name, fault, outcome, listed, error) => {
    const c = await setup();
    sendFault.value = fault;
    onSend.run = () => unwire(c);
    const reply = await c.remote([X, Z]);
    expect(reply).toMatchObject({ status: 409, body: { error, operationId: expect.any(String) } });
    expect(JSON.stringify(reply.body)).not.toContain('text the host wrote');
    expect(await reading(reply)).toMatchObject({ outcome });
    const { operationId } = reply.body as { operationId: string };
    const sends = sent.count;
    sendFault.value = null;
    onSend.run = null;
    await c.restart();
    await c.reconnect();
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: operationId, outcome: expect.objectContaining({ status: listed }) }));
    expect(sent.count).toBe(sends);
  });

  it('says a change is waiting, with its id, when the connection is removed before the reply', async () => {
    const c = await setup();
    down.add('Desk');
    const stop = B.host!.groupProjectHost.onOperationsChanged(() => unwire(c));
    const reply = await c.remote([X, Z]);
    stop();
    expect(c.live()).toBeUndefined();
    expect(reply).toEqual({ status: 200, body: { ok: true, waitingForHost: true, operationId: expect.any(String) } });
    const { operationId } = reply.body as { operationId: string };
    const switchesSent = sent.switches;
    await c.restart();
    await c.reconnect();
    await c.reconnect();
    expect(sent.switches).toBe(switchesSent + 1);
    expect((await c.operations()).operations).toContainEqual(expect.objectContaining({ id: operationId, outcome: expect.objectContaining({ status: 'applied' }) }));
    expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Z]));
  });

  it('stays a 403 for a caller that isn’t authorized', async () => {
    const c = await setup();
    expect(await c.remote([], undefined, () => false)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });
});

describe('default switches saved as the app or another device saves them', () => {
  const X = 'post_bulletin', Y = 'read_topic';
  const setup = async () => {
    const h = await hosted([X]);
    const saved = async () => (await as(B, () => B.host!.groupProjectHost.get(h.id)))!;
    const save = (fields: Parameters<typeof import('./group-project-host')['groupProjectHost']['update']>[1]) => as(B, () => B.host!.groupProjectHost.update(h.id, fields, { author: { label: 'user' } }));
    return { ...h, saved, save };
  };

  it('takes a list that only turns tools off', async () => {
    const h = await setup();
    await h.save(wholeList([X, Y]));
    expect((await h.saved()).metadata.defaultDisabledTools).toEqual([X, Y]);
  });

  it.each([
    ['leaving a default out', wholeList([])],
    ['turning one off and leaving another out', wholeList([Y])],
    ['naming them in something other than a list', { metadata: { ...wholeList([]).metadata, defaultToolsOn: X } }],
  ])('refuses the whole save, its other fields included, when %s', async (_name, fields) => {
    const h = await setup();
    const before = await h.saved();
    await expect(h.save({ name: 'Renamed', description: 'New', ...fields })).rejects.toThrow(BACK_ON);
    expect(await h.saved()).toEqual(before);
  });

  it('turns on what a device elsewhere names with the list, and doesn’t save the names', async () => {
    const h = await setup();
    await h.save({ metadata: { ...wholeList([Y]).metadata, defaultToolsOn: [X] } });
    const { metadata } = await h.saved();
    expect(metadata.defaultDisabledTools).toEqual([Y]);
    expect(metadata).not.toHaveProperty('defaultToolsOn');
  });
});
