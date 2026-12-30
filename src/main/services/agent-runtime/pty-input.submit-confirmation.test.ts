import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const pty = vi.hoisted(() => ({ writes: [] as string[], buffer: '', grow: true }));
vi.mock('../pty-manager', () => ({
  write: vi.fn((_id: string, data: string) => {
    pty.writes.push(data);
    // GHCP-style: every Enter repaints the paste preview, so the buffer grows whether or not it submitted.
    if (data === '\r' && pty.grow) pty.buffer += '\x1b[2K> pasted preview repaint';
  }),
  getBuffer: vi.fn(() => pty.buffer),
  isStopping: vi.fn(() => false),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { appLog } from '../log-service';
import { publishFromHookEvent, resetAppEventBus } from '../app-event-bus';
import { injectPtyText, submitAfterPaste, SubmitUnconfirmedError, withoutSubmitConfirmation } from './pty-input';
import type { PasteSubmitTiming } from '../../orchestrators';

const AGENT = 'copilot-agent';
const timing: PasteSubmitTiming = {
  initialDelayMs: 2500, retryDelayMs: 800, finalCheckDelayMs: 400, chunkSize: 256, chunkDelayMs: 120,
  postEndMarkerDelayMs: 300, quiescenceMs: 200, quiescencePollMs: 50,
  confirmSubmit: { firstWaitMs: 1500, finalWaitMs: 5000 },
};
const promptHook = () => publishFromHookEvent(AGENT, { kind: 'notification', rawName: 'userPromptSubmitted' });
const turnEnd = () => publishFromHookEvent(AGENT, { kind: 'stop', rawName: 'agentStop' });
const enters = () => pty.writes.filter((data) => data === '\r').length;
const outcomeLogs = () => vi.mocked(appLog).mock.calls.filter((call) => call[2] === 'Terminal input submission');

beforeEach(() => {
  vi.useFakeTimers();
  resetAppEventBus();
  pty.writes = []; pty.buffer = 'idle prompt'; pty.grow = true;
  vi.mocked(appLog).mockClear();
  // The agent's hooks are live: an earlier prompt was reported and its turn ended.
  promptHook(); turnEnd();
});
afterEach(() => { vi.useRealTimers(); resetAppEventBus(); });

/** Run submitAfterPaste, firing `onEnter(n)` as each Enter is written. */
async function submit(onEnter: (count: number) => void = () => {}) {
  const write = (await import('../pty-manager')).write as unknown as Mock<(id: string, data: string) => void>;
  const original = write.getMockImplementation()!;
  write.mockImplementation((id: string, data: string) => { original(id, data); if (data === '\r') onEnter(enters()); });
  const result = submitAfterPaste(AGENT, timing).then((confirmed) => confirmed ? 'submitted' : 'unchecked', (error) => error);
  await vi.advanceTimersByTimeAsync(20_000);
  write.mockImplementation(original);
  return result;
}

describe('confirmed terminal submission for CLIs that report submitted prompts', () => {
  it('does not report success when Enter only repaints the preview and no prompt is submitted', async () => {
    const result = await submit();
    expect(result).toBeInstanceOf(SubmitUnconfirmedError);
    expect(enters()).toBe(2);
    expect(outcomeLogs()).toHaveLength(1);
    const [, level, , meta] = outcomeLogs()[0];
    expect(level).toBe('warn');
    expect(meta).toEqual({ meta: expect.objectContaining({ agentId: AGENT, outcome: 'unconfirmed', attempts: 2, elapsedMs: expect.any(Number) }) });
    expect(JSON.stringify(outcomeLogs())).not.toContain('pasted');
  });

  it('succeeds after the first Enter once the CLI reports the prompt', async () => {
    const result = await submit((count) => { if (count === 1) setTimeout(promptHook, 300); });
    expect(result).toBe('submitted');
    expect(enters()).toBe(1);
    expect(outcomeLogs()[0][3]).toEqual({ meta: expect.objectContaining({ agentId: AGENT, outcome: 'confirmed', attempts: 1 }) });
  });

  it('presses Enter again when the first one only accepted the preview, and succeeds on the report', async () => {
    const result = await submit((count) => { if (count === 2) setTimeout(promptHook, 300); });
    expect(result).toBe('submitted');
    expect(enters()).toBe(2);
    expect(outcomeLogs()[0][3]).toEqual({ meta: expect.objectContaining({ outcome: 'confirmed', attempts: 2 }) });
  });

  it('ignores another agent\'s prompt report', async () => {
    const result = await submit(() => { setTimeout(() => publishFromHookEvent('other-agent', { kind: 'notification', rawName: 'userPromptSubmitted' }), 100); });
    expect(result).toBeInstanceOf(SubmitUnconfirmedError);
  });
});

describe('unchanged submission where no confirmation is available', () => {
  it('keeps buffer-growth success for an agent that has not reported prompts', async () => {
    resetAppEventBus();
    expect(await submit()).toBe('unchecked');
    expect(enters()).toBe(1);
    expect(outcomeLogs()).toHaveLength(0);
  });

  it('keeps buffer-growth success while the agent is mid-turn (input queues until the turn ends)', async () => {
    promptHook();
    expect(await submit()).toBe('unchecked');
    expect(enters()).toBe(1);
  });

  it('keeps buffer-growth success with exactly one Enter when a live turn has been silent past the stale window', async () => {
    // A long tool, a permission or a question: the turn started, then no hook for over five minutes.
    promptHook();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000);
    expect(await submit()).toBe('unchecked');
    expect(enters()).toBe(1);
    expect(outcomeLogs()).toHaveLength(0);
  });

  it('never confirms a pasted command or shell escape', async () => {
    const result = injectPtyText(AGENT, '/compact\nkeep the plan', timing).then(() => 'submitted');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBe('submitted');
    expect(enters()).toBe(1);
    expect(outcomeLogs()).toHaveLength(0);
    expect(withoutSubmitConfirmation(timing, '!ls')).not.toHaveProperty('confirmSubmit');
    expect(withoutSubmitConfirmation(timing, 'plain')).toBe(timing);
  });

  it('keeps buffer-growth success for a CLI without submit confirmation', async () => {
    const { confirmSubmit: _unused, ...plain } = timing;
    const result = submitAfterPaste(AGENT, plain).then(() => 'submitted');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBe('submitted');
    expect(enters()).toBe(1);
  });
});
