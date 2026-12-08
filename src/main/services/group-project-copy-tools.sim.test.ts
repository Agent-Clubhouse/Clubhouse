/**
 * A member’s turned-off tools on a copy of a group project (#5096 follow-up,
 * split for #4526): host sync, queued turn-offs, management tools, unreadable
 * saved state and un-synced host turn-offs.
 */
import { describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, ALLOWED, B, DENIED, SWITCHED, as, broken, copy, down, linkFor, noSync, registerCopyToolsSimHooks,
} from './__fixtures__/group-project-copy-tools-sim';

registerCopyToolsSimHooks();

describe('tools the host’s record turns off', () => {
  it('go off on a live binding when the copy catches up, and stay off', async () => {
    const c = await copy();
    expect(await c.call()).toEqual(ALLOWED);
    await c.hostSets(SWITCHED);
    await c.sync();
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
    await c.bind();
    expect(await c.call()).toEqual(DENIED);
    await c.restart();
    expect(await c.call()).toEqual(DENIED);
  });

  it('go off on the sync alone, while membership is watched', async () => {
    const c = await copy();
    c.watch();
    await c.hostSets(SWITCHED);
    await as(B, () => B.host!.groupProjectHost.syncFrom(A.fp));
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it('are not turned on again by a sync alone', async () => {
    const c = await copy();
    await c.hostSets(SWITCHED);
    await c.sync();
    await c.offAt(SWITCHED);
    await c.hostSets([]);
    await c.sync();
    expect(await c.call()).toEqual(DENIED);
    await c.restart();
    expect(await c.call()).toEqual(ALLOWED);
  });
});

describe('a turn-off still waiting for the host', () => {
  it('stays off through reconnect and acceptance', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    expect(await c.call()).toEqual(DENIED);
    down.delete('Desk');
    expect(await c.call()).toEqual(DENIED);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it('stays off when persisted bindings are rebuilt', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await c.bind();
    expect(await c.call()).toEqual(DENIED);
  });

  it('is off on a binding that was removed and made again', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await c.rebindRemoved();
    expect(await c.call()).toEqual(DENIED);
  });

  it('is off after a restart, and still off once the host has accepted it', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await c.restart();
    expect(await c.hostRecord()).toBeUndefined();
    expect(await c.call()).toEqual(DENIED);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it('is not undone after a restart while a later turn-on is also waiting', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await c.restart();
    await c.switchOff([]);
    expect(await c.call()).toEqual(DENIED);
  });

  it('queued by another writer goes off on a live binding as it is queued', async () => {
    const c = await copy();
    c.watch();
    down.add('Desk');
    await as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => { m.disabledTools = { [`builder@${B.fp}`]: [...SWITCHED] }; }));
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

describe.each([
  ['member settings', (c: Awaited<ReturnType<typeof copy>>, tools: string[]) => c.manage('set_group_project_member_settings', { agent: 'builder', disabled_tools: tools })],
  ['default tools applied to existing members', (c: Awaited<ReturnType<typeof copy>>, tools: string[]) => c.manage('set_group_project_default_tools', { disabled_tools: tools, apply_to_existing: true })],
])('the management tool for %s on a copy', (_name, set) => {
  it('turns tools off at once when the host takes the change', async () => {
    const c = await copy();
    await set(c, SWITCHED);
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it('turns tools off at once while the change waits, and keeps them off afterwards', async () => {
    const c = await copy();
    down.add('Desk');
    await set(c, SWITCHED);
    expect(await c.call()).toEqual(DENIED);
    await c.reconnect();
    expect(await c.call()).toEqual(DENIED);
  });

  it('turns nothing on from a list that only leaves tools out', async () => {
    const c = await copy();
    await set(c, SWITCHED);
    await set(c, []);
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

describe('member settings that name what to turn on, on a copy', () => {
  const set = (c: Awaited<ReturnType<typeof copy>>, disabled: string[], enable?: string[]) =>
    c.manage('set_group_project_member_settings', { agent: 'builder', disabled_tools: disabled, ...(enable && { enable_tools: enable }) });

  it('turns them on when the host takes the change', async () => {
    const c = await copy();
    await set(c, SWITCHED);
    await set(c, [], SWITCHED);
    expect(await c.hostRecord()).toEqual([]);
    expect(await c.call()).toEqual(ALLOWED);
  });

  it('turns nothing on while the change waits', async () => {
    const c = await copy();
    await set(c, SWITCHED);
    down.add('Desk');
    await set(c, [], SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

it('member settings change nothing once the member’s connection is gone', async () => {
  const c = await copy();
  const host = B.host!.groupProjectHost;
  const get = host.get.bind(host);
  const spy = vi.spyOn(host, 'get').mockImplementation(async (id) => {
    B.bindings!.bindingManager.unbind('builder', id);
    return get(id);
  });
  const registry = await import('./clubhouse-mcp/tool-registry');
  const result = await as(B, () => registry.callTool('admin', 'set_group_project_member_settings', { group_project: c.id, agent: 'builder', disabled_tools: SWITCHED }));
  spy.mockRestore();
  expect((result.content[0] as { text: string }).text).toContain('no local membership connection');
  const connections = await import('./connection-grants-store');
  expect(connections.listAllConnectionDirections()).toEqual([]);
});

describe('a copy whose saved state can’t be read', () => {
  it('has every tool off after a restart with an unreadable queue, until it reads', async () => {
    const c = await copy();
    const repair = await broken((paths) => paths.networkOutboxPath());
    await c.restart();
    await c.switched(true);
    expect(await c.call()).toEqual(DENIED);
    await repair();
    await c.sync();
    await c.switched(false);
    expect(await c.call()).toEqual(ALLOWED);
  });

  const row = { groupProjectId: 'gp', address: 'member', tools: [], seq: 1 };
  it.each([
    ['applied switches without a group project', 'networkAcceptedPath' as const, { ...row, groupProjectId: 1 }],
    ['applied switches without a member', 'networkAcceptedPath' as const, { ...row, address: null }],
    ['switches kept here without a member', 'networkKeptToolsPath' as const, { ...row, address: undefined }],
  ])('has every tool off after a restart with a file of %s', async (_name, path, item) => {
    const c = await copy();
    await broken((paths) => paths[path](), JSON.stringify({ version: 1, items: [item] }));
    await c.restart();
    await c.switched(true);
    expect(await c.call()).toEqual(DENIED);
  });

  it.each([
    ['the queue', (id: string) => (paths: typeof import('./group-project-paths')) => (void id, paths.networkOutboxPath())],
    ['the record', (id: string) => (paths: typeof import('./group-project-paths')) => paths.membershipPath(id)],
  ])('holds every tool off a wire bound again while %s is unreadable', async (_name, file) => {
    const c = await copy();
    await c.restart();
    const repair = await broken(file(c.id));
    const wired = async () => {
      c.watch();
      const grants = await import('./connection-grants');
      B.bindings!.bindingManager.unbind('builder', c.id);
      B.bindings!.bindingManager.bind('builder', { targetId: c.id, targetKind: 'group-project', label: 'Launch' });
      return grants;
    };
    B.host!.groupProjectHost._resetForTesting();
    B.host!.groupProjectHost.setNetworkLink(linkFor(B));
    const grants = await as(B, wired);
    await c.switched(true);
    expect(await c.call()).toEqual(DENIED);
    // Neither restoring the wire nor turning everything on opens one.
    // A save that fails is reported as before; either way nothing opens.
    await as(B, () => grants.applyConnectionTools('builder', c.id, [], { restore: true }).catch(() => []));
    expect(await c.call()).toEqual(DENIED);
    await as(B, () => grants.applyConnectionTools('builder', c.id, []).catch(() => []));
    expect(await c.call()).toEqual(DENIED);
    await repair();
  });
});

describe('a turn-off the host applied that the copy hasn’t caught up with', () => {
  it.each([
    ['sent at once', false],
    ['sent from the queue', true],
  ])('stays off after a restart when %s', async (_name, queued) => {
    const c = await copy();
    if (queued) down.add('Desk');
    if (queued) await c.switchOff();
    down.delete('Desk');
    noSync.add('Studio');
    // The flush sends the change, then fails to catch up.
    if (queued) await as(B, () => B.host!.groupProjectHost.flushOutbox(A.fp).catch(() => {}));
    else await c.switchOff();
    expect(await c.hostRecord()).toEqual(SWITCHED);
    await c.restart();
    await c.switched(true);
    expect(await c.call()).toEqual(DENIED);

    noSync.delete('Studio');
    await c.sync();
    expect(await c.call()).toEqual(DENIED);
    // Once caught up, the record decides again.
    await c.hostSets([]);
    await c.sync();
    await c.restart();
    expect(await c.call()).toEqual(ALLOWED);
  });

  it('keeps off only what a later change left off', async () => {
    const c = await copy();
    noSync.add('Studio');
    await c.switchOff();
    await c.switchOff(['read_topic']);
    await c.restart();
    await vi.waitFor(() => expect(c.live()?.disabledTools ?? []).toEqual(['read_topic']), { timeout: 4_000 });
    noSync.delete('Studio');
    await c.sync();
    expect(c.live()?.disabledTools ?? []).toEqual(['read_topic']);
    expect((await c.call()).results).toEqual(['read_topic is turned off on this connection.', 'allowed']);
  });

  it('is replaced by a later turn-on the host applied', async () => {
    const c = await copy();
    noSync.add('Studio');
    await c.switchOff();
    await c.switchOff([]);
    noSync.delete('Studio');
    await c.sync();
    await c.restart();
    expect(await c.call()).toEqual(ALLOWED);
  });
});

it('a change to the group project’s defaults alone leaves an existing member’s live tools as they are', async () => {
  const c = await copy();
  const held = vi.spyOn(B.membership!, 'recordedMemberToolsOff');
  await as(A, () => A.host!.groupProjectHost.update(c.id, { metadata: { defaultDisabledTools: SWITCHED, defaultDisabledToolsVersion: 2 } }));
  await c.sync();
  // The hold that follows the sync has read the record and applied it.
  await vi.waitFor(() => expect(held).toHaveBeenCalled());
  await Promise.all(held.mock.results.map((result) => result.value));
  await new Promise((resolve) => setImmediate(resolve));
  expect(c.live()?.disabledTools ?? []).toEqual([]);
  expect(await c.call()).toEqual(ALLOWED);
});

it('a waiting turn-on from member settings applies once the host has accepted it', async () => {
  const c = await copy();
  await c.switchOff();
  down.add('Desk');
  await c.manage('set_group_project_member_settings', { agent: 'builder', disabled_tools: [], enable_tools: SWITCHED });
  expect(await c.call()).toEqual(DENIED);
  await c.reconnect();
  await c.offAt([]);
  expect(await c.call()).toEqual(ALLOWED);
});
