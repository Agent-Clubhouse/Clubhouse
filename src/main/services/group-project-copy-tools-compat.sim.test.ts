/**
 * A member’s turned-off tools on a copy of a group project (#5096 follow-up,
 * split for #4526): cross-version host/copy compatibility, explicit turn-on
 * merges, member spelling and non-version host refusals.
 */
import { describe, expect, it } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import {
  A, ALLOWED, B, BUILDER, DENIED, SWITCHED, WRITES, arrive, as, copy, down, forgetHostAge, hostAge, own, registerCopyToolsSimHooks, turnedOffFor, worldGrants,
} from './__tests__/group-project-copy-tools-sim';
import * as fsp from 'fs/promises';

registerCopyToolsSimHooks();

describe('a new copy with a new host', () => {
  it('keeps both members’ turn-offs made while the host was away', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    await as(B, async () => (await import('./connection-grants')).applyConnectionTools('admin', c.id, [...SWITCHED]));
    await c.reconnect();
    expect(await c.hostMap()).toEqual({ [own('builder')]: SWITCHED, [own('admin')]: SWITCHED });
    await c.restart();
    expect(await c.call()).toEqual(DENIED);
  });

  it.each([
    ['the app’s switches', (c: Awaited<ReturnType<typeof copy>>) => c.switchOff(['post_bulletin'])],
    ['the management tool', (c: Awaited<ReturnType<typeof copy>>) => c.manage('set_group_project_member_settings', { agent: 'builder', disabled_tools: ['post_bulletin'] })],
  ])('leaves what the host turned off for others when the change comes from %s', async (_name, change) => {
    const c = await copy();
    down.add('Desk');
    await c.hostMapSets({ lead: SWITCHED, [own('admin')]: SWITCHED });
    await change(c);
    await c.reconnect();
    expect(await c.hostMap()).toEqual({ lead: SWITCHED, [own('admin')]: SWITCHED, [own('builder')]: ['post_bulletin'] });
    expect((await c.call()).results).toEqual(['allowed', DENIED.results[1]]);
  });

  it('turns on only what the copy turned on, not what the host has since turned off', async () => {
    const c = await copy();
    await c.switchOff(['post_bulletin']);
    down.add('Desk');
    await c.hostSets(SWITCHED);
    await c.switchOff([]);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual(['read_topic']);
    await c.offAt(['read_topic']);
    expect((await c.call()).results).toEqual([DENIED.results[0], 'allowed']);
  });

  it('turns no member’s tools on from a default list that only leaves them out', async () => {
    const c = await copy();
    await c.manage('set_group_project_default_tools', { disabled_tools: SWITCHED, apply_to_existing: true });
    down.add('Desk');
    await c.manage('set_group_project_default_tools', { disabled_tools: [], apply_to_existing: true });
    await c.reconnect();
    expect(await c.hostMap()).toEqual({ [own('builder')]: SWITCHED, [own('admin')]: SWITCHED });
    expect(await c.call()).toEqual(DENIED);
  });
});

describe('only a tool that was asked for is turned on', () => {
  const X = 'post_bulletin', Y = 'read_topic';
  /** The host's defaults change; the copy catches up only if `synced`. */
  const hostDefaults = async (c: Awaited<ReturnType<typeof copy>>, tools: string[], synced = true) => {
    await as(A, () => A.host!.groupProjectHost.update(c.id, { metadata: { defaultDisabledTools: tools, defaultDisabledToolsVersion: 1 } }));
    if (synced) await c.sync();
  };

  it.each([['before the copy has seen it', false], ['after the copy has seen it', true]])(
    'keeps a default turn-off added after the binding was made, %s',
    async (_when, synced) => {
      const c = await copy();
      await hostDefaults(c, [X], synced);
      await c.switchOff([Y]);
      expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Y]));
      expect(await arrive(c.id, WRITES[0][1]('late'), BUILDER)).toMatchObject(turnedOffFor(X));
      await c.sync();
      expect((await c.call()).results).toEqual([`${Y} is turned off on this connection.`, `${X} is turned off on this connection.`]);
    },
  );

  it('keeps a default turn-off that came while the change waited, through a restart and a new binding', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff([Y]);
    down.delete('Desk');
    await hostDefaults(c, [X], false);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual(expect.arrayContaining([X, Y]));
    await c.restart();
    await c.rebindRemoved();
    expect(await c.call()).toEqual(DENIED);
  });

  it('is not changed by a save from a dialog opened before the host turned a tool off', async () => {
    const c = await copy();
    await c.hostSets([X]);
    await c.sync();
    await c.save([], [Y]);
    expect(await c.hostRecord()).toEqual([X, Y]);
    await c.sync();
    expect(await c.call()).toEqual(DENIED);
  });

  it('is not changed by saving the same older list again', async () => {
    const c = await copy();
    await c.save([], [Y]);
    await c.hostSets([X, Y]);
    await c.sync();
    await c.save([], [Y]);
    await c.save([], [Y]);
    expect(await c.hostRecord()).toEqual([X, Y]);
    expect(await c.call()).toEqual(DENIED);
  });

  it('turns on that tool alone, over a later turn-off of it at the host', async () => {
    const c = await copy();
    await c.switchOff([X, Y]);
    down.add('Desk');
    await c.save([X, Y], [Y]);
    await c.hostSets([X, Y, 'delete_messages']);
    await c.reconnect();
    expect(await c.hostRecord()).toEqual([Y, 'delete_messages']);
  });

  it('takes a restored wire’s list as turn-offs only', async () => {
    const c = await copy();
    await c.switchOff();
    await as(B, async () => (await import('./connection-grants')).applyConnectionTools('builder', c.id, [], { restore: true }));
    expect(await c.hostRecord()).toEqual(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});

/** A turn-off the host didn't take: off here, through a restart, and not in the host's record. */
async function expectKeptHere(c: Awaited<ReturnType<typeof copy>>) {
  expect(await c.hostRecord()).toBeUndefined();
  await c.offAt(SWITCHED);
  expect(await c.call()).toEqual(DENIED);
  await c.restart();
  expect(await c.call()).toEqual(DENIED);
  expect((await c.operations()).keptOff).toEqual([{ agentId: 'builder', tools: SWITCHED, host: 'Desk' }]);
}

const OLDER = 'Desk runs an older Clubhouse that can’t take this change. Update Clubhouse on Desk.';
const KEPT = 'Tools you turned off stay off on this computer only.';

describe('a new copy with an older host', () => {
  it('sends nothing, says so, and keeps the tools off here', async () => {
    hostAge.value = 'old';
    const c = await copy();
    await expect(c.switchOff()).rejects.toThrow(`Desk didn’t take this change: ${OLDER} ${KEPT}`);
    await expectKeptHere(c);
  });

  it('does the same for a change that waited for the host', async () => {
    const c = await copy();
    down.add('Desk');
    await c.switchOff();
    hostAge.value = 'old';
    forgetHostAge();
    await c.reconnect();
    const refused = (await c.operations()).operations.find((op) => op.outcome.status === 'refused');
    expect(refused?.outcome).toMatchObject({ reason: `${OLDER} ${KEPT}` });
    await expectKeptHere(c);
  });

  it('does not take an answer from a host that dropped the change', async () => {
    hostAge.value = 'rolled-back';
    const c = await copy();
    await expect(c.switchOff()).rejects.toThrow(`${OLDER} ${KEPT}`);
    await expectKeptHere(c);
  });

  it('does not turn them back on from here until the host takes a change that does', async () => {
    hostAge.value = 'old';
    const c = await copy();
    await expect(c.switchOff()).rejects.toThrow(KEPT);
    await expect(c.switchOff([])).rejects.toThrow(OLDER);
    expect(await c.call()).toEqual(DENIED);
    hostAge.value = 'new';
    forgetHostAge();
    await c.switchOff([]);
    expect(await c.hostRecord()).toEqual([]);
    expect(await c.call()).toEqual(ALLOWED);
    await c.restart();
    expect(await c.call()).toEqual(ALLOWED);
    expect((await c.operations()).keptOff).toBeUndefined();
  });

  it('says the rest of a change was saved when only its switches were dropped', async () => {
    hostAge.value = 'rolled-back';
    const c = await copy();
    const third = `third@${B.fp}`;
    await expect(as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => {
      m.explicit.push({ address: third, kind: 'durable', addedAt: '2026-11-13T00:00:00.000Z' });
      m.disabledTools = { ...m.disabledTools, [own('builder')]: SWITCHED };
    }))).rejects.toThrow(`can’t take the tool switches in this change. The rest of it was saved there. Update Clubhouse on Desk. ${KEPT}`);
    expect((await as(A, () => A.host!.groupProjectHost.getMembership(c.id))).explicit.map((e) => e.address)).toContain(third);
  });
});

it('keeps every member’s tools off here, however many members there are', async () => {
  hostAge.value = 'old';
  const c = await copy();
  await expect(c.switchOff()).rejects.toThrow(KEPT);
  const file = await as(B, async () => (await import('./group-project-paths')).networkKeptToolsPath());
  const saved = JSON.parse(await fsp.readFile(file, 'utf-8')) as { version: 1; items: unknown[] };
  // The oldest row is builder's; these come after it.
  saved.items.push(...Array.from({ length: 999 }, (_, i) => ({ groupProjectId: c.id, address: own(`other-${i}`), tools: ['read_topic'] })));
  await fsp.writeFile(file, JSON.stringify(saved));
  await c.restart();
  await expect(as(B, async () => (await import('./connection-grants')).applyConnectionTools('admin', c.id, ['read_topic']))).rejects.toThrow(KEPT);
  expect((JSON.parse(await fsp.readFile(file, 'utf-8')) as { items: unknown[] }).items).toHaveLength(1001);
  await c.restart();
  expect(await c.call()).toEqual(DENIED);
});

describe('a switch change whose draft spells a member another way', () => {
  const upper = () => `builder@${B.fp.toUpperCase()}`;

  it('keeps the member’s tools off here while it waits', async () => {
    const c = await copy();
    down.add('Desk');
    await as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => { m.disabledTools = { ...m.disabledTools, [upper()]: SWITCHED }; }));
    await c.restart();
    expect(await c.call()).toEqual(DENIED);
  });

  it('sends nothing when it adds nothing', async () => {
    const c = await copy();
    await c.hostSets(SWITCHED);
    await c.sync();
    expect(await as(B, () => B.host!.groupProjectHost.updateMembership(c.id, (m) => { m.disabledTools = { ...m.disabledTools, [upper()]: SWITCHED }; })))
      .toMatchObject({ unchanged: true });
  });
});

it('keeps tools off here when the host refuses the change for another reason', async () => {
  const c = await copy();
  worldGrants().set(`admin@${B.fp}`, { changes: [{ action: 'group_project.admin', target: { kind: 'group_project', id: c.id }, mode: 'off', by: 'user' }] });
  const registry = await import('./clubhouse-mcp/tool-registry');
  const result = await as(B, () => registry.callTool('admin', 'set_group_project_member_settings', { group_project: c.id, agent: 'builder', disabled_tools: SWITCHED }));
  expect(result.isError).toBe(true);
  expect((result.content[0] as { text: string }).text).toContain(KEPT);
  await expectKeptHere(c);
});

describe('an older copy with a new host', () => {
  it('takes a whole list that only turns tools off', async () => {
    const c = await copy();
    expect(await c.olderCopySends({ [own('builder')]: SWITCHED })).toMatchObject({ status: 'applied' });
    expect(await c.hostRecord()).toEqual(SWITCHED);
    await c.sync();
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });

  it.each([
    ['its own computer’s member', { label: 'membership' }],
    ['the host’s member', { label: 'admin', agentId: 'admin' }],
  ])('refuses a whole list that would turn a tool back on for %s', async (whose, author) => {
    const c = await copy();
    const held = { lead: SWITCHED, [own('builder')]: SWITCHED };
    await c.hostMapSets(held);
    // Made from a view without those entries: for the system author, its own members' are what it replaces.
    const sent = whose === 'its own computer’s member' ? { [own('admin')]: ['post_bulletin'] } : { [own('builder')]: SWITCHED };
    const answer = await c.olderCopySends(sent, author);
    expect(answer).toMatchObject({ status: 'refused' });
    expect((answer as { reason: string }).reason).toContain('Update Clubhouse on Studio');
    expect(await c.hostMap()).toEqual(held);
    await c.sync();
    await c.offAt(SWITCHED);
    expect(await c.call()).toEqual(DENIED);
  });
});
