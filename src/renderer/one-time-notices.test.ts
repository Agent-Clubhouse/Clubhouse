import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppNotice } from '../shared/one-time-notices';
import { useToastStore } from './stores/toastStore';

vi.mock('./plugins/plugin-loader', () => ({ pluginSystemReady: new Promise<void>(() => {}) }));
vi.mock('./features/actions/useActions', () => ({ openActionsSettings: vi.fn() }));
vi.mock('./features/dispatcher/dispatcherNav', () => ({ openAutoSettings: vi.fn() }));
vi.mock('./plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));
import { openActionsSettings } from './features/actions/useActions';
import { openAutoSettings } from './features/dispatcher/dispatcherNav';
import { initNoticeListener } from './one-time-notices';
import { pluginSystemReady } from './plugins/plugin-loader';

let handler: (notice: AppNotice) => void;
const remove = vi.fn();
const take = vi.fn<() => Promise<AppNotice[]>>();
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
afterEach(() => { vi.restoreAllMocks(); });
beforeEach(() => {
  vi.clearAllMocks();
  useToastStore.setState({ toasts: [] });
  take.mockResolvedValue([]);
  vi.spyOn(window.clubhouse.app, 'onNotice').mockImplementation(callback => { handler = callback; return remove; });
  vi.spyOn(window.clubhouse.app, 'takePendingNotices').mockImplementation(take);
  vi.spyOn(window.clubhouse.window, 'isPopout').mockReturnValue(false);
});

describe('unified notice listener', () => {
  it('delivers live and pending notices while plugin readiness never settles', async () => {
    const pluginReady = vi.fn();
    void pluginSystemReady.then(pluginReady);
    let resolvePending!: (notices: AppNotice[]) => void;
    take.mockImplementationOnce(() => new Promise(resolve => { resolvePending = resolve; }));
    const cleanup = initNoticeListener();
    expect(take).toHaveBeenCalledOnce();
    handler({ id: 'live', text: 'Live during startup', kind: 'error', once: false });
    expect(useToastStore.getState().toasts).toMatchObject([{ message: 'Live during startup', type: 'error' }]);
    resolvePending([{ id: 'pending', text: 'Pending during startup', kind: 'info', once: true }]);
    await flush();
    expect(useToastStore.getState().toasts).toMatchObject([
      { message: 'Live during startup', type: 'error' },
      { message: 'Pending during startup', type: 'info' },
    ]);
    expect(pluginReady).not.toHaveBeenCalled();
    cleanup();
  });
  it('takes pending notices with exact text and kind and handles live pushes', async () => {
    take.mockResolvedValue([{ id: 'initial', text: 'Initial', kind: 'info', once: true }]);
    const cleanup = initNoticeListener();
    await flush();
    handler({ id: 'live', text: 'Failure', kind: 'error', once: false });
    expect(take).toHaveBeenCalledOnce();
    expect(useToastStore.getState().toasts).toMatchObject([{ message: 'Initial', type: 'info' }, { message: 'Failure', type: 'error' }]);
    cleanup();
    expect(remove).toHaveBeenCalledOnce();
  });
  it('keeps a sticky notice on screen until it is dismissed', () => {
    const cleanup = initNoticeListener();
    handler({ id: 'stays', text: 'Save this commit', kind: 'error', once: false, sticky: true });
    handler({ id: 'goes', text: 'Failure', kind: 'error', once: false });
    const [stays, goes] = useToastStore.getState().toasts;
    expect(stays).toMatchObject({ message: 'Save this commit', sticky: true });
    expect(goes.sticky).toBeFalsy();
    cleanup();
  });
  it('deduplicates a push racing the initial take and ignores a late take after cleanup', async () => {
    const initial: AppNotice = { id: 'initial', text: 'Initial', kind: 'info', once: true };
    take.mockResolvedValue([initial]);
    const cleanup = initNoticeListener();
    handler(initial);
    await flush();
    expect(useToastStore.getState().toasts).toHaveLength(1);
    cleanup();
    useToastStore.setState({ toasts: [] });
    const stop = initNoticeListener();
    stop();
    await flush();
    handler(initial);
    expect(useToastStore.getState().toasts).toEqual([]);
  });
  it('preserves routing and action-card buttons and filters main-only popout notices', async () => {
    const cleanup = initNoticeListener();
    await flush();
    handler({ id: 'catalog', text: 'Review', kind: 'info', once: false, mainOnly: true, action: { type: 'smart-routing' } });
    handler({ id: 'action', text: 'Failed', kind: 'error', once: false, action: { type: 'action', payload: { actionId: 'a', name: 'A', message: 'Failed', exists: true } } });
    const toasts = useToastStore.getState().toasts;
    expect(toasts.map(toast => toast.action?.label)).toEqual(['Review Smart routing', 'Open']);
    toasts[0].action?.onClick();
    toasts[1].action?.onClick();
    expect(openAutoSettings).toHaveBeenCalledOnce();
    expect(openActionsSettings).toHaveBeenCalledWith({ cardId: 'a' });
    vi.mocked(window.clubhouse.window.isPopout).mockReturnValue(true);
    handler({ id: 'popout', text: 'Hidden', kind: 'info', once: false, mainOnly: true });
    expect(useToastStore.getState().toasts).toHaveLength(2);
    handler({ id: 'deleted-action', text: 'Gone', kind: 'error', once: false, action: { type: 'action', payload: { actionId: 'gone', name: 'Gone', message: 'Gone', exists: false } } });
    expect(useToastStore.getState().toasts[2].action).toBeUndefined();
    cleanup();
  });

  it('reports a failed initial take and retains live delivery', async () => {
    take.mockRejectedValue(new Error('unavailable'));
    const cleanup = initNoticeListener();
    await flush();
    handler({ id: 'live', text: 'Still delivered', kind: 'info', once: false });
    expect(useToastStore.getState().toasts).toMatchObject([{ message: 'Still delivered', type: 'info' }]);
    cleanup();
  });
});
