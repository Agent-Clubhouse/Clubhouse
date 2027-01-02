import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelBrowserState } from '../../shared/panel-browser';
import type { PersistedBindingSource } from './persisted-bindings';
import {
  _resetPanelBrowserTargetsForTesting, listPanelBrowserState, onPanelBrowserStateChanged,
  registerPanelBrowserTab, setPanelBrowserTakeOver, startPanelBrowserTargets, unregisterPanelBrowserTab,
} from './panel-browser-targets';

const host = vi.hoisted(() => ({
  fromId: vi.fn<(id: number) => EventEmitter>(),
  bind: vi.fn(), unbind: vi.fn(), register: vi.fn(), unregister: vi.fn(), takeover: vi.fn(),
  source: vi.fn<(source: PersistedBindingSource) => () => void>(),
  activity: vi.fn<typeof import('./clubhouse-mcp/tools/browser-tools').onBrowserActivity>(),
  auth: vi.fn<(listener: (id: string) => void) => () => void>(),
  getAgent: vi.fn(), stopSource: vi.fn(), stopActivity: vi.fn(), stopAuth: vi.fn(),
}));
vi.mock('electron', () => ({ webContents: { fromId: host.fromId } }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { bind: host.bind, unbind: host.unbind } }));
vi.mock('./clubhouse-mcp/tools/browser-tools', () => ({
  registerOwnedPanelWebview: host.register, unregisterOwnedPanelWebview: host.unregister,
  setBrowserTakenOver: host.takeover, onBrowserActivity: host.activity,
}));
vi.mock('./persisted-bindings', () => ({ registerPersistedBindingSource: host.source }));
vi.mock('./agent-registry', () => ({ agentRegistry: { onAuthChange: host.auth, get: host.getAgent } }));

const tab = { agentId: 'alice', tabId: 'docs', webContentsId: 1 };
const id = 'panel-browser:alice:docs';
const guests = new Map<number, EventEmitter>();

beforeEach(() => {
  host.register.mockReturnValue(true);
  host.source.mockReturnValue(host.stopSource);
  host.activity.mockReturnValue(host.stopActivity);
  host.auth.mockReturnValue(host.stopAuth);
  host.fromId.mockImplementation(key => {
    if (!guests.has(key)) guests.set(key, new EventEmitter());
    return guests.get(key)!;
  });
  startPanelBrowserTargets();
});
afterEach(() => {
  _resetPanelBrowserTargetsForTesting();
  guests.clear();
  vi.useRealTimers();
});

describe('panel Browser tabs', () => {
  it('binds a guest and publishes detached state snapshots until unsubscribed', () => {
    const changed = vi.fn<(states: PanelBrowserState[]) => void>();
    const stop = onPanelBrowserStateChanged(changed);
    const state = registerPanelBrowserTab(tab);
    expect(state).toEqual({
      agentId: 'alice', tabId: 'docs', targetId: id, label: 'Browser', driving: false, takenOver: false, lastActionAt: 0,
    });
    expect(host.register).toHaveBeenCalledWith(id, 1);
    expect(host.bind).toHaveBeenCalledWith('alice', { targetId: id, targetKind: 'browser', label: 'Browser' });
    expect(changed).toHaveBeenCalledWith([state]);
    state.label = 'edited';
    changed.mock.calls[0][0][0].label = 'listener edit';
    expect(listPanelBrowserState()[0].label).toBe('Browser');
    stop();
    unregisterPanelBrowserTab('alice', 'docs');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it.each([
    { webContentsId: 0 }, { webContentsId: 1.5 }, { label: 'x'.repeat(257) }, { label: 42 as unknown as string },
  ])('rejects invalid registration %# without evicting the current guest', invalid => {
    const current = registerPanelBrowserTab(tab);
    expect(() => registerPanelBrowserTab({ ...tab, ...invalid })).toThrow('Invalid panel Browser registration');
    expect(host.register).toHaveBeenCalledTimes(1);
    expect(listPanelBrowserState()).toEqual([current]);
  });

  it('allows the same guest to refresh its label, including the empty and maximum lengths', () => {
    const label = 'x'.repeat(256);
    expect(registerPanelBrowserTab({ ...tab, label }).label).toBe(label);
    expect(registerPanelBrowserTab({ ...tab, label: '' }).label).toBe('');
    expect(guests.get(1)!.listenerCount('destroyed')).toBe(1);
  });

  it('refuses a second owner and preserves the existing tab', () => {
    const state = registerPanelBrowserTab(tab);
    expect(() => registerPanelBrowserTab({ ...tab, agentId: 'bob' })).toThrow('already belongs');
    expect(listPanelBrowserState()).toEqual([state]);
    expect(host.register).toHaveBeenCalledTimes(1);
  });

  it('drops the old binding if the replacement guest is refused', () => {
    registerPanelBrowserTab(tab);
    host.register.mockReturnValue(false);
    expect(() => registerPanelBrowserTab({ ...tab, webContentsId: 2 })).toThrow('registration refused');
    expect(host.bind).toHaveBeenCalledTimes(1);
    expect(host.unbind).toHaveBeenCalledWith('alice', id);
    expect(listPanelBrowserState()).toEqual([]);
  });

  it('retires the old guest and removes the replacement when it is destroyed', () => {
    const changed = vi.fn();
    onPanelBrowserStateChanged(changed);
    registerPanelBrowserTab(tab);
    const replacement = registerPanelBrowserTab({ ...tab, webContentsId: 2 });
    guests.get(1)!.emit('destroyed');
    expect(listPanelBrowserState()).toEqual([replacement]);
    guests.get(2)!.emit('destroyed');
    expect(host.unregister).toHaveBeenCalledWith(id);
    expect(host.unbind).toHaveBeenCalledWith('alice', id);
    expect(changed).toHaveBeenLastCalledWith([]);
    expect(listPanelBrowserState()).toEqual([]);
  });

  it('collects current bindings and prunes only agents that have left', async () => {
    startPanelBrowserTargets();
    expect(host.source).toHaveBeenCalledTimes(1);
    const source = host.source.mock.calls[0][0];
    expect(source).toMatchObject({ id: 'panel-browser', prune: true, readOnlyCollect: true });
    registerPanelBrowserTab(tab);
    const other = registerPanelBrowserTab({ ...tab, agentId: 'bob', webContentsId: 2, label: 'News' });
    const auth = host.auth.mock.calls[0][0];
    // An unrelated registry ID need not be valid as a panel target.
    auth('other.agent');
    host.getAgent.mockReturnValueOnce({});
    auth('alice');
    expect(listPanelBrowserState()).toHaveLength(2);
    auth('alice');
    expect(listPanelBrowserState()).toEqual([other]);
    expect(await source.collect()).toEqual([
      { agentId: 'bob', targetId: other.targetId, targetKind: 'browser', label: 'News' },
    ]);
  });

  it('tracks overlapping actions until the last one ends without moving the start timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100);
    registerPanelBrowserTab(tab);
    const activity = host.activity.mock.calls[0][0];
    const first = Symbol(), second = Symbol();
    const changed = vi.fn();
    onPanelBrowserStateChanged(changed);
    activity('other-widget', true, Symbol());
    expect(changed).not.toHaveBeenCalled();
    activity(id, true, first);
    expect(changed).toHaveBeenLastCalledWith([expect.objectContaining({ driving: true, lastActionAt: 100 })]);
    vi.setSystemTime(200);
    activity(id, true, second);
    vi.setSystemTime(300);
    activity(id, false, first);
    expect(listPanelBrowserState()[0]).toMatchObject({ driving: true, lastActionAt: 200 });
    activity(id, false, second);
    expect(listPanelBrowserState()[0].driving).toBe(false);
  });

  it('interrupts active work, masks late activity and resumes only fresh work after handback', () => {
    registerPanelBrowserTab(tab);
    const activity = host.activity.mock.calls[0][0];
    const interrupted = Symbol(), late = Symbol(), fresh = Symbol();
    activity(id, true, interrupted);
    const changed = vi.fn();
    onPanelBrowserStateChanged(changed);
    setPanelBrowserTakeOver('alice', 'docs', true);
    expect(host.takeover).toHaveBeenCalledWith(id, true);
    expect(changed).toHaveBeenCalledWith([expect.objectContaining({ driving: false, takenOver: true })]);
    activity(id, true, late);
    expect(listPanelBrowserState()[0].driving).toBe(false);
    activity(id, false, late);
    setPanelBrowserTakeOver('alice', 'docs', false);
    expect(host.takeover).toHaveBeenLastCalledWith(id, false);
    activity(id, true, fresh);
    setPanelBrowserTakeOver('alice', 'docs', false);
    expect(listPanelBrowserState()[0]).toMatchObject({ driving: true, takenOver: false });
    activity(id, false, fresh);
    expect(listPanelBrowserState()[0].driving).toBe(false);
  });

  it('rejects invalid takeover flags and missing tabs before changing browser control', () => {
    expect(() => setPanelBrowserTakeOver('alice', 'docs', 'false' as unknown as boolean)).toThrow('Invalid take-over state');
    expect(() => setPanelBrowserTakeOver('alice', 'docs', true)).toThrow('tab not found');
    expect(host.takeover).not.toHaveBeenCalled();
  });

  it('disposes tabs and all subscriptions silently on reset and allows a fresh start', () => {
    registerPanelBrowserTab(tab);
    const changed = vi.fn();
    onPanelBrowserStateChanged(changed);
    _resetPanelBrowserTargetsForTesting();
    expect(changed).not.toHaveBeenCalled();
    expect(listPanelBrowserState()).toEqual([]);
    expect(guests.get(1)!.listenerCount('destroyed')).toBe(0);
    for (const stop of [host.stopActivity, host.stopAuth, host.stopSource]) expect(stop).toHaveBeenCalledTimes(1);
    startPanelBrowserTargets();
    expect(host.activity).toHaveBeenCalledTimes(2);
  });

  it('isolates throwing state-change listeners so remaining listeners and callers proceed', () => {
    const surviving = vi.fn();
    onPanelBrowserStateChanged(() => { throw new Error('broken panel listener'); });
    onPanelBrowserStateChanged(surviving);
    const state = registerPanelBrowserTab(tab);
    expect(surviving).toHaveBeenCalledExactlyOnceWith([state]);
    expect(() => setPanelBrowserTakeOver('alice', 'docs', true)).not.toThrow();
    expect(surviving).toHaveBeenCalledTimes(2);
  });
});
