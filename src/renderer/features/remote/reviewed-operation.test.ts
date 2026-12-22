import { describe, expect, it, vi } from 'vitest';
import { describeReceipt, describeRefusal, refusalCode, ReviewedOperationError, runReviewedOperation } from './reviewed-operation';

describe('reviewed checkpoint operations', () => {
  it('reports a host refusal without submitting or exposing private error text', async () => {
    const submit = vi.fn();
    let refusal: unknown;
    try {
      await runReviewedOperation({
        review: async () => { throw new Error('checkpoint_busy: /private/host/path'); },
        submit, status: vi.fn(), current: () => true, admitted: vi.fn(),
      });
    } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(ReviewedOperationError);
    expect(submit).not.toHaveBeenCalled();
    const message = describeRefusal((refusal as ReviewedOperationError).code, 'checkpoint');
    expect(message).toContain('an agent is working in this folder');
    expect(message).not.toContain('/private');
    expect(describeRefusal('checkpoint_too_large', 'checkpoint')).toContain('checkpoint result exceeds');
  });

  it('submits once and uses status only to obtain the actual successful host receipt', async () => {
    const admission = { operation: 'original', admission: 'token' };
    const receipt = { state: 'settled' as const, applied: true, result: { reverted: ['a.txt'] } };
    const submit = vi.fn(async () => ({ state: 'pending' as const, applied: null }));
    const status = vi.fn(async () => receipt);
    const result = await runReviewedOperation({
      review: async () => admission, submit, status, current: () => true, admitted: vi.fn(), waitMs: 0,
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith(admission);
    expect(status).toHaveBeenCalledExactlyOnceWith('original');
    expect(result.receipt).toEqual(receipt);
    expect(describeReceipt(result.receipt, 'checkpoint')).toBe('The host applied the checkpoint change.');
  });
});

it('keeps instruction refusals coded and never repeats a submit after an uncertain result', async () => {
  const { refusalCode } = await import('./reviewed-operation');
  const code = refusalCode(new Error('Error invoking remote method: agent_instructions_read_retired: PRIVATE_ORIGINAL_TEXT'));
  expect(code).toBe('agent_instructions_read_retired');
  expect(describeRefusal(code, 'instructions')).toContain('original host or document connection changed');
  expect(describeRefusal(code, 'instructions')).not.toContain('PRIVATE_ORIGINAL_TEXT');
  expect(describeRefusal('agent_instructions_too_large', 'instructions')).toContain('32 KiB');
  const submit = vi.fn(async () => { throw new Error('INERT_UNCERTAIN_PRIVATE_FAILURE'); }), status = vi.fn();
  await expect(runReviewedOperation({ review: async () => ({ operation: 'original', admission: 'private-token' }), submit, status, current: () => true, admitted: vi.fn() }))
    .rejects.toMatchObject({ posted: true, admission: { operation: 'original', admission: 'private-token' } });
  expect(submit).toHaveBeenCalledTimes(1); expect(status).not.toHaveBeenCalled();
});
it.each(['agent_provider_skills_read_retired', 'agent_provider_skills_transport_retired'])('explains %s without exposing private skill errors', async code => {
  const { refusalCode } = await import('./reviewed-operation');
  expect(refusalCode(new Error(`${code}: PRIVATE_SKILL_ERROR`))).toBe(code);
  const message = describeRefusal(code, 'skill file');
  expect(message).toContain('original host or document connection changed');
  expect(message).not.toContain('PRIVATE_SKILL_ERROR');
});

it.each(['read_retired', 'transport_retired', 'too_large', 'linked_file', 'invalid_json'])('maps MCP %s to bounded non-private guidance', async reason => {
  const { refusalCode } = await import('./reviewed-operation');
  const code = 'agent_provider_mcp_' + reason; expect(refusalCode(new Error(code + ': PRIVATE_CONFIG_VALUE'))).toBe(code);
  const message = describeRefusal(code, 'MCP definition'); expect(message).not.toContain('PRIVATE_CONFIG_VALUE');
  if (reason === 'too_large') expect(message).toContain('too large to edit remotely; edit it on that computer');
  if (reason === 'linked_file') expect(message).toContain('symbolic and hard links');
  if (reason.endsWith('retired')) expect(message).toContain('original host or document connection changed');
});

it('keeps managed setup stale refusals bounded without exposing native metadata', async () => {
  const { refusalCode } = await import('./reviewed-operation');
  const code = refusalCode(new Error('managed_setup_stale: PRIVATE_CONFIG'));
  expect(code).toBe('managed_setup_stale'); expect(describeRefusal(code, 'setup')).toContain('changed on the host');
  expect(describeRefusal(code, 'setup')).not.toContain('PRIVATE_CONFIG');
});
it.each(['managed_setup', 'managed_parts', 'managed_templates', 'managed_skills', 'managed_mcps', 'agent_instructions', 'agent_permissions'])('says why a %s page must be read again', prefix => {
  for (const reason of ['read_retired', 'transport_retired']) expect(describeRefusal(refusalCode(new Error(`${prefix}_${reason}: PRIVATE`)), 'setup')).toBe('The host did not accept the setup change because the original host or document connection changed. Read the current host state and choose again.');
});
