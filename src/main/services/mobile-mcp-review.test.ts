import { expect, it, vi } from 'vitest';
import { MobileCommandService, parseMobileCommand } from './mobile-control';

it('requires original host state and a human pairing to opt out of MCP isolation', async () => {
  const service = new MobileCommandService();
  const run = vi.fn(async () => ({ saved: true }));
  const input = { version: 1, epoch: service.epoch, commandId: 'isolation-off', type: 'agent.update', agentId: 'registered' };
  expect(parseMobileCommand({ ...input, isolateMcps: true })).toMatchObject({ isolateMcps: true });
  expect(() => parseMobileCommand({ ...input, isolateMcps: false })).toThrow('invalid_command');
  const reviewed = { ...input, isolateMcps: false, expectedState: 'a'.repeat(48) };
  expect((await service.execute('human', reviewed, run, 'mobile', 'pair')).body.error?.code).toBe('authorization_revoked');
  expect(run).not.toHaveBeenCalled();
  expect((await service.execute('human', reviewed, run, 'mobile', 'pair', 'original-life')).body.status).toBe('completed');
  expect((await service.execute('human', reviewed, run, 'mobile', 'pair', 'new-life')).body.error?.code).toBe('command_scope_changed');
  expect(run).toHaveBeenCalledOnce();
});
