import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { startCancelledError, throwIfStartAborted, untilStartAborted } from './start-abort';

const cancelled = new Error('Chat start cancelled');

it('creates a fresh chat cancellation error', () => {
  const error = startCancelledError();
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe(cancelled.message);
  expect(startCancelledError()).not.toBe(error);
});

it('only blocks a start when its signal is already aborted', () => {
  const controller = new AbortController();
  expect(() => throwIfStartAborted(undefined)).not.toThrow();
  expect(() => throwIfStartAborted(controller.signal)).not.toThrow();
  controller.abort(new Error('external reason'));
  expect(() => throwIfStartAborted(controller.signal)).toThrow(cancelled);
});

describe('untilStartAborted', () => {
  it('passes through either work outcome without a signal', async () => {
    let aborts = 0;
    const onAbort = () => { aborts++; };
    const value = { ready: true };
    const failure = new Error('start failed');
    await expect(untilStartAborted(Promise.resolve(value), undefined, onAbort)).resolves.toBe(value);
    await expect(untilStartAborted(Promise.reject(failure), undefined, onAbort)).rejects.toBe(failure);
    expect(aborts).toBe(0);
  });

  it.each(['resolve', 'reject'])('removes the listener when work wins (%s)', async (outcome) => {
    const controller = new AbortController();
    const { signal } = controller;
    let aborts = 0;
    const failure = new Error('driver failed');
    const work = outcome === 'resolve' ? Promise.resolve('ready') : Promise.reject(failure);
    const result = untilStartAborted(work, signal, () => { aborts++; });
    const first = Promise.race([result, nextTurn('pending')]);
    if (outcome === 'resolve') await expect(first).resolves.toBe('ready');
    else await expect(first).rejects.toBe(failure);

    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    controller.abort();
    expect(aborts).toBe(0);
  });

  it.each(['resolve', 'reject'])('keeps settled work open during race cleanup (%s)', async (outcome) => {
    const controller = new AbortController();
    const { signal } = controller;
    let aborts = 0;
    const failure = new Error('driver failed');
    const work = outcome === 'resolve' ? Promise.resolve('ready') : Promise.reject(failure);
    const result = untilStartAborted(work, signal, () => { aborts++; });
    const first = Promise.race([result, nextTurn('pending')]);

    // Let the work handlers run, then abort before the race's finally removes the listener.
    await Promise.resolve();
    const listenersBeforeAbort = getEventListeners(signal, 'abort');
    controller.abort();
    if (outcome === 'resolve') await expect(first).resolves.toBe('ready');
    else await expect(first).rejects.toBe(failure);
    expect(listenersBeforeAbort).toHaveLength(1);
    expect(aborts).toBe(0);
  });

  it.each([
    { when: 'already aborted', custom: false },
    { when: 'already aborted', custom: true },
    { when: 'in flight', custom: false },
    { when: 'in flight', custom: true },
  ])('cancels immediately when $when (custom error $custom)', async ({ when, custom }) => {
    const controller = new AbortController();
    const { signal } = controller;
    const customError = new Error('driver cancelled');
    let aborts = 0;
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const work = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    if (when === 'already aborted') controller.abort();
    const result = untilStartAborted(work, signal, () => { aborts++; }, custom ? () => customError : undefined);
    const first = Promise.race([result, nextTurn('still waiting for work')]);
    if (when === 'in flight') controller.abort();
    // The one-shot listener must be gone even before the race settles.
    const listenersAfterAbort = getEventListeners(signal, 'abort');

    if (custom) await expect(first).rejects.toBe(customError);
    else await expect(first).rejects.toEqual(cancelled);
    expect(listenersAfterAbort).toHaveLength(0);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(aborts).toBe(1);

    // Give Vitest a full event loop turn to report any unhandled late rejection.
    if (custom) reject(new Error('late failure'));
    else resolve();
    await nextTurn();
    expect(aborts).toBe(1);
  });
});
