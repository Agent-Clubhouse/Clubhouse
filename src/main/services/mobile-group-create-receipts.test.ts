import { describe, expect, it, vi } from 'vitest';
import { MobileCommandService, MobileControlError, parseMobileCommand, MOBILE_COMMAND_TTL_MS } from './mobile-control';
const input = (service: MobileCommandService) => ({ version: 1, commandId: 'human-create', epoch: service.epoch, type: 'group.create', name: 'Plan', scope: { level: 'app', reach: 'local' } });
const result = { version: 1, groupProjectId: 'gp_created', name: 'Plan', scope: { level: 'app', reach: 'local' } };
describe('group.create exact-intent and GET-only result', () => {
  it('strictly validates host-only scope and membership without a caller path, agent or host', () => {
    const command = input(new MobileCommandService()); expect(parseMobileCommand(command)).toEqual(command);
    for (const extra of [{ name: 'x'.repeat(101) }, { membership: { autoJoin: true, includeLinkedComputers: false, excluded: Array(501).fill('a') } }, { agentId: 'actor' }, { host: 'another' }, { scope: { level: 'project', reach: 'local', path: '/private' } },
      { scope: { level: 'app', reach: 'network', projectId: 'hidden' } }, { membership: { autoJoin: true, includeLinkedComputers: true, toolGrants: [] } }]) {
      expect(() => parseMobileCommand({ ...command, ...extra })).toThrow('invalid_command');
    }
  });
  it('acknowledges POST only, retains one native intent, and recovers the private result only through GET', async () => {
    const service = new MobileCommandService(), command = input(service), run = vi.fn(async () => result);
    const post = () => service.execute('phone', command, run, 'mobile', 'saved-pair', 'original-human');
    const ack = await post(); expect(ack).toEqual({ statusCode: 202, body: { version: 1, epoch: service.epoch, commandId: command.commandId, status: 'pending' } });
    expect(ack.body).not.toHaveProperty('result');
    const get = () => service.lookup('phone', service.epoch, command.commandId, 'saved-pair', 'original-human');
    await vi.waitFor(() => expect(get().body).toMatchObject({ status: 'completed', result }));
    expect(await post()).toEqual(ack); expect(run).toHaveBeenCalledOnce();
    for (const extra of [{ name: 'Changed' }, { scope: { level: 'app', reach: 'network' } }]) {
      expect((await service.execute('phone', { ...command, ...extra }, run, 'mobile', 'saved-pair', 'original-human')).body.error?.code).toBe('command_conflict');
    }
    expect(service.lookup('other', service.epoch, command.commandId, 'saved-pair', 'original-human').statusCode).toBe(404);
    expect(service.lookup('phone', service.epoch, command.commandId, 'saved-pair', 'renewed-human').statusCode).toBe(404);
    expect((await service.execute('phone', command, run, 'mobile', 'saved-pair', 'renewed-human')).body.error?.code).toBe('command_scope_changed');
    expect(run).toHaveBeenCalledOnce();
  });
  it('retains an expired create id as a consumed tombstone instead of ever repeating it', async () => {
    let now = 0; const service = new MobileCommandService(() => now), command = input(service), run = vi.fn(async () => result);
    await service.execute('phone', command, run, 'mobile', 'saved-pair', 'human');
    await vi.waitFor(() => expect(service.lookup('phone', service.epoch, command.commandId, 'saved-pair', 'human').body.status).toBe('completed'));
    now += MOBILE_COMMAND_TTL_MS + 1;
    expect(service.lookup('phone', service.epoch, command.commandId, 'saved-pair', 'human').statusCode).toBe(404);
    expect((await service.execute('phone', command, run, 'mobile', 'saved-pair', 'human')).body.error?.code).toBe('command_expired');
    expect(run).toHaveBeenCalledOnce();
  });
  it('requires original human binding and never retries an uncertain native outcome', async () => {
    const service = new MobileCommandService(), command = input(service);
    const run = vi.fn(async () => { throw new MobileControlError('group_create_outcome_unknown', 409, 'failed'); });
    expect((await service.execute('phone', command, run, 'mobile', 'saved-pair')).statusCode).toBe(403); expect(run).not.toHaveBeenCalled();
    await service.execute('phone', command, run, 'mobile', 'saved-pair', 'human');
    const get = () => service.lookup('phone', service.epoch, command.commandId, 'saved-pair', 'human');
    await vi.waitFor(() => expect(get()).toMatchObject({ statusCode: 200, body: { status: 'failed', error: { code: 'group_create_outcome_unknown' } } }));
    await service.execute('phone', command, run, 'mobile', 'saved-pair', 'human'); expect(run).toHaveBeenCalledOnce();
    service.reset(); expect(get().statusCode).toBe(404);
  });
});
