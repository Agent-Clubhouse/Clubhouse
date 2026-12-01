import { test, expect } from './reverse-desktops';
import type { GroupProject } from '../../src/shared/group-project-types';

test.setTimeout(300_000);

test('both host orientations carry host notices, replica writes and human creates over one forward', async ({ reverse }) => {
  for (const [replica, host] of reverse.directions) {
    const group = await host.app.window.evaluate(async (agentId) => {
      const group = await window.clubhouse.groupProject.create('Reverse hosted board', { scope: { level: 'app', reach: 'network' } }) as GroupProject;
      await window.clubhouse.groupProject.addMember(group.id, agentId);
      return group;
    }, host.agentId);
    await expect.poll(async () => replica.app.window.evaluate((id) => window.clubhouse.groupProject.get(id), group.id), { timeout: 30_000 }).toMatchObject({ id: group.id });
    const message = `host notice from ${host.agentId}`;
    await host.app.window.evaluate(({ id, message }) => window.clubhouse.groupProject.postBulletinMessage(id, 'general', message), { id: group.id, message });
    await expect.poll(async () => replica.app.window.evaluate((id) => window.clubhouse.groupProject.getAllMessages(id), group.id), { timeout: 30_000 })
      .toEqual(expect.arrayContaining([expect.objectContaining({ body: message })]));
    await replica.app.window.evaluate(({ id, description }) => window.clubhouse.groupProject.update(id, { description }), {
      id: group.id, description: `replica update from ${replica.agentId}`,
    });
    await expect.poll(async () => host.app.window.evaluate((id) => window.clubhouse.groupProject.get(id), group.id))
      .toMatchObject({ description: `replica update from ${replica.agentId}` });
    const board = await replica.app.window.evaluate(({ machine, id }) => window.clubhouse.annexClient.gpBulletinTopic(machine, id, 'general'), {
      machine: host.fingerprint, id: group.id,
    });
    expect(board).toEqual(expect.arrayContaining([expect.objectContaining({ body: message })]));
    await expect.poll(async () => {
      const roster = await replica.app.window.evaluate((id) => window.clubhouse.groupProject.getRoster(id), group.id);
      if (roster.status !== 'available' || !roster.complete) console.info('P8 incomplete replica roster', JSON.stringify(roster));
      return roster;
    }, { timeout: 30_000 }).toMatchObject({
      status: 'available', complete: true,
      members: expect.arrayContaining([expect.objectContaining({ agentId: host.agentId, machine: host.fingerprint })]),
    });

    await host.app.window.evaluate(() => window.clubhouse.dispatcher.setEnabled(false));
    const name = `Human create from ${replica.agentId}`;
    const ask = (retryOf?: string) => replica.app.window.evaluate(({ machine, name, retryOf }) =>
      window.clubhouse.groupProject.createOnHost(machine, name, { scope: { level: 'app', reach: 'network' } }, retryOf),
    { machine: host.fingerprint, name, retryOf });
    const created = await ask();
    expect(created.status).toBe('created');
    const requests = () => host.app.window.evaluate(async (name) =>
      (await window.clubhouse.agent.listGrantRequests()).filter((request) => request.remoteCreateReview?.name === name), name);
    expect(await requests()).toHaveLength(0);
    const countNamed = (desk: typeof host) => desk.app.window.evaluate(async (name) => {
      const groups = await window.clubhouse.groupProject.list() as GroupProject[];
      return groups.filter((group) => group.name === name).length;
    }, name);
    if (created.status !== 'created') throw new Error('The host did not create the human-requested group project');
    expect(await ask(created.requestId)).toMatchObject({ status: 'created', groupProjectId: created.groupProjectId });
    for (const desk of [replica, host]) await expect.poll(() => countNamed(desk)).toBe(1);
  }
});
