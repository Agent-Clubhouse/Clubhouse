import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubmitUnconfirmedError } from './submit-unconfirmed';

const pty = vi.hoisted(() => ({ processIdentity: vi.fn(() => 'process'), write: vi.fn(), isStopping: vi.fn(() => false), getBuffer: vi.fn(() => '') }));
vi.mock('../pty-manager', () => pty);
const input = vi.hoisted(() => ({ writeChunkedBracketedPaste: vi.fn(async () => {}), submitAfterPaste: vi.fn(async (..._args: unknown[]) => false), sleep: vi.fn(async () => {}) }));
vi.mock('./pty-input', () => input);
const timing = { initialDelayMs: 2500, retryDelayMs: 800, finalCheckDelayMs: 400, confirmSubmit: { firstWaitMs: 1500, finalWaitMs: 5000 } };
vi.mock('../../orchestrators', () => ({ getProvider: () => ({ getPasteSubmitTiming: () => timing }), isSessionCapable: () => false }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: () => ({ orchestrator: 'copilot-cli', runtime: 'pty', projectPath: '/p' }) } }));
const federation = vi.hoisted(() => ({ rollback: vi.fn(async () => {}), context: { accepted: vi.fn(), refused: vi.fn() } }));
vi.mock('../dispatcher-federation-local-work', () => ({
  withLocalCausalInput: (_agent: string, _task: unknown, _content: unknown, deliver: () => Promise<unknown>) => deliver(),
  activateLocalCausalInput: vi.fn(async () => federation.rollback),
}));
vi.mock('../dispatcher-federation-context', () => ({ captureFederationInputs: () => [{}], prepareFederationInputs: () => [federation.context] }));
vi.mock('../launch-gate', () => ({ runAgentWork: (_agent: string, work: () => Promise<unknown>) => work() }));

import { PtyAgentRuntime } from './pty-runtime';

beforeEach(() => { vi.clearAllMocks(); });

describe('terminal delivery whose submission was not confirmed', () => {
  it('fails the send without refusing its inputs or rolling back their assignment', async () => {
    input.submitAfterPaste.mockRejectedValueOnce(new SubmitUnconfirmedError('agent'));
    await expect(new PtyAgentRuntime('agent').sendMessage('line one\nline two', { source: 'mcp' })).rejects.toBeInstanceOf(SubmitUnconfirmedError);
    expect(federation.context.refused).not.toHaveBeenCalled();
    expect(federation.context.accepted).toHaveBeenCalledWith('prompt');
    expect(federation.rollback).not.toHaveBeenCalled();
  });

  it('still refuses and rolls back on any other input failure', async () => {
    input.submitAfterPaste.mockRejectedValueOnce(new Error('write failed'));
    await expect(new PtyAgentRuntime('agent').sendMessage('line one\nline two', { source: 'mcp' })).rejects.toThrow('write failed');
    expect(federation.context.refused).toHaveBeenCalled();
    expect(federation.rollback).toHaveBeenCalled();
  });

  it.each(['/compact', '!ls', '  /model gpt'])('never asks for confirmation for %j', async (text) => {
    await new PtyAgentRuntime('agent').sendMessage(text, { source: 'mcp' });
    expect(input.submitAfterPaste.mock.calls[0][1]).not.toHaveProperty('confirmSubmit');
  });

  it('asks for confirmation for ordinary text', async () => {
    await new PtyAgentRuntime('agent').sendMessage('please review\nthe change', { source: 'mcp' });
    expect(input.submitAfterPaste.mock.calls[0][1]).toHaveProperty('confirmSubmit', timing.confirmSubmit);
  });

  it('confirms receipt only when the CLI reported the prompt', async () => {
    const onReceipt = vi.fn();
    await new PtyAgentRuntime('agent').sendMessage('please review\nthe change', { source: 'system', onReceipt });
    input.submitAfterPaste.mockResolvedValueOnce(true);
    await new PtyAgentRuntime('agent').sendMessage('please review\nthe change', { source: 'system', onReceipt });
    expect(onReceipt.mock.calls).toEqual([['unconfirmed'], ['confirmed']]);
  });
});
