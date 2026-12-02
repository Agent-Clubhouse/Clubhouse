import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runHandoffByHand } from './handoff-by-hand';
import { runMobileHandoff } from './mobile-handoffs';
import { MobileCommandService, parseMobileCommand } from './mobile-control';
vi.mock('./handoff-by-hand', () => ({ runHandoffByHand: vi.fn() }));
const id = '17551191-93a4-4c8b-82d2-22629701d891';
const base = { version: 1, epoch: 'host', commandId: 'command', agentId: 'original' };
const offer = { ...base, type: 'handoff.offer' as const, to: 'receiver@machine', task: 'Task', brief: 'Remaining work', mode: 'worktree' as const };
const respond = { ...base, type: 'handoff.respond' as const, id, accept: true };
const cancel = { ...base, type: 'handoff.cancel' as const, id, reason: 'Stopped' };
beforeEach(() => { vi.clearAllMocks(); vi.mocked(runHandoffByHand).mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify({ id, state: 'offered' }) }] }); });
describe('phone handoff commands', () => {
  it.each([offer, respond, { ...respond, accept: false }, cancel])('validates and routes $type to only the human handoff service', async input => {
    const command = parseMobileCommand(input);
    const current = vi.fn();
    await runMobileHandoff(command as typeof input, current, 'original-pairing');
    expect(runHandoffByHand).toHaveBeenCalledWith(command, current, 'original-pairing');
  });
  it.each([
    { ...offer, brief: '' }, { ...offer, mode: 'task' }, { ...offer, task: 'x'.repeat(257) },
    { ...offer, brief: 'x'.repeat(16001) }, { ...offer, manifest: { fileCount: -1, totalBytes: 1, sha256: 'a'.repeat(64) } },
    { ...offer, from: { agentId: 'other' } }, { ...respond, id: 'not-id' }, { ...respond, accept: 'true' },
    { ...respond, accept: false, target_agent: 'other' }, { ...respond, target_project: 'project' },
    { ...cancel, reason: 'x'.repeat(513) }, { ...cancel, agentId: '' },
  ])('refuses malformed or extra intent before dispatch: %j', input => {
    expect(() => parseMobileCommand(input)).toThrow('invalid_command'); expect(runHandoffByHand).not.toHaveBeenCalled();
  });
  it('preserves Ask/refusal content instead of claiming a handoff completed', async () => {
    const asked = { isError: true, content: [{ type: 'text' as const, text: '{"code":"ask_first","message":"Waiting for the person"}' }] };
    vi.mocked(runHandoffByHand).mockResolvedValue(asked);
    expect(await runMobileHandoff(offer, () => {}, 'original')).toEqual(asked);
  });
  it('uses one execution and one receipt for a lost reply or competing retry', async () => {
    const service = new MobileCommandService();
    const input = { ...offer, epoch: service.epoch };
    const run = () => runMobileHandoff(input, () => {}, 'original');
    const [first, retry] = await Promise.all([service.execute('phone', input, run, 'mobile', 'pin', 'original'), service.execute('phone', input, run, 'mobile', 'pin', 'original')]);
    expect(first).toEqual(retry); expect(runHandoffByHand).toHaveBeenCalledOnce();
    expect((await service.execute('phone', { ...input, brief: 'changed' }, run, 'mobile', 'pin', 'original')).body.error?.code).toBe('command_conflict');
  });
  it('binds handoff receipt replay to the original human pairing lifetime', async () => {
    const service = new MobileCommandService();
    const input = { ...cancel, epoch: service.epoch };
    const run = vi.fn(async () => ({}));
    expect((await service.execute('phone', input, run, 'mobile', 'same-pin')).body.error?.code).toBe('authorization_revoked');
    await service.execute('phone', input, run, 'mobile', 'same-pin', 'original');
    expect((await service.execute('phone', input, run, 'mobile', 'same-pin', 'renewed')).body.error?.code).toBe('command_scope_changed');
    expect(service.lookup('phone', service.epoch, input.commandId, 'same-pin', 'renewed').body.error?.code).toBe('receipt_unknown');
    expect(run).toHaveBeenCalledOnce();
  });
});
