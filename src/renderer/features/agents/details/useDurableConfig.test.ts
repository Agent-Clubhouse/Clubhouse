import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useDurableConfig } from './useDurableConfig';
import type { DurableConfigUpdateResult } from '../../../../shared/durable-config-result';

// Typed results through the Settings card's shared config hook (#5335).
const saved = { id: 'a1', name: 'Bot', color: 'indigo', createdAt: '2026-12-01', model: 'opus', mission: 'old' };

beforeEach(() => {
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ ...saved })) as never;
});

async function loaded() {
  const hook = renderHook(() => useDurableConfig('/p', 'a1'));
  await waitFor(() => expect(hook.result.current.loaded).toBe(true));
  return hook;
}

describe('useDurableConfig typed results', () => {
  it.each<DurableConfigUpdateResult>([
    { ok: true, persistence: 'flushed' },
    { ok: true, persistence: 'cached' },
  ])('updateResult returns $persistence and keeps the change', async (outcome) => {
    window.clubhouse.agent.updateDurableConfigResult = vi.fn(async () => outcome);
    const { result } = await loaded();
    let got: DurableConfigUpdateResult | undefined;
    await act(async () => { got = await result.current.updateResult({ mission: 'new' }); });
    expect(got).toEqual(outcome);
    expect(result.current.config?.mission).toBe('new');
    expect(window.clubhouse.agent.updateDurableConfigResult).toHaveBeenCalledWith('/p', 'a1', { mission: 'new' });
  });

  it.each<DurableConfigUpdateResult>([
    { ok: false, kind: 'validation', field: 'mission', message: 'too long' },
    { ok: false, kind: 'refused', message: 'not allowed' },
    { ok: false, kind: 'operational', cause: 'lock', code: 'EBUSY', stage: 'flush', message: 'busy' },
    { ok: false, kind: 'unclassified', message: 'host offline' },
  ])('updateResult returns a $kind failure without throwing and puts the value back', async (outcome) => {
    window.clubhouse.agent.updateDurableConfigResult = vi.fn(async () => outcome);
    const { result } = await loaded();
    let got: DurableConfigUpdateResult | undefined;
    await act(async () => { got = await result.current.updateResult({ mission: 'new' }); });
    expect(got).toEqual(outcome);
    expect(result.current.config?.mission).toBe('old');
  });

  it('update resolves with the result and still throws the original error on failure', async () => {
    const failure = new Error('synthetic disk full');
    window.clubhouse.agent.updateDurableConfig = vi.fn()
      .mockResolvedValueOnce({ ok: true, persistence: 'cached' })
      .mockRejectedValueOnce(failure);
    const { result } = await loaded();
    await act(async () => { expect(await result.current.update({ model: 'sonnet' })).toEqual({ ok: true, persistence: 'cached' }); });
    expect(result.current.config?.model).toBe('sonnet');
    await act(async () => { await expect(result.current.update({ model: 'haiku' })).rejects.toBe(failure); });
    expect(result.current.config?.model).toBe('sonnet');
  });

  it('updateResult without a project folder says so instead of saving', async () => {
    window.clubhouse.agent.updateDurableConfigResult = vi.fn();
    const { result } = renderHook(() => useDurableConfig(undefined, 'a1'));
    expect(await result.current.updateResult({ mission: 'x' })).toEqual({ ok: false, kind: 'unclassified', message: 'No project folder for this agent' });
    expect(window.clubhouse.agent.updateDurableConfigResult).not.toHaveBeenCalled();
  });
});
