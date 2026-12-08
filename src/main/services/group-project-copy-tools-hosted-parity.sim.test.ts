/**
 * A member’s turned-off tools on a copy of a group project (#5096 follow-up,
 * split for #4526): hosted members changed from another device and connections
 * of another kind under the same id.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  B, UNAVAILABLE, as, copy, down, hosted, registerCopyToolsSimHooks, restartB, stops,
} from './__fixtures__/group-project-copy-tools-sim';
import type { GroupProjectMembership } from '../../shared/group-project-types';

registerCopyToolsSimHooks();

describe('a member of a group project held here, changed from another device', () => {
  const X = 'post_bulletin', Y = 'read_topic', Z = 'delete_messages';
  const setup = async () => {
    const h = await hosted([]);
    await h.settings([X]);
    const parity = (await import('./annex-connections-parity')).createDefaultAnnexConnectionsParityHost();
    const remote = (disabledTools: string[], options?: Record<string, unknown>) => as(B, () => parity.setDisabledToolsForRemote(
      { agentId: 'builder', targetId: h.id, disabledTools, ...(options && { options }) }, () => true));
    const record = h.own;
    const live = () => [...h.live().disabledTools ?? []].sort();
    const state = async () => ({ record: await record(), live: live(), operations: await as(B, () => B.host!.groupProjectHost.operations(h.id)) });
    return { ...h, remote, record, live, state };
  };

  it('takes a list that only turns tools off', async () => {
    const h = await setup();
    expect(await h.remote([X, Z])).toEqual({ status: 200, body: { ok: true } });
    expect([...await h.record() ?? []].sort()).toEqual([X, Z].sort());
    expect(h.live()).toEqual([X, Z].sort());
  });

  it.each([
    ['leaves out a tool that is off', [], undefined],
    ['turns one off and leaves another out', [Z], undefined],
    ['names another tool', [Z], { turnOn: [Y] }],
    ['draws the wire anew without it', [], { start: true }],
  ])('refuses the whole change, touching nothing, when it %s', async (_name, disabled, options) => {
    const h = await setup();
    const before = await h.state();
    expect(await h.remote(disabled, options)).toMatchObject(UNAVAILABLE);
    expect(await h.state()).toEqual(before);
    await restartB();
    expect(await h.record()).toEqual([X]);
    expect(h.live()).toEqual([X]);
  });

  it('turns on what it names', async () => {
    const h = await setup();
    expect(await h.remote([], { turnOn: [X] })).toEqual({ status: 200, body: { ok: true } });
    expect(await h.record()).toEqual([]);
    expect(h.live()).toEqual([]);
  });

  it('counts a tool only the live connection has off', async () => {
    const h = await setup();
    B.bindings!.bindingManager.setDisabledTools('builder', h.id, [X, Y]);
    expect(await h.remote([X])).toMatchObject(UNAVAILABLE);
    expect(await h.record()).toEqual([X]);
    expect(h.live()).toEqual([X, Y].sort());
  });

  it('refuses a list that a switch turned off meanwhile makes a turn-on', async () => {
    const h = await setup();
    const host = B.host!.groupProjectHost;
    const write = host.updateMembership.bind(host);
    const spy = vi.spyOn(host, 'updateMembership').mockImplementationOnce(async (...args) => {
      // Someone else turns a tool off after the request was checked.
      await write(h.id, (m: GroupProjectMembership) => { m.disabledTools = { ...m.disabledTools, builder: [X, Y] }; });
      return write(...args);
    });
    expect(await h.remote([X, Z])).toMatchObject(UNAVAILABLE);
    spy.mockRestore();
    expect([...await h.record() ?? []].sort()).toEqual([X, Y].sort());
  });

  it('refuses a change for a member with no connection here, saving it nowhere', async () => {
    const h = await setup();
    B.bindings!.bindingManager.unbind('builder', h.id);
    const store = await import('./connection-grants-store');
    expect(await h.remote([X, Z])).toMatchObject({ status: 409, body: { error: 'set_disabled_tools_refused', message: expect.stringContaining('Nothing was changed.') } });
    await expect(as(B, () => B.grants!.applyConnectionTools('builder', h.id, [X, Z]))).rejects.toThrow('Nothing was changed.');
    expect(await h.record()).toEqual([X]);
    expect(store.getConnectionDirection({ agentId: 'builder' }, { agentId: h.id })).toBeUndefined();
    // An agent connection that isn't bound now is still saved.
    await as(B, () => B.grants!.applyConnectionTools('builder', 'admin', [Z]));
    expect(store.getConnectionDirection({ agentId: 'builder' }, { agentId: 'admin' })?.disabledTools).toEqual([Z]);
  });

  it('leaves the record standing for a wire bound again', async () => {
    const h = await setup();
    expect(await h.remote([], { restore: true })).toEqual({ status: 200, body: { ok: true } });
    expect(await h.record()).toEqual([X]);
    expect(h.live()).toEqual([X]);
  });
});

describe('a connection of another kind under the same id', () => {
  const X = 'post_bulletin', Z = 'delete_messages';
  /** Off on an agent connection: names no group project list would keep. */
  const THEIRS = ['send_message', 'wake_agent'];
  /** `builder`'s connection under this id replaced by one of this kind, with these off. */
  const replace = (id: string, targetKind: 'agent' | 'browser' | 'group-project', off: string[]) => {
    const { bindingManager } = B.bindings!;
    bindingManager.unbind('builder', id);
    bindingManager.bind('builder', { targetId: id, targetKind, label: 'Other' });
    bindingManager.setDisabledTools('builder', id, [...off]);
  };
  const offOf = (id: string) => B.bindings!.bindingManager.getBindingsForAgent('builder').find((b) => b.targetId === id)?.disabledTools ?? [];
  const store = () => import('./connection-grants-store');
  /** An authorization whose `prepare` runs this first. */
  const during = (change: () => void) => ({ prepare: async () => { change(); }, check: () => {} });

  it.each([
    ['agent', [X, ...THEIRS]],
    ['group-project', [] as string[]],
  ] as const)('a turn-on the host accepts later, with a %s connection there by then', async (kind, expected) => {
    const c = await copy();
    await c.switchOff([X]);
    down.add('Desk');
    // The watch for the host's answer stops once the answer has been followed.
    const host = B.host!.groupProjectHost;
    const subscribe = host.onOperationsChanged.bind(host);
    const followed = vi.fn();
    const spy = vi.spyOn(host, 'onOperationsChanged').mockImplementationOnce((listener) => {
      const stop = subscribe(listener);
      return () => { followed(); stop(); };
    });
    await c.save([X, ...THEIRS], []);
    replace(c.id, kind, [X, ...THEIRS]);
    await c.reconnect();
    await vi.waitFor(() => expect(followed).toHaveBeenCalled(), { timeout: 4_000 });
    spy.mockRestore();
    expect(await c.hostRecord()).toEqual([]);
    expect(offOf(c.id)).toEqual(expected);
  });

  it.each([
    ['turns a tool on', [X, ...THEIRS]],
    ['only turns tools off', []],
  ])('a member change that %s, replaced before it is saved', async (_name, turnOn) => {
    const h = await hosted([]);
    await h.settings([X]);
    const change = as(B, () => {
      const pending = B.grants!.applyConnectionTools('builder', h.id, turnOn.length ? [Z] : [X, Z], { turnOn: [...turnOn] });
      replace(h.id, 'agent', THEIRS);
      return pending;
    });
    if (turnOn.length) {
      await expect(change).rejects.toThrow('Nothing was changed.');
      expect(await h.own()).toEqual([X]);
    } else {
      await change;
      expect([...await h.own() ?? []].sort()).toEqual([X, Z].sort());
    }
    expect(offOf(h.id)).toEqual(THEIRS);
  });

  it('turns nothing on for a member change whose connection is removed before it is saved', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    await expect(as(B, () => {
      const pending = B.grants!.applyConnectionTools('builder', h.id, [], { turnOn: [X] });
      B.bindings!.bindingManager.unbind('builder', h.id);
      return pending;
    })).rejects.toThrow('Nothing was changed.');
    expect(await h.own()).toEqual([X]);
  });

  it('is still turned on and off by a member change when it is the group project’s', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    await as(B, () => B.grants!.applyConnectionTools('builder', h.id, [Z], { turnOn: [X] }));
    expect(await h.own()).toEqual([Z]);
    expect(offOf(h.id)).toEqual([Z]);
  });

  it('keeps a member’s tools off when agent switches under that id change', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    stops.push(B.grants!.startConnectionGrants());
    const { setConnectionTools, removeConnectionDirection } = await store();
    await as(B, () => setConnectionTools({ agentId: 'builder' }, { agentId: h.id }, [Z]));
    expect(offOf(h.id)).toEqual([X]);
    await as(B, () => removeConnectionDirection({ agentId: 'builder' }, { agentId: h.id }));
    expect(offOf(h.id)).toEqual([X]);
  });

  it('keeps a member’s tools off when a source restores an agent connection under that id', async () => {
    const h = await hosted([]);
    await h.settings([X]);
    await as(B, async () => {
      B.persisted!.applyPersistedBinding({
        agentId: 'builder', targetId: h.id, targetKind: 'agent', label: 'Other',
        ...B.persisted!.startingTools({ disabledTools: [], enabledTools: [] }),
      });
    });
    expect(offOf(h.id)).toEqual([X]);
  });

  it.each([
    ['restored from saved agent switches', 'agent', true],
    ['restored with nothing saved', 'agent', false],
    ['of another sort', 'browser', false],
  ] as const)('keeps a member’s tools off when a connection %s is replaced while its change is authorized', async (_name, kind, saved) => {
    await hosted([]);
    const id = 'other-id';
    const { setConnectionTools } = await store();
    if (saved) await as(B, () => setConnectionTools({ agentId: 'builder' }, { agentId: id }, []));
    replace(id, kind, []);
    const precondition = during(() => replace(id, 'group-project', [X]));
    await as(B, () => B.grants!.applyConnectionTools('builder', id, [], { restore: kind === 'agent', precondition }));
    expect(offOf(id)).toEqual([X]);
  });
});
