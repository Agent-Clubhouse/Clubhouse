import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubmitUnconfirmedError } from './submit-unconfirmed';

const pty = vi.hoisted(() => ({ processIdentity: vi.fn(() => 'process'), write: vi.fn(), isStopping: vi.fn(() => false), getBuffer: vi.fn(() => '') }));
vi.mock('../pty-manager', () => pty);
const input = vi.hoisted(() => ({ writeChunkedBracketedPaste: vi.fn(async () => {}), submitAfterPaste: vi.fn(async (..._args: unknown[]) => {}), sleep: vi.fn(async () => {}) }));
vi.mock('./pty-input', () => input);
const timing = { initialDelayMs: 2500, retryDelayMs: 800, finalCheckDelayMs: 400, confirmSubmit: { firstWaitMs: 1500, finalWaitMs: 5000 } };
vi.mock('../../orchestrators', () => ({ getProvider: () => ({ getPasteSubmitTiming: () => timing }), isSessionCapable: () => false }));
const registry = vi.hoisted(() => ({ registeredAt: vi.fn((): number | null => 1_000) }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: () => ({ orchestrator: 'copilot-cli', runtime: 'pty', projectPath: '/p' }), registeredAt: registry.registeredAt } }));
const receipts = vi.hoisted(() => ({ doubt: vi.fn(), cancel: vi.fn(), followTerminalMessage: vi.fn((..._args: unknown[]) => ({ doubt: receipts.doubt, cancel: receipts.cancel })) }));
vi.mock('./terminal-receipts', () => receipts);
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
});

describe('what the sender is told about a terminal message', () => {
  const send = (onReceipt?: () => void) => new PtyAgentRuntime('agent').sendMessage('line one\nline two', { source: 'system', ...(onReceipt && { onReceipt }) });

  it('follows exactly the typed text from before it is typed, and says nothing itself', async () => {
    const onReceipt = vi.fn();
    input.writeChunkedBracketedPaste.mockImplementationOnce(async () => { expect(receipts.followTerminalMessage).toHaveBeenCalledOnce(); });
    await send(onReceipt);
    expect(receipts.followTerminalMessage).toHaveBeenCalledExactlyOnceWith('agent', 'line one\nline two', onReceipt);
    expect(onReceipt).not.toHaveBeenCalled();
    expect(receipts.doubt).not.toHaveBeenCalled();
    expect(receipts.cancel).not.toHaveBeenCalled();
  });

  it('follows nothing for a sender that does not ask', async () => {
    await send();
    expect(receipts.followTerminalMessage).not.toHaveBeenCalled();
  });

  it('doubts a submission the CLI did not report, and still follows it', async () => {
    input.submitAfterPaste.mockRejectedValueOnce(new SubmitUnconfirmedError('agent'));
    await expect(send(vi.fn())).rejects.toBeInstanceOf(SubmitUnconfirmedError);
    expect(receipts.doubt).toHaveBeenCalledOnce();
    expect(receipts.cancel).not.toHaveBeenCalled();
  });

  it('stops following a message that failed to be typed', async () => {
    input.submitAfterPaste.mockRejectedValueOnce(new Error('write failed'));
    await expect(send(vi.fn())).rejects.toThrow('write failed');
    expect(receipts.cancel).toHaveBeenCalledOnce();
    expect(receipts.doubt).not.toHaveBeenCalled();
  });

  it('looks for the message a run was started with from the start of that run', () => {
    const onReceipt = vi.fn();
    expect(new PtyAgentRuntime('agent').followMission('the comment', onReceipt)).toBe(true);
    expect(receipts.followTerminalMessage).toHaveBeenCalledExactlyOnceWith('agent', 'the comment', onReceipt, { since: 1_000, within: true });
    registry.registeredAt.mockReturnValueOnce(null);
    expect(new PtyAgentRuntime('agent').followMission('the comment', onReceipt)).toBe(false);
  });
});
