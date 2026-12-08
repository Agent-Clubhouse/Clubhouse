import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DispatcherState } from '../../shared/dispatcher-types';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listener: null as ((s: DispatcherState) => void) | null,
}));

vi.mock('electron', () => ({
  // No saved files: the lead and its outbox read as empty.
  app: { getPath: () => 'no-such-user-data' },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn((ch: string, fn: (...args: unknown[]) => unknown) => { h.handlers.set(ch, fn); }) },
}));

const ON = { enabled: true, flagOn: true, agentId: 'disp', path: 'dispatcher-folder', config: null, behavior: { level: 'standard', provider: 'claude-code', auto: { ready: true } } } as unknown as DispatcherState;
vi.mock('../services/dispatcher/dispatcher-service', () => ({
  getDispatcherState: vi.fn(() => ON),
  setDispatcherEnabled: vi.fn(async (on: boolean) => ({ ...ON, enabled: on })),
  setDispatcherBehavior: vi.fn(async (level: string) => ({ ...ON, behavior: { ...ON.behavior, level } })),
  setDispatcherModels: vi.fn(async () => ON),
  setDispatcherPersonality: vi.fn(async (personality: unknown) => ({ ...ON, personality })),
  setDispatcherSetupStatus: vi.fn(async (status: string) => ({ ...ON, setup: { status, upgrade: false } })),
  completeDispatcherSetup: vi.fn(async () => ({ ...ON, setup: { status: 'done', upgrade: false } })),
  onDispatcherChanged: vi.fn((l: (s: DispatcherState) => void) => { h.listener = l; return () => {}; }),
  initDispatcher: vi.fn(async () => undefined),
  wakeDispatcherController: vi.fn(async () => undefined),
}));
vi.mock('../services/dispatcher/dispatcher-clear-chat', () => ({ clearDispatcherChat: vi.fn(async () => ({ cleared: 'now' })) }));
vi.mock('../services/dispatcher/dispatcher-news', () => ({ installGroupChat: vi.fn() }));
vi.mock('../services/dispatcher/dispatcher-forget', () => ({ forgetEverything: vi.fn(async () => ({ removed: 1, heldNews: 2 })) }));
vi.mock('../services/dispatcher/dispatcher-connected-agents', () => ({ listConnectableAgents: vi.fn(async () => [{ agentId: 'a1', connected: true }]) }));
vi.mock('../services/dispatcher/dispatcher-setup', () => ({
  tryDispatcherPersonality: vi.fn(async () => ({ ok: true, text: 'Hello.' })),
  checkDispatcherBehavior: vi.fn(async () => ({ ready: true })),
}));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('./mcp-binding-handlers', () => ({ restorePersistedBindings: vi.fn(async () => {}) }));

import { IPC } from '../../shared/ipc-channels';
import * as dispatcher from '../services/dispatcher/dispatcher-service';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { restorePersistedBindings } from './mcp-binding-handlers';
import { clearDispatcherChat } from '../services/dispatcher/dispatcher-clear-chat';
import { installGroupChat } from '../services/dispatcher/dispatcher-news';
import { forgetEverything } from '../services/dispatcher/dispatcher-forget';
import { registerDispatcherHandlers, _resetDispatcherHandlersForTesting } from './dispatcher-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import { checkDispatcherBehavior, tryDispatcherPersonality } from '../services/dispatcher/dispatcher-setup';
import { AGENT_CARDS_UNAVAILABLE, setAgentCardSource } from '../services/dispatcher/dispatcher-agent-card-source';

beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  setAgentCardSource(null);
  h.handlers.clear();
  _resetDispatcherHandlersForTesting();
  registerDispatcherHandlers();
  for (const [ch, fn] of h.handlers.entries()) h.handlers.set(ch, wrapTestHostHandler(fn));
});

describe('dispatcher handlers', () => {
  it('starts the service once and answers get', async () => {
    expect(dispatcher.initDispatcher).toHaveBeenCalledTimes(1);
    expect(await h.handlers.get(IPC.DISPATCHER.GET)!({})).toEqual(ON);
  });

  it('opening its chat wakes the controller through the main-owned path (#3465)', async () => {
    await h.handlers.get(IPC.DISPATCHER.WAKE)!({});
    expect(dispatcher.wakeDispatcherController).toHaveBeenCalledTimes(1);
  });

  it('makes its chat a group chat, and clears the chat on request (#3043)', async () => {
    expect(installGroupChat).toHaveBeenCalledTimes(1);
    expect(await h.handlers.get(IPC.DISPATCHER.CLEAR_CHAT)!({})).toEqual({ cleared: 'now' });
    expect(clearDispatcherChat).toHaveBeenCalledTimes(1);
  });

  it('Settings > Dispatcher: Forget everything and the agents it can reach (#3046)', async () => {
    expect(await h.handlers.get(IPC.DISPATCHER.FORGET_EVERYTHING)!({})).toEqual({ removed: 1, heldNews: 2 });
    expect(forgetEverything).toHaveBeenCalledTimes(1);
    expect(clearDispatcherChat).not.toHaveBeenCalled();
    expect(await h.handlers.get(IPC.DISPATCHER.LIST_CONNECTABLE_AGENTS)!({})).toEqual([{ agentId: 'a1', connected: true }]);
  });

  it('setEnabled takes a boolean only', async () => {
    expect(await h.handlers.get(IPC.DISPATCHER.SET_ENABLED)!({}, false)).toEqual({ ...ON, enabled: false });
    expect(dispatcher.setDispatcherEnabled).toHaveBeenCalledWith(false);
    await expect(Promise.resolve().then(() => h.handlers.get(IPC.DISPATCHER.SET_ENABLED)!({}, 'yes'))).rejects.toThrow();
  });

  it('setBehavior takes a level only (#3045)', async () => {
    const state = await h.handlers.get(IPC.DISPATCHER.SET_BEHAVIOR)!({}, 'thorough') as DispatcherState;
    expect(state.behavior.level).toBe('thorough');
    expect(dispatcher.setDispatcherBehavior).toHaveBeenCalledWith('thorough');
    await expect(Promise.resolve().then(() => h.handlers.get(IPC.DISPATCHER.SET_BEHAVIOR)!({}, 'extreme'))).rejects.toThrow(/Unknown Behavior/);
    await expect(Promise.resolve().then(() => h.handlers.get(IPC.DISPATCHER.SET_BEHAVIOR)!({}, 2))).rejects.toThrow();
    expect(dispatcher.setDispatcherBehavior).toHaveBeenCalledTimes(1);
  });

  it('setModels passes an object to main, which checks it (#3191)', async () => {
    expect(await h.handlers.get(IPC.DISPATCHER.SET_MODELS)!({}, { role: 'chat', model: 'opus' })).toEqual(ON);
    expect(dispatcher.setDispatcherModels).toHaveBeenCalledWith({ role: 'chat', model: 'opus' });
    await expect(Promise.resolve().then(() => h.handlers.get(IPC.DISPATCHER.SET_MODELS)!({}, 'on'))).rejects.toThrow();
    expect(dispatcher.setDispatcherModels).toHaveBeenCalledTimes(1);
  });

  it('a Behavior change alone doesn\'t rebuild its wires', () => {
    h.listener!(ON);
    h.listener!({ ...ON, behavior: { ...ON.behavior, level: 'light' } });
    expect(broadcastToAllWindows).toHaveBeenCalledTimes(2);
    expect(restorePersistedBindings).toHaveBeenCalledTimes(1);
  });

  it('a controller recovery status transition broadcasts without rebuilding bindings (#5187)', () => {
    h.listener!(ON);
    h.listener!({
      ...ON,
      controllerRecovery: { version: 1, phase: 'pending', reason: 'unsafe_pending_approvals', updatedAt: 1_700_000_000_000 },
    });
    h.listener!({
      ...ON,
      controllerRecovery: { version: 1, phase: 'recovering', reason: 'repeated_failures', updatedAt: 1_700_000_001_000 },
    });
    h.listener!({
      ...ON,
      controllerRecovery: { version: 1, phase: 'failed', reason: 'unsafe_no_durable_fence', updatedAt: 1_700_000_002_000 },
    });
    expect(broadcastToAllWindows).toHaveBeenCalledTimes(4);
    expect(restorePersistedBindings).toHaveBeenCalledTimes(1);
  });

  it('broadcasts changes and rebuilds its wires only while enabled', () => {
    h.listener!(ON);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.DISPATCHER.CHANGED, ON);
    expect(restorePersistedBindings).toHaveBeenCalledTimes(1);
    h.listener!({ ...ON, enabled: false });
    expect(restorePersistedBindings).toHaveBeenCalledTimes(1);
  });

  it('reads an agent\'s card: null with no card service, else what the service says (#3049)', async () => {
    const get = h.handlers.get(IPC.DISPATCHER.GET_AGENT_CARD)!;
    expect(await get({}, 'lead')).toBeNull();
    const status = vi.fn(async () => ({ state: 'ready' as const, card: { owns: 'web' } }));
    setAgentCardSource({ status, saveUserCard: vi.fn() });
    expect(await get({}, 'lead')).toEqual({ state: 'ready', card: { owns: 'web' } });
    expect(status).toHaveBeenCalledWith('lead');
    await expect(Promise.resolve().then(() => get({}, 42))).rejects.toThrow();
  });

  it('saves the user\'s edit cleaned to one line per field, and tells every window (#3049)', async () => {
    const save = h.handlers.get(IPC.DISPATCHER.SAVE_AGENT_CARD)!;
    await expect(save({}, 'lead', { owns: 'x' })).rejects.toThrow(AGENT_CARDS_UNAVAILABLE);
    const saveUserCard = vi.fn(async () => ({ state: 'ready' as const, card: { owns: 'web app' } }));
    setAgentCardSource({ status: vi.fn(), saveUserCard });
    const view = await save({}, 'lead', { owns: '  web\n app ', contactWhen: 'releases', extra: 'dropped' });
    expect(view).toEqual({ state: 'ready', card: { owns: 'web app' } });
    expect(saveUserCard).toHaveBeenCalledWith('lead', { owns: 'web app', contactWhen: 'releases' });
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.DISPATCHER.AGENT_CARD_CHANGED, 'lead');
    await expect(Promise.resolve().then(() => save({}, 'lead', 'text'))).rejects.toThrow();
  });

  describe('personality and setup (#3047)', () => {
    const call = (channel: string, ...args: unknown[]) => Promise.resolve().then(() => h.handlers.get(channel)!({}, ...args));

    it('saves a personality', async () => {
      await call(IPC.DISPATCHER.SET_PERSONALITY, { preset: 'friendly', text: 'Hi' });
      expect(dispatcher.setDispatcherPersonality).toHaveBeenCalledWith({ preset: 'friendly', text: 'Hi' });
      await expect(call(IPC.DISPATCHER.SET_PERSONALITY, 'friendly')).rejects.toThrow();
    });

    it('finishes setup with what it sent, cleaned, and refuses an unusable one', async () => {
      await call(IPC.DISPATCHER.COMPLETE_SETUP, { name: ' Rosie ', color: 'rose', provider: 'codex-cli', behavior: 'light', personality: { preset: 'concise', text: 'Short.' } });
      expect(dispatcher.completeDispatcherSetup).toHaveBeenCalledWith({ name: 'Rosie', color: 'rose', provider: 'codex-cli', behavior: 'light', personality: { preset: 'concise', text: 'Short.' } });
      await expect(call(IPC.DISPATCHER.COMPLETE_SETUP, { name: '', color: 'rose', provider: 'x', behavior: 'light' })).rejects.toThrow('Give it a name.');
      expect(dispatcher.completeDispatcherSetup).toHaveBeenCalledTimes(1);
    });

    it('dismisses only a notice named as it was shown (#5064)', async () => {
      const dismiss = (...args: unknown[]) => call(IPC.DISPATCHER.DISMISS_LEAD_NOTICE, ...args);
      const outbox = { category: 'uncertain', ids: ['m1'], expired: 0 };
      for (const bad of [undefined, null, {}, [], 'all', { other: 1 }, { localNews: -1 }, { localNews: '1' },
        { outbox: { ...outbox, category: 'all' } }, { outbox: { ...outbox, ids: 'm1' } }, { outbox: { ...outbox, ids: [''] } },
        { outbox: { ...outbox, ids: Array(22).fill('m') } }, { outbox: { ...outbox, expired: 0.5 } }, { outbox: { ...outbox, text: 'x' } }]) {
        await expect(Promise.resolve().then(() => dismiss(bad))).rejects.toThrow('must be the notice that was shown');
      }
      // Nothing here matches, so it changes nothing and sends the window what is here.
      await expect(dismiss({ outbox, localNews: 1 })).resolves.toMatchObject({ outbox: { failed: null } });
      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.DISPATCHER.LEAD_CHANGED, expect.anything());
    });

    it('takes later or done for the setup status, never pending', async () => {
      await call(IPC.DISPATCHER.SET_SETUP_STATUS, 'later');
      expect(dispatcher.setDispatcherSetupStatus).toHaveBeenCalledWith('later');
      await expect(call(IPC.DISPATCHER.SET_SETUP_STATUS, 'pending')).rejects.toThrow(/Unknown setup status/);
      expect(dispatcher.setDispatcherSetupStatus).toHaveBeenCalledTimes(1);
    });

    it('runs Try it out and checks Behavior for an unsaved provider', async () => {
      expect(await call(IPC.DISPATCHER.TRY_PERSONALITY, { name: 'Rosie', provider: 'claude-code', behavior: 'standard', personality: { preset: 'concise', text: 'Short.' } }))
        .toEqual({ ok: true, text: 'Hello.' });
      expect(tryDispatcherPersonality).toHaveBeenCalledWith({ name: 'Rosie', provider: 'claude-code', behavior: 'standard', personality: { preset: 'concise', text: 'Short.' } });
      expect(await call(IPC.DISPATCHER.CHECK_BEHAVIOR, 'codex-cli', 'thorough')).toEqual({ ready: true });
      expect(checkDispatcherBehavior).toHaveBeenCalledWith('codex-cli', 'thorough');
      await expect(call(IPC.DISPATCHER.CHECK_BEHAVIOR, 'codex-cli', 'max')).rejects.toThrow(/Unknown Behavior/);
    });
  });
});
