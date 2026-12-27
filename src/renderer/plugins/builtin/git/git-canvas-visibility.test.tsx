import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GitInfo } from '../../../../shared/types';
import { createMockAPI } from '../../testing';
import { GitCanvasWidget } from './GitCanvasWidget';
import { GIT_POLL_INTERVAL_MS, createGitTarget, refreshGitStatus, resetGitStatusPolls, subscribeGitStatus } from './git-status-poll';

vi.mock('../canvas/LazyMonacoDiffEditor', () => ({
  LazyMonacoDiffEditor: ({ modified }: { modified: string }) => <pre>{modified}</pre>,
}));

const changed: GitInfo = {
  hasGit: true, branch: 'main', branches: ['main'], log: [], remote: 'origin', ahead: 0, behind: 0,
  stashCount: 0, hasConflicts: false, status: [{ path: 'readme', status: 'M', staged: false }],
};

const observers: CardObserver[] = [];
class CardObserver {
  constructor(private callback: IntersectionObserverCallback) {}
  element!: Element;
  disconnect = vi.fn();
  observe(element: Element) {
    this.element = element;
    observers.push(this);
  }
  // A delivery already queued before disconnect can still reach the callback.
  report(...states: boolean[]) {
    const entries = states.map(isIntersecting => ({ target: this.element, isIntersecting }));
    this.callback(entries as IntersectionObserverEntry[], this as unknown as IntersectionObserver);
  }
}

const api = createMockAPI({
  context: { mode: 'app' },
  projects: { list: () => [{ id: 'a', name: 'A', path: '/a' }, { id: 'b', name: 'B', path: '/b' }], getActive: () => null },
});
const card = (projectId = 'a') => (
  <GitCanvasWidget widgetId="git" api={api} metadata={{ projectId }} onUpdateMetadata={vi.fn()} size={{ width: 600, height: 250 }} />
);
const tick = (count = 1) => act(async () => { await vi.advanceTimersByTimeAsync(count * GIT_POLL_INTERVAL_MS); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', CardObserver);
});
afterEach(() => {
  cleanup();
  resetGitStatusPolls();
  observers.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('pauses an offscreen Git card and refreshes once on entry without resetting the list', async () => {
  const info = vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue(changed);
  const view = render(card());
  await tick(3);
  expect(info).not.toHaveBeenCalled();
  const [observer] = observers;
  await act(async () => observer.report(true, false));
  await tick();
  expect(info).not.toHaveBeenCalled();
  await act(async () => observer.report(true));
  expect(info).toHaveBeenCalledTimes(1);
  expect(observer.element.isConnected).toBe(true);
  const section = view.getByTestId('section-changes');
  fireEvent.click(section);
  await act(async () => observer.report(false));
  info.mockResolvedValue({ ...changed, branch: 'next' });
  await tick(5);
  expect(info).toHaveBeenCalledTimes(1);
  await act(async () => observer.report(false, true));
  await act(async () => observer.report(true));
  expect(info).toHaveBeenCalledTimes(2);
  expect(view.getByTestId('git-diff-widget')).toHaveTextContent('next');
  expect(view.getByTestId('section-changes')).toBe(section);
  expect(section).toHaveAttribute('aria-expanded', 'false');
  await tick();
  expect(info).toHaveBeenCalledTimes(3);
});

it('keeps the selected diff mounted while offscreen and refreshes it on return', async () => {
  vi.spyOn(window.clubhouse.git, 'info').mockImplementation(async () => ({ ...changed }));
  const diff = vi.spyOn(window.clubhouse.git, 'diff').mockResolvedValue({ original: '', modified: 'before' });
  const view = render(card());
  const [observer] = observers;
  await act(async () => observer.report(true));
  await act(async () => { fireEvent.click(view.getByTestId('file-readme')); });
  const editor = view.getByText('before');
  await act(async () => observer.report(false));
  diff.mockResolvedValue({ original: '', modified: 'after' });
  await tick(3);
  expect(diff).toHaveBeenCalledExactlyOnceWith('/a', 'readme', false);
  expect(editor).toBeInTheDocument();
  await act(async () => observer.report(true));
  expect(view.getByTestId('file-readme')).toHaveAttribute('aria-current', 'true');
  expect(view.getByText('after')).toBe(editor);
  expect(diff).toHaveBeenCalledTimes(2);
});

it('keeps the shared review poll live but stops delivering to the hidden card', async () => {
  const info = vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue(changed);
  const target = createGitTarget('/a');
  const review = vi.fn();
  const leave = subscribeGitStatus(target, review);
  const view = render(card());
  await act(async () => observers[0].report(true));
  expect(info).toHaveBeenCalledTimes(1);
  await act(async () => observers[0].report(false));
  info.mockResolvedValue({ ...changed, branch: 'other' });
  await tick();
  expect(review).toHaveBeenCalledTimes(2);
  expect(view.getByTestId('git-diff-widget')).toHaveTextContent('main');
  leave();
  refreshGitStatus(target);
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(3);
  expect(info).toHaveBeenCalledTimes(2);
  await act(async () => observers[0].report(true));
  expect(view.getByTestId('git-diff-widget')).toHaveTextContent('other');
  expect(info).toHaveBeenCalledTimes(3);
});

it('shares the paired worktree poll only while both card and window are visible', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const local = vi.spyOn(window.clubhouse.git, 'info');
  const remote = vi.spyOn(window.clubhouse.annexClient, 'gitOperation').mockResolvedValue(changed);
  const worktreeId = 'wt_' + 'c'.repeat(24);
  const target = createGitTarget('__remote__', 'remote||host||project', undefined, worktreeId);
  const first = vi.fn();
  const second = vi.fn();
  subscribeGitStatus(target, first, document.createElement('div'));
  subscribeGitStatus(target, second, document.createElement('div'));
  observers[0].report(true);
  observers[1].report(true);
  await tick(2);
  expect(remote).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(0);
  expect(remote).toHaveBeenCalledExactlyOnceWith('host', 'project', { operation: 'info', worktreeId });
  observers[0].report(false);
  await tick();
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledTimes(2);
  observers[1].report(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(2);
  expect(remote).toHaveBeenCalledTimes(2);
  expect(local).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores callbacks for previous targets, unmounted cards and deactivated plugins', async () => {
  const info = vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue(changed);
  const view = render(card());
  view.rerender(card('b'));
  const [old, current] = observers;
  expect(old.disconnect).toHaveBeenCalledOnce();
  await act(async () => old.report(true));
  expect(info).not.toHaveBeenCalled();
  await act(async () => current.report(true));
  expect(info).toHaveBeenCalledExactlyOnceWith('/b');
  view.unmount();
  expect(current.disconnect).toHaveBeenCalledOnce();
  await act(async () => current.report(true));
  render(card());
  resetGitStatusPolls();
  expect(observers[2].disconnect).toHaveBeenCalledOnce();
  await act(async () => observers[2].report(true));
  await tick(2);
  expect(info).toHaveBeenCalledTimes(1);
});

it('does not overlap an in-flight read across a pan or publish its pre-pan result', async () => {
  const replies: Array<(value: GitInfo) => void> = [];
  const info = vi.spyOn(window.clubhouse.git, 'info').mockImplementation(() => new Promise<GitInfo>(resolve => replies.push(resolve)));
  const view = render(card());
  const [observer] = observers;
  await act(async () => observer.report(true));
  await act(async () => observer.report(false));
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => observer.report(true));
  expect(info).toHaveBeenCalledTimes(1);
  await act(async () => replies[0](changed));
  expect(view.container).not.toHaveTextContent('main');
  expect(info).toHaveBeenCalledTimes(2);
  await act(async () => replies[1]({ ...changed, branch: 'fresh' }));
  expect(view.getByTestId('git-diff-widget')).toHaveTextContent('fresh');
});
