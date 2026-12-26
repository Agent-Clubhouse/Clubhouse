import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { watchPageLeave } from './voice-page-leave';

const navigation = 'did-start-navigation';
const signals = ['destroyed', 'render-process-gone', navigation];
const newDocument = { isMainFrame: true, isSameDocument: false };

function sender(destroyed = false) {
  return Object.assign(new EventEmitter(), { isDestroyed: () => destroyed });
}

describe('watchPageLeave', () => {
  it('reports an already destroyed page synchronously without even briefly subscribing', () => {
    const page = sender(true);
    const added = vi.fn();
    page.on('newListener', added);
    const left = vi.fn();
    const stop = watchPageLeave(page as WebContents, left);
    expect(left).toHaveBeenCalledTimes(1);
    expect(added).not.toHaveBeenCalled();
    stop();
    stop();
    expect(left).toHaveBeenCalledTimes(1);
  });

  it.each(signals)('detaches all signals before reporting %s exactly once', signal => {
    const page = sender();
    const left = vi.fn(() => expect(page.eventNames()).toEqual([]));
    const stop = watchPageLeave(page as WebContents, left);
    expect(signals.map(name => page.listenerCount(name))).toEqual([1, 1, 1]);
    page.emit(signal, newDocument);
    expect(left).toHaveBeenCalledTimes(1);
    for (const event of signals) page.emit(event, newDocument);
    stop();
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('keeps watching across subframes, route changes and legacy in-place navigations', () => {
    const page = sender();
    const left = vi.fn();
    watchPageLeave(page as WebContents, left);
    page.emit(navigation, { isMainFrame: false, isSameDocument: false }, 'url', false, true);
    page.emit(navigation, { isMainFrame: true, isSameDocument: true }, 'url', false, true);
    page.emit(navigation, {}, 'url', true, true);
    page.emit(navigation, {}, 'url', false, false);
    expect(left).not.toHaveBeenCalled();
    page.emit(navigation, newDocument, 'url', true, false);
    expect(left).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{}, false, true],
    [{ isMainFrame: 0, isSameDocument: 1 }, false, true],
    [{ isMainFrame: true }, false, false],
    [{ isSameDocument: false }, true, true],
  ] as const)('falls back field by field for %j', (details, inPlace, mainFrame) => {
    const page = sender();
    const left = vi.fn();
    watchPageLeave(page as WebContents, left);
    page.emit(navigation, details, 'url', inPlace, mainFrame);
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('ignores an in-flight leave when a preceding listener already ended the watch', () => {
    const page = sender();
    const left = vi.fn();
    // EventEmitter snapshots listeners before dispatch. Removing one during emit
    // cannot prevent the queued navigation callback from running.
    page.on(navigation, () => page.emit('destroyed'));
    watchPageLeave(page as WebContents, left);
    page.emit(navigation, newDocument);
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('honors a stop during the same dispatch', () => {
    const page = sender();
    const left = vi.fn();
    page.on(navigation, () => stop());
    const stop = watchPageLeave(page as WebContents, left);
    page.emit(navigation, newDocument);
    expect(left).not.toHaveBeenCalled();
  });

  it('uses strict booleans in the legacy positions even without event details', () => {
    const page = sender();
    const left = vi.fn();
    watchPageLeave(page as WebContents, left);
    page.emit(navigation, null, 'url', false, 1);
    expect(left).not.toHaveBeenCalled();
    page.emit(navigation, null, 'url', 'false', true);
    expect(left).toHaveBeenCalledTimes(1);
  });

  it('stops watching without reporting a leave', () => {
    const page = sender();
    const left = vi.fn();
    const stop = watchPageLeave(page as WebContents, left);
    stop();
    stop();
    expect(page.eventNames()).toEqual([]);
    for (const event of signals) page.emit(event, newDocument);
    expect(left).not.toHaveBeenCalled();
  });
});
