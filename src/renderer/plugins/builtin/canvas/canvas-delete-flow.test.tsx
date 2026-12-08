/**
 * Deleting a canvas from the panel (#4467): the Undo copy is on disk before
 * anything is removed, and Undo keeps that copy until the restored board is saved.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, onTestFinished } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import * as canvasModule from './main';
import { createMockAPI } from '../../testing';
import { useToastStore } from '../../../stores/toastStore';
import { deletedCanvasKey } from './canvas-deleted-copies';
import * as logger from '../../renderer-logger';

function memoryStorage() {
  const files = new Map<string, unknown>();
  return {
    files,
    read: vi.fn(async (key: string) => files.get(key)),
    write: vi.fn(async (key: string, value: unknown) => { files.set(key, value); }),
    delete: vi.fn(async (key: string) => { files.delete(key); }),
    list: vi.fn(async () => [...files.keys()]),
  };
}

/** A promise a test resolves or rejects by hand. */
function gate() {
  let open!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => { open = resolve; fail = reject; });
  return { promise, open, fail };
}

/** Keep waitFor working while making the Undo observation window advanceable. */
function useFollowingClock(release?: () => void) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => {
    // Unmount on the clock that owns the panel's timers, even on failure.
    try { cleanup(); } finally {
      release?.();
      vi.useRealTimers();
    }
  });
}

async function mountWithBoard(projectId: string) {
  const storage = memoryStorage();
  const api = createMockAPI({
    context: { mode: 'project', projectId, projectPath: `/tmp/${projectId}` },
    storage: { project: storage, projectLocal: storage, global: storage },
  });
  const store = canvasModule.getProjectCanvasStore(projectId);
  const view = render(React.createElement(canvasModule.MainPanel, { api }));
  await waitFor(() => expect(store.getState().loaded).toBe(true));
  await waitFor(() => expect(store.getState().wiresLoaded).toBe(true));
  act(() => {
    store.getState().addCanvas();
    store.getState().renameCanvas(store.getState().activeCanvasId, 'Review');
    store.getState().addView('agent', { x: 10, y: 20 });
  });
  const reviewId = store.getState().activeCanvasId;
  return { storage, store, view, reviewId };
}

const deleteReview = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Delete Review' }));
  fireEvent.click(screen.getByTestId('canvas-delete-confirm'));
};

afterEach(() => {
  cleanup();
  useToastStore.setState({ toasts: [] });
  vi.restoreAllMocks();
});

describe('deleting a canvas from the panel', () => {
  it('writes the Undo copy before removing the canvas', async () => {
    const { storage, store, reviewId } = await mountWithBoard('delete-flow-order');
    const copy = gate();
    const write = storage.write.getMockImplementation()!;
    storage.write.mockImplementation(async (key, value) => {
      if (key === deletedCanvasKey(reviewId)) await copy.promise;
      return write(key, value);
    });
    deleteReview();
    await waitFor(() => expect(storage.write).toHaveBeenCalledWith(deletedCanvasKey(reviewId), expect.anything()));
    // The copy isn't on disk yet: the canvas and its card are still there.
    expect(store.getState().canvases.find((c) => c.id === reviewId)?.views).toHaveLength(1);
    await act(async () => { copy.open(); });
    await waitFor(() => expect(store.getState().canvases.some((c) => c.id === reviewId)).toBe(false));
    expect(storage.files.get(deletedCanvasKey(reviewId))).toEqual(expect.objectContaining({ canvas: expect.objectContaining({ id: reviewId, name: 'Review' }) }));
  });

  it('leaves the canvas intact when the copy cannot be written, and can then delete without undo', async () => {
    const { storage, store, reviewId } = await mountWithBoard('delete-flow-copy-fails');
    const write = storage.write.getMockImplementation()!;
    storage.write.mockImplementation(async (key, value) => {
      if (key.startsWith('canvas-deleted-')) throw new Error('disk full');
      return write(key, value);
    });
    deleteReview();
    expect(await screen.findByText(/couldn’t be saved, so nothing was deleted/)).toBeTruthy();
    expect(store.getState().canvases.find((c) => c.id === reviewId)?.views).toHaveLength(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);

    fireEvent.click(screen.getByTestId('canvas-delete-without-undo'));
    await waitFor(() => expect(store.getState().canvases.some((c) => c.id === reviewId)).toBe(false));
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('Undo keeps the copy until the restored board is saved, and saves it at once', async () => {
    const save = gate();
    useFollowingClock(save.open);
    const { storage, store, reviewId } = await mountWithBoard('delete-flow-undo');
    deleteReview();
    await waitFor(() => expect(store.getState().canvases.some((c) => c.id === reviewId)).toBe(false));
    const toast = useToastStore.getState().toasts.find((t) => t.action?.label === 'Undo');
    expect(toast).toBeDefined();
    expect(storage.files.has(deletedCanvasKey(reviewId))).toBe(true);
    // Let the deletion's own autosave finish first.
    await waitFor(() => expect((storage.files.get('canvas-instances') as { id: string }[] | undefined)?.some((c) => c.id === reviewId)).toBe(false), { timeout: 3000 });

    const write = storage.write.getMockImplementation()!;
    storage.write.mockImplementation(async (key, value) => {
      if (key === 'canvas-instances') await save.promise;
      return write(key, value);
    });
    const writesBefore = storage.write.mock.calls.length;
    act(() => { toast!.action!.onClick(); });
    expect(store.getState().canvases.find((c) => c.id === reviewId)?.views).toHaveLength(1);
    // Saved now, not after the 500 ms autosave delay.
    expect(storage.write.mock.calls.length).toBeGreaterThan(writesBefore);
    // The restored board has reached the held primary write.
    await waitFor(() => expect(storage.write.mock.calls.slice(writesBefore)).toContainEqual([
      'canvas-instances', expect.arrayContaining([expect.objectContaining({ id: reviewId })]),
    ]));
    // Preserve the original 50 ms window for a wrongly scheduled deletion.
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(storage.delete).not.toHaveBeenCalledWith(deletedCanvasKey(reviewId));
    expect(storage.files.has(deletedCanvasKey(reviewId))).toBe(true);

    await act(async () => { save.open(); });
    await waitFor(() => expect(storage.delete).toHaveBeenCalledWith(deletedCanvasKey(reviewId)));
    expect((storage.files.get('canvas-instances') as { id: string }[]).some((c) => c.id === reviewId)).toBe(true);
  });

  it('Undo keeps the copy when the restored board fails to save', async () => {
    useFollowingClock();
    const { storage, store, reviewId } = await mountWithBoard('delete-flow-undo-fails');
    deleteReview();
    await waitFor(() => expect(store.getState().canvases.some((c) => c.id === reviewId)).toBe(false));
    await waitFor(() => expect((storage.files.get('canvas-instances') as { id: string }[] | undefined)?.some((c) => c.id === reviewId)).toBe(false), { timeout: 3000 });
    const write = storage.write.getMockImplementation()!;
    storage.write.mockImplementation(async (key, value) => {
      if (key === 'canvas-instances') throw new Error('disk full');
      return write(key, value);
    });
    const writesBefore = storage.write.mock.calls.length;
    const log = vi.spyOn(logger, 'rendererLog');
    const toast = useToastStore.getState().toasts.find((t) => t.action?.label === 'Undo');
    await act(async () => { toast!.action!.onClick(); });
    // Observe Undo's failure handler, not just the write starting to reject.
    await waitFor(() => expect(log).toHaveBeenCalledWith('canvas', 'warn', 'Restored canvas not saved yet; its deleted copy is kept', {
      meta: { error: 'disk full' },
    }));
    expect(storage.write.mock.calls.slice(writesBefore)).toContainEqual([
      'canvas-instances', expect.arrayContaining([expect.objectContaining({ id: reviewId })]),
    ]);
    // Preserve the original 50 ms window after the failed save, too.
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(store.getState().canvases.some((c) => c.id === reviewId)).toBe(true);
    expect(storage.delete).not.toHaveBeenCalledWith(deletedCanvasKey(reviewId));
    expect(storage.files.has(deletedCanvasKey(reviewId))).toBe(true);
  });
});
