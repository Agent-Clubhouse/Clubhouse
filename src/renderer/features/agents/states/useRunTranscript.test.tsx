import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useRunTranscript } from './useRunTranscript';
import { installTranscriptShim } from './transcript-test-utils';
import type { AgentHookEvent } from '../../../../shared/types';
import type { ToolStep } from './timeline';

const T0 = 1_700_000_000_000;

interface TranscriptChunk {
  events: unknown[];
  cursor: number;
  skipped: number;
  more: boolean;
  reset: boolean;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushFrame() {
  await act(async () => {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
  });
}

describe('useRunTranscript', () => {
  let hookCallback: ((id: string, event: AgentHookEvent) => void) | null;
  let unsubscribeHook: Mock<() => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    hookCallback = null;
    unsubscribeHook = vi.fn<() => void>();
    window.clubhouse.agent.onHookEvent = vi.fn((cb: (id: string, event: AgentHookEvent) => void) => {
      hookCallback = cb;
      return unsubscribeHook;
    });
    window.clubhouse.agent.readTranscriptFrom = vi.fn(async () => ({
      events: [],
      cursor: 0,
      skipped: 0,
      more: false,
      reset: false,
    }));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  describe('initial fetch and multi-page loading', () => {
    it('starts empty and publishes steps, totals, and eventCount from the initial transcript fetch', async () => {
      const readMock = vi.fn(async (): Promise<TranscriptChunk> => ({
        events: [
          {
            type: 'assistant',
            _ts: T0 + 1_000,
            message: {
              id: 'm1',
              content: [
                { type: 'text', text: 'Inspecting files' },
                { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/wt/a.ts' } },
              ],
              usage: { input_tokens: 120, output_tokens: 30 },
            },
          },
          {
            type: 'user',
            _ts: T0 + 2_000,
            message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
          },
          {
            type: 'result',
            _ts: T0 + 3_000,
            result: 'All done',
            total_cost_usd: 0.15,
            duration_ms: 3_000,
          },
        ],
        cursor: 512,
        skipped: 0,
        more: false,
        reset: false,
      }));
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { result } = renderHook(() => useRunTranscript('agent-1', false));

      expect(result.current).toEqual({
        steps: [],
        totals: { toolCalls: 0, summary: null, resultIsError: false },
        eventCount: 0,
        toolTick: 0,
      });

      await flushFrame();

      expect(readMock).toHaveBeenCalledWith('agent-1', 0);
      expect(result.current.eventCount).toBe(3);
      expect(result.current.steps.map((s) => s.kind)).toEqual(['text', 'tool', 'result']);
      expect(result.current.steps[1]).toMatchObject({
        kind: 'tool',
        name: 'Read',
        endTs: T0 + 2_000,
      });
      expect(result.current.totals).toEqual({
        toolCalls: 1,
        inputTokens: 120,
        outputTokens: 30,
        costUsd: 0.15,
        durationMs: 3_000,
        summary: 'All done',
        resultIsError: false,
      });
    });

    it('handles null and empty transcript chunks cleanly', async () => {
      window.clubhouse.agent.readTranscriptFrom = vi.fn(async () => null);

      const { result } = renderHook(() => useRunTranscript('agent-1', false));
      await flushFrame();

      expect(result.current.steps).toEqual([]);
      expect(result.current.eventCount).toBe(0);
    });

    it('drains multi-page transcripts until more is false and pairs tool results across pages', async () => {
      const chunks: Record<number, TranscriptChunk> = {
        0: {
          events: [
            {
              type: 'assistant',
              _ts: T0 + 1_000,
              message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'a.ts' } }] },
            },
          ],
          cursor: 100,
          skipped: 0,
          more: true,
          reset: false,
        },
        100: {
          events: [
            {
              type: 'user',
              _ts: T0 + 2_000,
              message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
            },
          ],
          cursor: 240,
          skipped: 0,
          more: true,
          reset: false,
        },
        240: {
          events: [
            {
              type: 'assistant',
              _ts: T0 + 3_000,
              message: { content: [{ type: 'text', text: 'Finished edit' }] },
            },
          ],
          cursor: 360,
          skipped: 0,
          more: false,
          reset: false,
        },
      };
      const readMock = vi.fn(async (_id: string, cursor: number) => chunks[cursor] ?? {
        events: [],
        cursor,
        skipped: 0,
        more: false,
        reset: false,
      });
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { result } = renderHook(() => useRunTranscript('agent-1', false));
      await flushFrame();

      expect(readMock.mock.calls).toEqual([
        ['agent-1', 0],
        ['agent-1', 100],
        ['agent-1', 240],
      ]);
      expect(result.current.eventCount).toBe(3);
      expect(result.current.steps).toHaveLength(2);
      expect((result.current.steps[0] as ToolStep).endTs).toBe(T0 + 2_000);
      expect(result.current.steps[1]).toMatchObject({ kind: 'text', text: 'Finished edit' });
    });

    it('does not subscribe to hooks or run fallback polls when live is false', async () => {
      const transcript = installTranscriptShim();
      transcript.page.mockResolvedValue({ events: [], totalEvents: 0 });

      renderHook(() => useRunTranscript('agent-1', false));
      await flushFrame();

      expect(window.clubhouse.agent.onHookEvent).not.toHaveBeenCalled();
      expect(transcript.page).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      await flushFrame();

      expect(transcript.page).toHaveBeenCalledTimes(1);
    });

    it('counts unrecognized events in eventCount even when they produce no timeline steps', async () => {
      window.clubhouse.agent.readTranscriptFrom = vi.fn(async (): Promise<TranscriptChunk> => ({
        events: [{ type: 'system.init' }, { type: 'assistant.turn_start' }],
        cursor: 64,
        skipped: 0,
        more: false,
        reset: false,
      }));

      const { result } = renderHook(() => useRunTranscript('agent-1', true));
      await flushFrame();

      expect(result.current.eventCount).toBe(2);
      expect(result.current.steps).toEqual([]);
    });
  });

  describe('live hook streaming, notifications, and fallback polling', () => {
    it('syncs on pre_tool, post_tool, and stop hooks and increments toolTick only on post_tool and stop', async () => {
      let stepIndex = 0;
      const readMock = vi.fn(async (_id: string, cursor: number): Promise<TranscriptChunk> => {
        stepIndex += 1;
        if (stepIndex === 1) {
          return { events: [], cursor: 0, skipped: 0, more: false, reset: false };
        }
        return {
          events: [
            {
              type: 'assistant',
              _ts: T0 + stepIndex * 1_000,
              message: { content: [{ type: 'text', text: `event-${stepIndex}` }] },
            },
          ],
          cursor: cursor + 50,
          skipped: 0,
          more: false,
          reset: false,
        };
      });
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { result } = renderHook(() => useRunTranscript('agent-1', true));
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(1);
      expect(result.current.toolTick).toBe(0);

      // pre_tool triggers sync but does not bump toolTick
      act(() => {
        hookCallback?.('agent-1', { kind: 'pre_tool', toolName: 'Read', timestamp: T0 + 1_000 });
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(2);
      expect(result.current.toolTick).toBe(0);

      // post_tool triggers sync and bumps toolTick to 1
      act(() => {
        hookCallback?.('agent-1', { kind: 'post_tool', toolName: 'Read', timestamp: T0 + 2_000 });
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(3);
      expect(result.current.toolTick).toBe(1);

      // stop triggers sync and bumps toolTick to 2
      act(() => {
        hookCallback?.('agent-1', { kind: 'stop', timestamp: T0 + 3_000 });
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(4);
      expect(result.current.toolTick).toBe(2);

      // Non-sync hook kinds (e.g. permission_request) do not trigger sync or bump toolTick
      act(() => {
        hookCallback?.('agent-1', { kind: 'permission_request', toolName: 'Bash', timestamp: T0 + 4_000 });
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(4);
      expect(result.current.toolTick).toBe(2);
    });

    it('ignores hook events for other agents and terminalState screen readings', async () => {
      const readMock = vi.fn(async (): Promise<TranscriptChunk> => ({
        events: [],
        cursor: 0,
        skipped: 0,
        more: false,
        reset: false,
      }));
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { result } = renderHook(() => useRunTranscript('agent-1', true));
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(1);

      // Other agent's hooks are completely ignored.
      act(() => {
        hookCallback?.('agent-2', { kind: 'post_tool', toolName: 'Bash', timestamp: T0 + 1_000 });
        hookCallback?.('agent-2', { kind: 'notification', message: 'other agent stderr', timestamp: T0 + 1_000 });
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(1);
      expect(result.current.steps).toEqual([]);

      // terminalState screen readings do not sync, do not add notes, and do not suppress fallback poll.
      act(() => {
        hookCallback?.('agent-1', {
          kind: 'post_tool',
          terminalState: 'working',
          message: 'ignored terminal reading',
          timestamp: T0 + 4_000,
        });
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(1);
      expect(result.current.steps).toEqual([]);

      // Advancing to 5_000ms triggers fallback poll because terminalState did not update lastHookAt.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(2);
    });

    it('suppresses fallback polling while recent non-terminalState hooks arrive and resumes after 5s quiet', async () => {
      const readMock = vi.fn(async (): Promise<TranscriptChunk> => ({
        events: [],
        cursor: 0,
        skipped: 0,
        more: false,
        reset: false,
      }));
      window.clubhouse.agent.readTranscriptFrom = readMock;

      renderHook(() => useRunTranscript('agent-1', true));
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(1);

      // Advance 4_000ms and emit a real hook event that refreshes lastHookAt.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      act(() => {
        hookCallback?.('agent-1', { kind: 'notification', message: 'heartbeat', timestamp: T0 + 4_000 });
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(1);

      // At 5_000ms (only 1_000ms since last hook), fallback poll is suppressed.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(1);

      // After another 5_000ms with no hooks (6_000ms since last hook), fallback poll fires.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushFrame();
      expect(readMock).toHaveBeenCalledTimes(2);
    });

    it('merges stderr notifications chronologically with transcript steps and caps notes at 50', async () => {
      window.clubhouse.agent.readTranscriptFrom = vi.fn(async (): Promise<TranscriptChunk> => ({
        events: [
          { type: 'assistant', _ts: T0 + 1_000, message: { content: [{ type: 'text', text: 'first' }] } },
          { type: 'assistant', _ts: T0 + 5_000, message: { content: [{ type: 'text', text: 'third' }] } },
        ],
        cursor: 80,
        skipped: 0,
        more: false,
        reset: false,
      }));

      const { result } = renderHook(() => useRunTranscript('agent-1', true));
      await flushFrame();

      act(() => {
        // Notification without message is ignored.
        hookCallback?.('agent-1', { kind: 'notification', timestamp: T0 + 2_000 });
        // Notification with timestamp sorts between first and third.
        hookCallback?.('agent-1', { kind: 'notification', message: 'second-stderr', timestamp: T0 + 3_000 });
      });
      await flushFrame();

      expect(result.current.steps.map((s) => (s.kind === 'text' ? s.text : ''))).toEqual([
        'first',
        'second-stderr',
        'third',
      ]);

      // Push 55 more notifications (total 56) — oldest 6 should be evicted to keep MAX_NOTES = 50.
      act(() => {
        for (let i = 0; i < 55; i++) {
          hookCallback?.('agent-1', {
            kind: 'notification',
            message: `stderr-${i}`,
            timestamp: T0 + 10_000 + i,
          });
        }
      });
      await flushFrame();

      const noteSteps = result.current.steps.filter((s) => s.id.startsWith('note:'));
      expect(noteSteps).toHaveLength(50);
      expect(noteSteps[0]).toMatchObject({ kind: 'text', text: 'stderr-5' });
      expect(noteSteps[49]).toMatchObject({ kind: 'text', text: 'stderr-54' });
    });

    it('falls back to Date.now() when a notification event has timestamp 0', async () => {
      const { result } = renderHook(() => useRunTranscript('agent-1', true));
      await flushFrame();

      vi.setSystemTime(T0 + 42_000);
      act(() => {
        hookCallback?.('agent-1', { kind: 'notification', message: 'zero-ts-note', timestamp: 0 });
      });
      await flushFrame();

      expect(result.current.steps).toHaveLength(1);
      expect(result.current.steps[0]).toMatchObject({
        kind: 'text',
        ts: T0 + 42_000,
        text: 'zero-ts-note',
      });
    });

    it('coalesces overlapping sync triggers into a single follow-up read without parallel calls', async () => {
      const firstRead = deferred<TranscriptChunk>();
      const secondRead = deferred<TranscriptChunk>();
      const readMock = vi.fn()
        .mockReturnValueOnce(firstRead.promise)
        .mockReturnValueOnce(secondRead.promise);
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { result } = renderHook(() => useRunTranscript('agent-1', true));
      expect(readMock).toHaveBeenCalledTimes(1);
      expect(readMock).toHaveBeenLastCalledWith('agent-1', 0);

      // Fire multiple hooks while the first read is still in flight.
      act(() => {
        hookCallback?.('agent-1', { kind: 'pre_tool', toolName: 'Read', timestamp: T0 + 100 });
        hookCallback?.('agent-1', { kind: 'post_tool', toolName: 'Read', timestamp: T0 + 200 });
      });

      // Still only one read in flight.
      expect(readMock).toHaveBeenCalledTimes(1);

      // Resolving the first read triggers exactly one follow-up read from the updated cursor.
      await act(async () => {
        firstRead.resolve({
          events: [{ type: 'assistant', _ts: T0 + 100, message: { content: [{ type: 'text', text: 'chunk-1' }] } }],
          cursor: 128,
          skipped: 0,
          more: false,
          reset: false,
        });
        await Promise.resolve();
      });

      expect(readMock).toHaveBeenCalledTimes(2);
      expect(readMock).toHaveBeenLastCalledWith('agent-1', 128);

      await act(async () => {
        secondRead.resolve({
          events: [{ type: 'assistant', _ts: T0 + 200, message: { content: [{ type: 'text', text: 'chunk-2' }] } }],
          cursor: 256,
          skipped: 0,
          more: false,
          reset: false,
        });
        await Promise.resolve();
      });
      await flushFrame();

      expect(result.current.steps.map((s) => (s.kind === 'text' ? s.text : ''))).toEqual(['chunk-1', 'chunk-2']);
      expect(result.current.toolTick).toBe(1);
    });
  });

  describe('reset handling, errors, retries, switching, and cleanup', () => {
    it('rebuilds timeline and clears notes when a chunk signals reset (both with new events and when empty)', async () => {
      const readMock = vi.fn()
        .mockResolvedValueOnce({
          events: [{ type: 'assistant', _ts: T0 + 1_000, message: { content: [{ type: 'text', text: 'old-step' }] } }],
          cursor: 100,
          skipped: 0,
          more: false,
          reset: false,
        })
        .mockResolvedValueOnce({
          events: [{ type: 'assistant', _ts: T0 + 2_000, message: { content: [{ type: 'text', text: 'fresh-step' }] } }],
          cursor: 40,
          skipped: 0,
          more: false,
          reset: true,
        })
        .mockResolvedValueOnce({
          events: [],
          cursor: 0,
          skipped: 0,
          more: false,
          reset: true,
        });
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { result } = renderHook(() => useRunTranscript('agent-1', true));
      await flushFrame();

      act(() => {
        hookCallback?.('agent-1', { kind: 'notification', message: 'old-note', timestamp: T0 + 1_500 });
      });
      await flushFrame();
      expect(result.current.steps).toHaveLength(2);

      // Reset with replacement events drops both old-step and old-note.
      act(() => {
        hookCallback?.('agent-1', { kind: 'pre_tool', toolName: 'Read', timestamp: T0 + 2_000 });
      });
      await flushFrame();
      expect(result.current.steps).toHaveLength(1);
      expect(result.current.steps[0]).toMatchObject({ kind: 'text', text: 'fresh-step' });
      expect(result.current.eventCount).toBe(1);

      // Reset with empty events still publishes an empty timeline.
      act(() => {
        hookCallback?.('agent-1', { kind: 'pre_tool', toolName: 'Read', timestamp: T0 + 3_000 });
      });
      await flushFrame();
      expect(result.current.steps).toEqual([]);
      expect(result.current.eventCount).toBe(0);
    });

    it('recovers from readTranscriptFrom errors and retries from the last committed cursor on next poll or hook', async () => {
      const readMock = vi.fn()
        .mockRejectedValueOnce(new Error('ENOENT: transcript not written yet'))
        .mockResolvedValueOnce({
          events: [{ type: 'assistant', _ts: T0 + 5_000, message: { content: [{ type: 'text', text: 'recovered' }] } }],
          cursor: 90,
          skipped: 0,
          more: false,
          reset: false,
        });
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { result } = renderHook(() => useRunTranscript('agent-1', true));
      await flushFrame();

      expect(result.current.steps).toEqual([]);
      expect(readMock).toHaveBeenCalledTimes(1);

      // Fallback poll retries from cursor 0 after 5s and succeeds.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await flushFrame();

      expect(readMock).toHaveBeenCalledTimes(2);
      expect(readMock).toHaveBeenLastCalledWith('agent-1', 0);
      expect(result.current.steps).toHaveLength(1);
      expect(result.current.steps[0]).toMatchObject({ kind: 'text', text: 'recovered' });
    });

    it('resets state cleanly on agent switch and prevents cross-agent transcript leakage from late responses', async () => {
      const slowAgent1 = deferred<TranscriptChunk>();
      const readMock = vi.fn((id: string) => {
        if (id === 'agent-1') return slowAgent1.promise;
        return Promise.resolve<TranscriptChunk>({
          events: [{ type: 'assistant', _ts: T0 + 2_000, message: { content: [{ type: 'text', text: 'agent-2-only' }] } }],
          cursor: 60,
          skipped: 0,
          more: false,
          reset: false,
        });
      });
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { result, rerender } = renderHook(
        ({ id, live }: { id: string; live: boolean }) => useRunTranscript(id, live),
        { initialProps: { id: 'agent-1', live: true } },
      );

      // Add a notification for agent-1 so state is non-empty before switch.
      act(() => {
        hookCallback?.('agent-1', { kind: 'notification', message: 'agent-1-stderr', timestamp: T0 + 500 });
      });
      await flushFrame();
      expect(result.current.steps).toHaveLength(1);

      // Switch to agent-2 while agent-1's readTranscriptFrom is still pending.
      rerender({ id: 'agent-2', live: true });
      expect(unsubscribeHook).toHaveBeenCalledTimes(1);
      expect(result.current.steps).toEqual([]);
      expect(result.current.eventCount).toBe(0);
      expect(result.current.toolTick).toBe(0);

      await flushFrame();
      expect(result.current.steps).toHaveLength(1);
      expect(result.current.steps[0]).toMatchObject({ kind: 'text', text: 'agent-2-only' });

      // Agent-1's slow read finally resolves — must be ignored completely.
      await act(async () => {
        slowAgent1.resolve({
          events: [{ type: 'assistant', _ts: T0 + 1_000, message: { content: [{ type: 'text', text: 'leaked-agent-1' }] } }],
          cursor: 50,
          skipped: 0,
          more: false,
          reset: false,
        });
        await Promise.resolve();
      });
      await flushFrame();

      expect(result.current.steps).toHaveLength(1);
      expect(result.current.steps[0]).toMatchObject({ kind: 'text', text: 'agent-2-only' });
      expect(result.current.eventCount).toBe(1);
    });

    it('re-reads from cursor 0 and unsubscribes hooks when transitioning from live to finished', async () => {
      const readMock = vi.fn(async (_id: string, cursor: number): Promise<TranscriptChunk> => ({
        events: cursor === 0
          ? [{ type: 'assistant', _ts: T0 + 1_000, message: { content: [{ type: 'text', text: 'step-a' }] } }]
          : [],
        cursor: 40,
        skipped: 0,
        more: false,
        reset: false,
      }));
      window.clubhouse.agent.readTranscriptFrom = readMock;

      const { rerender } = renderHook(
        ({ live }: { live: boolean }) => useRunTranscript('agent-1', live),
        { initialProps: { live: true } },
      );
      await flushFrame();
      expect(unsubscribeHook).not.toHaveBeenCalled();

      rerender({ live: false });
      await flushFrame();

      expect(unsubscribeHook).toHaveBeenCalledTimes(1);
      expect(readMock).toHaveBeenLastCalledWith('agent-1', 0);

      // No further polls fire after transitioning to non-live.
      const callsAfterTransition = readMock.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(readMock).toHaveBeenCalledTimes(callsAfterTransition);
    });

    it('unsubscribes hook listener, stops polling, and cancels pending animation frame on unmount', async () => {
      const installedCancelRaf = globalThis.cancelAnimationFrame;
      const cancelRafCalls: number[] = [];
      globalThis.cancelAnimationFrame = (id: number) => {
        cancelRafCalls.push(id);
        return installedCancelRaf(id);
      };
      try {
        const readMock = vi.fn().mockResolvedValueOnce({
          events: [{ type: 'assistant', _ts: T0 + 1_000, message: { content: [{ type: 'text', text: 'pending-raf' }] } }],
          cursor: 20,
          skipped: 0,
          more: false,
          reset: false,
        });
        window.clubhouse.agent.readTranscriptFrom = readMock;

        const { unmount } = renderHook(() => useRunTranscript('agent-1', true));

        // Let the first sync resolve and schedule rAF, but unmount before rAF fires.
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });

        unmount();

        expect(unsubscribeHook).toHaveBeenCalledTimes(1);
        expect(cancelRafCalls.length).toBeGreaterThan(0);

        // Advancing time after unmount triggers no further polling.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
        });
        expect(readMock).toHaveBeenCalledTimes(1);
      } finally {
        globalThis.cancelAnimationFrame = installedCancelRaf;
      }
    });

    it('ignores a late readTranscriptFrom resolution after unmount without scheduling a frame', async () => {
      const installedRaf = globalThis.requestAnimationFrame;
      let rafCalls = 0;
      globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
        rafCalls += 1;
        return installedRaf(cb);
      };
      try {
        const gate = deferred<TranscriptChunk>();
        window.clubhouse.agent.readTranscriptFrom = vi.fn(() => gate.promise);

        const { unmount } = renderHook(() => useRunTranscript('agent-1', false));
        unmount();

        await act(async () => {
          gate.resolve({
            events: [{ type: 'assistant', _ts: T0 + 1_000, message: { content: [{ type: 'text', text: 'too-late' }] } }],
            cursor: 30,
            skipped: 0,
            more: false,
            reset: false,
          });
          await Promise.resolve();
        });

        expect(rafCalls).toBe(0);
      } finally {
        globalThis.requestAnimationFrame = installedRaf;
      }
    });

    it('handles large multi-event transcripts across multiple pages accurately', async () => {
      const totalTools = 120;
      const pageSize = 40;
      const allEvents = Array.from({ length: totalTools }, (_, i) => ([
        {
          type: 'assistant',
          _ts: T0 + i * 100,
          message: {
            id: `msg-${i}`,
            content: [{ type: 'tool_use', id: `tool-${i}`, name: 'Read', input: { file_path: `/wt/file-${i}.ts` } }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
        {
          type: 'user',
          _ts: T0 + i * 100 + 50,
          message: { content: [{ type: 'tool_result', tool_use_id: `tool-${i}` }] },
        },
      ])).flat();

      const transcript = installTranscriptShim();
      transcript.page.mockImplementation(async (_id: string, offset: number) => ({
        events: allEvents.slice(offset, offset + pageSize),
        totalEvents: allEvents.length,
      }));

      const { result } = renderHook(() => useRunTranscript('agent-large', false));
      await flushFrame();

      expect(result.current.eventCount).toBe(totalTools * 2);
      expect(result.current.steps).toHaveLength(totalTools);
      expect(result.current.totals.toolCalls).toBe(totalTools);
      expect(result.current.totals.inputTokens).toBe(totalTools * 10);
      expect(result.current.totals.outputTokens).toBe(totalTools * 5);
      expect((result.current.steps[totalTools - 1] as ToolStep).endTs).toBe(T0 + (totalTools - 1) * 100 + 50);
    });
  });
});
