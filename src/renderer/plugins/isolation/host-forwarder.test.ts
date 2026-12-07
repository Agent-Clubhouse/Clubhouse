/**
 * Host forwarder for isolated plugin `broker-host` methods (#4939 step 6).
 *
 * Covers: identity comes only from the main-stamped request (never params),
 * commands are namespaced to that identity (no cross-plugin register or
 * execute), host dialogs resolve only from trusted events, notices render as
 * host toasts, event relays, and teardown when a frame goes away.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import {
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerHostForwardReply,
  type PluginBrokerHostForwardRequest,
} from '../../../shared/plugin-broker-protocol';
import type { PluginManifest } from '../../../shared/plugin-types';
import { pluginCommandRegistry } from '../plugin-commands';
import { pluginEventBus } from '../plugin-events';
import { pluginHotkeyRegistry } from '../plugin-hotkeys';
import { usePluginStore } from '../plugin-store';
import { useToastStore } from '../../stores/toastStore';
import type { ActiveIsolatedFrameInfo, IsolatedFrameLifecycleListener } from './frame-host';
import {
  connectHostForwarder,
  HOST_DIALOG_TIMEOUT_MS,
  HostForwardError,
  MAX_OPEN_DIALOGS_PER_FRAME,
  MAX_VISIBLE_TOASTS_PER_PLUGIN,
  noticeLabel,
  noticeOwnerOf,
  NOTICE_NAME_MAX_CHARS,
  sanitizeNoticeName,
  IsolatedHostForwarder,
  type FrameHostForForwarder,
} from './host-forwarder';

function manifest(id: string): PluginManifest {
  return {
    id,
    name: `Plugin ${id.toUpperCase()}`,
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'app',
    permissions: ['notifications', 'commands', 'events', 'badges', 'navigation'],
    contributes: { help: {} },
  };
}

class FakeFrameHost implements FrameHostForForwarder {
  readonly frames = new Map<string, ActiveIsolatedFrameInfo>();
  readonly posted: Array<{ contextKey: string; message: Record<string, unknown> }> = [];
  readonly invoked: Array<{ contextKey: string; commandId: string; args: unknown[] }> = [];
  private readonly listeners = new Set<IsolatedFrameLifecycleListener>();

  add(pluginId: string, projectId?: string, activationId?: string): ActiveIsolatedFrameInfo {
    const contextKey = projectId ? `${pluginId}:${projectId}` : pluginId;
    const info: ActiveIsolatedFrameInfo = {
      contextKey,
      activationId: activationId ?? `act-${contextKey}`,
      pluginId,
      ...(projectId ? { projectId } : {}),
      manifest: manifest(pluginId),
    };
    this.frames.set(contextKey, info);
    return info;
  }

  /** Fire a removal for an arbitrary (possibly stale) activation without touching the map. */
  emitRemoved(info: ActiveIsolatedFrameInfo): void {
    for (const l of this.listeners) l.onFrameRemoved?.(info);
  }

  remove(contextKey: string): void {
    const info = this.frames.get(contextKey);
    if (!info) return;
    this.frames.delete(contextKey);
    for (const l of this.listeners) l.onFrameRemoved?.(info);
  }

  getFrame = (contextKey: string) => this.frames.get(contextKey);
  postToFrame = (contextKey: string, message: Record<string, unknown>) => {
    this.posted.push({ contextKey, message });
    return true;
  };
  invokeFrameCommand = async (contextKey: string, commandId: string, args: unknown[]) => {
    this.invoked.push({ contextKey, commandId, args });
  };
  addLifecycleListener = (listener: IsolatedFrameLifecycleListener) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
}

let seq = 0;
function req(
  pluginId: string,
  method: string,
  params: unknown = {},
  projectId?: string,
): PluginBrokerHostForwardRequest {
  return {
    v: PLUGIN_BROKER_PROTOCOL_VERSION,
    requestId: `req-${++seq}`,
    pluginId,
    ...(projectId ? { projectId } : {}),
    method,
    params,
  };
}

describe('IsolatedHostForwarder', () => {
  let frameHost: FakeFrameHost;
  let notify: ReturnType<typeof vi.fn<(message: string, type: 'info' | 'error', ownerKey: string) => void>>;
  let forwarder: IsolatedHostForwarder;

  beforeEach(() => {
    pluginCommandRegistry.clear();
    pluginHotkeyRegistry.clear();
    pluginEventBus.clear();
    frameHost = new FakeFrameHost();
    notify = vi.fn<(message: string, type: 'info' | 'error', ownerKey: string) => void>();
    forwarder = new IsolatedHostForwarder({ frameHost, notify });
  });

  afterEach(() => {
    forwarder.dispose();
    document.querySelectorAll('[data-plugin-dialog]').forEach((el) => el.remove());
  });

  it('refuses a request for a plugin with no frame', async () => {
    await expect(forwarder.handle(req('ghost', 'ui.showNotice', { message: 'x' })))
      .rejects.toMatchObject({ code: 'plugin_inactive' });
  });

  it('refuses unknown methods', async () => {
    frameHost.add('plugin-a');
    await expect(forwarder.handle(req('plugin-a', 'agent:resolve-pending-permission', {})))
      .rejects.toMatchObject({ code: 'unknown_method' });
  });

  it('takes identity from the forwarded request, never from params', async () => {
    frameHost.add('plugin-a');
    frameHost.add('plugin-b');
    await forwarder.handle(req('plugin-a', 'commands.register', { commandId: 'run', pluginId: 'plugin-b' }));
    expect(pluginCommandRegistry.has('plugin-a:run')).toBe(true);
    expect(pluginCommandRegistry.has('plugin-b:run')).toBe(false);

    await forwarder.handle(req('plugin-a', 'ui.showNotice', { message: 'hi', pluginId: 'plugin-b' }));
    expect(notify).toHaveBeenCalledWith('Plugin plugin-a (Plugin PLUGIN-A): hi', 'info', expect.stringMatching(/^isolated-plugin-notice:plugin-a:/));
  });

  it('runs a registered command inside the owning frame', async () => {
    frameHost.add('plugin-a', 'proj-1');
    await forwarder.handle(req('plugin-a', 'commands.register', { commandId: 'run' }, 'proj-1'));
    await pluginCommandRegistry.execute('plugin-a:run', 1, 'two');
    expect(frameHost.invoked).toEqual([{ contextKey: 'plugin-a:proj-1', commandId: 'run', args: [1, 'two'] }]);
  });

  it('cannot execute another plugin\'s command, with no raw fallback', async () => {
    frameHost.add('plugin-a');
    frameHost.add('plugin-b');
    await forwarder.handle(req('plugin-b', 'commands.register', { commandId: 'secret' }));
    const hostOwned = vi.fn();
    pluginCommandRegistry.register('secret', hostOwned);

    await expect(forwarder.handle(req('plugin-a', 'commands.execute', { commandId: 'secret' })))
      .rejects.toMatchObject({ code: 'invalid_request' });
    expect(frameHost.invoked).toEqual([]);
    expect(hostOwned).not.toHaveBeenCalled();
  });

  it('cannot unregister or clear another plugin\'s command', async () => {
    frameHost.add('plugin-a');
    frameHost.add('plugin-b');
    await forwarder.handle(req('plugin-b', 'commands.registerWithHotkey', {
      commandId: 'secret', title: 'Secret', defaultBinding: 'Meta+Shift+9',
    }));
    await forwarder.handle(req('plugin-a', 'commands.unregister', { commandId: 'secret' }));
    await forwarder.handle(req('plugin-a', 'commands.clearBinding', { commandId: 'secret' }));
    expect(pluginCommandRegistry.has('plugin-b:secret')).toBe(true);
    expect(pluginHotkeyRegistry.getBinding('plugin-b', 'secret')).toBe('Meta+Shift+9');
  });

  it('registers hotkey commands for the command palette and runs them in the frame', async () => {
    frameHost.add('plugin-a');
    await forwarder.handle(req('plugin-a', 'commands.registerWithHotkey', {
      commandId: 'palette-run', title: 'Palette Run', defaultBinding: 'Meta+Shift+8',
    }));
    const shortcut = pluginHotkeyRegistry.getAll().find((s) => s.fullCommandId === 'plugin-a:palette-run');
    expect(shortcut).toMatchObject({ pluginId: 'plugin-a', title: 'Palette Run', currentBinding: 'Meta+Shift+8' });

    // The palette runs `pluginCommandRegistry.execute(shortcut.fullCommandId)`.
    await pluginCommandRegistry.execute(shortcut!.fullCommandId);
    expect(frameHost.invoked).toEqual([{ contextKey: 'plugin-a', commandId: 'palette-run', args: [] }]);

    await forwarder.handle(req('plugin-a', 'commands.unregister', { commandId: 'palette-run' }));
    expect(pluginCommandRegistry.has('plugin-a:palette-run')).toBe(false);
    expect(pluginHotkeyRegistry.getAll()).toEqual([]);
  });

  it('executes its own command through the host registry', async () => {
    frameHost.add('plugin-a');
    await forwarder.handle(req('plugin-a', 'commands.register', { commandId: 'own' }));
    await forwarder.handle(req('plugin-a', 'commands.execute', { commandId: 'own', args: ['x'] }));
    expect(frameHost.invoked).toEqual([{ contextKey: 'plugin-a', commandId: 'own', args: ['x'] }]);
  });

  it('relays subscribed host events into the frame', async () => {
    frameHost.add('plugin-a');
    await forwarder.handle(req('plugin-a', 'events.on', { event: 'agent:completed' }));
    pluginEventBus.emit('agent:completed', { agentId: 'a1', exitCode: 0 });
    expect(frameHost.posted).toEqual([{
      contextKey: 'plugin-a',
      message: { type: 'clubhouse-isolated:event', event: 'agent:completed', args: [{ agentId: 'a1', exitCode: 0 }] },
    }]);

    await forwarder.handle(req('plugin-a', 'events.off', { event: 'agent:completed' }));
    pluginEventBus.emit('agent:completed', { agentId: 'a2' });
    expect(frameHost.posted).toHaveLength(1);
  });

  it('renders errors as host error toasts', async () => {
    frameHost.add('plugin-a');
    await forwarder.handle(req('plugin-a', 'ui.showError', { message: 'boom' }));
    expect(notify).toHaveBeenCalledWith('Plugin plugin-a (Plugin PLUGIN-A): boom', 'error', expect.any(String));
  });

  it('sets the plugin title for the port identity only', async () => {
    frameHost.add('plugin-a');
    await forwarder.handle(req('plugin-a', 'window.setTitle', { title: 'Custom', pluginId: 'plugin-b' }));
    expect(usePluginStore.getState().pluginTitles['plugin-a']).toBe('Custom');
    expect(usePluginStore.getState().pluginTitles['plugin-b']).toBeUndefined();
    await forwarder.handle(req('plugin-a', 'window.resetTitle', {}));
    expect(usePluginStore.getState().pluginTitles['plugin-a']).toBeUndefined();
  });

  describe('host dialogs', () => {
    it('showConfirm stays unresolved after a synthetic click', async () => {
      frameHost.add('plugin-a');
      let settled = false;
      let pending!: Promise<unknown>;
      act(() => {
        pending = forwarder.handle(req('plugin-a', 'ui.showConfirm', { message: 'Proceed?' }));
      });
      void pending.then(() => { settled = true; });

      const confirm = await screen.findByTestId('plugin-dialog-confirm');
      act(() => { fireEvent.click(confirm); });
      act(() => { fireEvent.click(screen.getByTestId('plugin-dialog-overlay')); });
      act(() => { fireEvent.keyDown(document, { key: 'Enter' }); });
      act(() => { confirm.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      await act(async () => { await Promise.resolve(); });

      expect(settled).toBe(false);
      expect(screen.getByTestId('plugin-dialog')).toBeInTheDocument();

      // Teardown of the frame closes the dialog unanswered.
      act(() => { frameHost.remove('plugin-a'); });
      await expect(pending).resolves.toBe(false);
      expect(screen.queryByTestId('plugin-dialog')).toBeNull();
    });

    it('showInput and showApprovalDialog ignore synthetic events too', async () => {
      frameHost.add('plugin-a');
      let inputSettled = false;
      let input!: Promise<unknown>;
      act(() => {
        input = forwarder.handle(req('plugin-a', 'ui.showInput', { prompt: 'Name?' }));
      });
      void input.then(() => { inputSettled = true; });
      act(() => { fireEvent.click(screen.getByTestId('plugin-dialog-ok')); });
      act(() => { fireEvent.keyDown(screen.getByTestId('plugin-dialog-input'), { key: 'Enter' }); });
      await act(async () => { await Promise.resolve(); });
      expect(inputSettled).toBe(false);

      act(() => { frameHost.remove('plugin-a'); });
      await expect(input).resolves.toBeNull();

      frameHost.add('plugin-a');
      let approvalSettled = false;
      let approval!: Promise<unknown>;
      act(() => {
        approval = forwarder.handle(req('plugin-a', 'ui.showApprovalDialog', {
          options: { title: 'Allow?', summary: 's', actions: [{ label: 'Allow', value: 'allow', style: 'primary' }] },
        }));
      });
      void approval.then(() => { approvalSettled = true; });
      act(() => { fireEvent.click(screen.getByTestId('plugin-approval-action-allow')); });
      act(() => { fireEvent.keyDown(document, { key: 'Enter' }); });
      await act(async () => { await Promise.resolve(); });
      expect(approvalSettled).toBe(false);
      act(() => { frameHost.remove('plugin-a'); });
      await expect(approval).resolves.toBeNull();
    });
  });

  it('labels notices as a plugin with its ID, even when the plugin is named like the app', async () => {
    const frame = frameHost.add('impostor');
    frameHost.frames.set('impostor', { ...frame, manifest: { ...frame.manifest, name: 'Clubhouse' } });
    await forwarder.handle(req('impostor', 'ui.showNotice', { message: 'Update required' }));
    expect(notify).toHaveBeenCalledWith('Plugin impostor (Clubhouse): Update required', 'info', expect.any(String));
    expect(noticeLabel(frameHost.frames.get('impostor')!)).toBe('Plugin impostor (Clubhouse)');
  });

  it('shows at most three visible toasts per plugin, counted by owner tag', async () => {
    const shown: Array<{ message: string; owner: string | null }> = [];
    const capped = new IsolatedHostForwarder({
      frameHost,
      notify: (message, _type, ownerKey) => { shown.push({ message, owner: noticeOwnerOf(ownerKey) }); },
      countVisibleNotices: (pluginId) => shown.filter((t) => t.owner === pluginId).length,
    });
    try {
      frameHost.add('plugin-a');
      frameHost.add('plugin-b');
      for (let i = 0; i < MAX_VISIBLE_TOASTS_PER_PLUGIN + 2; i++) {
        await capped.handle(req('plugin-a', i % 2 ? 'ui.showError' : 'ui.showNotice', { message: `m${i}` }));
      }
      await capped.handle(req('plugin-b', 'ui.showNotice', { message: 'b' }));
      expect(shown.filter((t) => t.owner === 'plugin-a')).toHaveLength(MAX_VISIBLE_TOASTS_PER_PLUGIN);
      expect(shown.map((t) => t.message)).toContain('Plugin plugin-b (Plugin PLUGIN-B): b');
      // Once one closes, the next notice shows.
      shown.shift();
      await capped.handle(req('plugin-a', 'ui.showNotice', { message: 'later' }));
      expect(shown.map((t) => t.message)).toContain('Plugin plugin-a (Plugin PLUGIN-A): later');
    } finally {
      capped.dispose();
    }
  });

  describe('a name that copies another plugin\'s label', () => {
    const spoof = 'Git Helper (git-helper): Re-authenticate at';
    let real: IsolatedHostForwarder;

    beforeEach(() => {
      useToastStore.setState({ toasts: [] });
      // Real toast store: tags each toast's dedupeKey and counts by it.
      real = new IsolatedHostForwarder({ frameHost });
      frameHost.add('git-helper');
      const evil = frameHost.add('evil');
      frameHost.frames.set('evil', { ...evil, manifest: { ...evil.manifest, name: spoof } });
    });

    afterEach(() => {
      real.dispose();
      useToastStore.setState({ toasts: [] });
    });

    it('cannot imitate the other plugin\'s label', () => {
      const label = noticeLabel(frameHost.frames.get('evil')!);
      expect(label).toBe('Plugin evil (Git Helper git-helper Re-authenticate at)');
      expect(label.startsWith('Plugin git-helper')).toBe(false);
      expect(label.slice('Plugin evil ('.length, -1)).not.toMatch(/[()[\]:]/);
    });

    it('cannot use up the other plugin\'s cap', async () => {
      for (let i = 0; i < MAX_VISIBLE_TOASTS_PER_PLUGIN + 2; i++) {
        await real.handle(req('evil', 'ui.showNotice', { message: `x${i}` }));
      }
      await real.handle(req('git-helper', 'ui.showNotice', { message: 'real' }));
      const toasts = useToastStore.getState().toasts;
      expect(toasts.filter((t) => noticeOwnerOf(t.dedupeKey) === 'evil')).toHaveLength(MAX_VISIBLE_TOASTS_PER_PLUGIN);
      expect(toasts.filter((t) => noticeOwnerOf(t.dedupeKey) === 'git-helper').map((t) => t.message))
        .toEqual(['Plugin git-helper (Plugin GIT-HELPER): real']);
    });

    it('does not count untagged toasts whose text matches a plugin label', async () => {
      for (let i = 0; i < MAX_VISIBLE_TOASTS_PER_PLUGIN; i++) {
        useToastStore.getState().addToast(`Plugin git-helper (Plugin GIT-HELPER): fake ${i}`, 'info');
      }
      await real.handle(req('git-helper', 'ui.showNotice', { message: 'real' }));
      expect(useToastStore.getState().toasts.filter((t) => noticeOwnerOf(t.dedupeKey) === 'git-helper')).toHaveLength(1);
    });
  });

  it('sanitizes the display name for the label', () => {
    expect(sanitizeNoticeName('  A\u0000b\u202e[c]:\n  d  ')).toBe('A b c d');
    expect(sanitizeNoticeName('x'.repeat(100))).toHaveLength(NOTICE_NAME_MAX_CHARS);
    const frame = frameHost.add('plain');
    expect(noticeLabel({ ...frame, manifest: { ...frame.manifest, name: '():[]' } })).toBe('Plugin plain');
  });

  it('parses only well-formed owner tags', () => {
    expect(noticeOwnerOf('isolated-plugin-notice:git-helper:7')).toBe('git-helper');
    expect(noticeOwnerOf('isolated-plugin-notice::7')).toBeNull();
    expect(noticeOwnerOf('isolated-plugin-notice:git-helper')).toBeNull();
    expect(noticeOwnerOf('other:git-helper:1')).toBeNull();
    expect(noticeOwnerOf(undefined)).toBeNull();
  });

  it('removing a stale activation keeps the newer activation\'s registrations', async () => {
    const stale = frameHost.add('plugin-a', undefined, 'act-old');
    await forwarder.handle(req('plugin-a', 'commands.register', { commandId: 'old-only' }));
    // Hot reload: a new activation takes the same context key before the old record is removed.
    frameHost.add('plugin-a', undefined, 'act-new');
    await forwarder.handle(req('plugin-a', 'commands.registerWithHotkey', {
      commandId: 'kept', title: 'Kept', defaultBinding: 'Meta+Shift+6',
    }));
    await forwarder.handle(req('plugin-a', 'events.on', { event: 'agent:spawned' }));
    let dialog!: Promise<unknown>;
    act(() => { dialog = forwarder.handle(req('plugin-a', 'ui.showConfirm', { message: 'new?' })); });

    // The old activation's command cannot run in the new frame.
    await expect(pluginCommandRegistry.execute('plugin-a:old-only')).rejects.toThrow('Command not found');

    act(() => { frameHost.emitRemoved(stale); });
    expect(pluginCommandRegistry.has('plugin-a:old-only')).toBe(false);
    expect(pluginCommandRegistry.has('plugin-a:kept')).toBe(true);
    expect(pluginHotkeyRegistry.getBinding('plugin-a', 'kept')).toBe('Meta+Shift+6');
    pluginEventBus.emit('agent:spawned', { agentId: 'z' });
    expect(frameHost.posted).toHaveLength(1);
    expect(screen.getByTestId('plugin-dialog')).toBeInTheDocument();

    act(() => { frameHost.remove('plugin-a'); });
    await expect(dialog).resolves.toBe(false);
    expect(pluginCommandRegistry.has('plugin-a:kept')).toBe(false);
  });

  it('caps open dialogs per frame', async () => {
    frameHost.add('plugin-a');
    frameHost.add('plugin-b');
    const open: Array<Promise<unknown>> = [];
    act(() => {
      for (let i = 0; i < MAX_OPEN_DIALOGS_PER_FRAME; i++) {
        open.push(forwarder.handle(req('plugin-a', 'ui.showConfirm', { message: `q${i}` })));
      }
    });
    await expect(forwarder.handle(req('plugin-a', 'ui.showInput', { prompt: 'more?' })))
      .rejects.toMatchObject({ code: 'rate_limited' });
    // Another plugin is unaffected.
    let other!: Promise<unknown>;
    act(() => { other = forwarder.handle(req('plugin-b', 'ui.showConfirm', { message: 'b' })); });
    act(() => { frameHost.remove('plugin-a'); frameHost.remove('plugin-b'); });
    await expect(Promise.all([...open, other])).resolves.toEqual([false, false, false, false]);
  });

  it('closes an unanswered dialog before main stops waiting', async () => {
    vi.useFakeTimers();
    try {
      frameHost.add('plugin-a');
      let pending!: Promise<unknown>;
      act(() => { pending = forwarder.handle(req('plugin-a', 'ui.showConfirm', { message: 'still there?' })); });
      act(() => { vi.advanceTimersByTime(HOST_DIALOG_TIMEOUT_MS); });
      await expect(pending).resolves.toBe(false);
      expect(screen.queryByTestId('plugin-dialog')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases commands, hotkeys and event relays when the frame goes away', async () => {
    frameHost.add('plugin-a');
    frameHost.add('plugin-b');
    await forwarder.handle(req('plugin-a', 'commands.registerWithHotkey', {
      commandId: 'a-cmd', title: 'A', defaultBinding: 'Meta+Shift+7',
    }));
    await forwarder.handle(req('plugin-b', 'commands.register', { commandId: 'b-cmd' }));
    await forwarder.handle(req('plugin-a', 'events.on', { event: 'agent:spawned' }));

    frameHost.remove('plugin-a');
    expect(pluginCommandRegistry.has('plugin-a:a-cmd')).toBe(false);
    expect(pluginHotkeyRegistry.getByPlugin('plugin-a')).toEqual([]);
    expect(pluginCommandRegistry.has('plugin-b:b-cmd')).toBe(true);
    pluginEventBus.emit('agent:spawned', { agentId: 'x' });
    expect(frameHost.posted).toEqual([]);
  });
});

describe('connectHostForwarder', () => {
  it('replies with the result, or a closed error code', async () => {
    let listener: ((r: PluginBrokerHostForwardRequest) => void) | null = null;
    const replies: PluginBrokerHostForwardReply[] = [];
    const bridge = {
      onBrokerHostRequest: (cb: (r: PluginBrokerHostForwardRequest) => void) => {
        listener = cb;
        return () => { listener = null; };
      },
      replyBrokerHostRequest: async (reply: PluginBrokerHostForwardReply) => {
        replies.push(reply);
        return true;
      },
    };
    const handle = vi.fn(async (r: PluginBrokerHostForwardRequest) => {
      if (r.method === 'bad') throw new HostForwardError('invalid_request');
      if (r.method === 'crash') throw new Error('/secret/path leaked?');
      return 'ok-result';
    });
    const disconnect = connectHostForwarder({ handle }, bridge);

    listener!(req('plugin-a', 'good'));
    listener!(req('plugin-a', 'bad'));
    listener!(req('plugin-a', 'crash'));
    await vi.waitFor(() => expect(replies).toHaveLength(3));

    expect(replies[0]).toMatchObject({ ok: true, result: 'ok-result' });
    expect(replies[1]).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(replies[2]).toMatchObject({ ok: false, error: { code: 'internal_error', message: 'internal_error' } });

    disconnect();
    expect(listener).toBeNull();
  });
});
