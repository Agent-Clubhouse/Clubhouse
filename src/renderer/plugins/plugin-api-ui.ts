import { useChromeStore } from '../chrome/chromeStore';
import React from 'react';
import { showInputDialog, showConfirmDialog, showApprovalDialog } from './PluginDialog';
import type {
  ApprovalDialogOptions,
  ConfirmDialogOptions,
  PluginContext,
  PluginManifest,
  UIAPI,
  CommandsAPI,
  EventsAPI,
  NavigationAPI,
  WidgetsAPI,
  Disposable,
} from '../../shared/plugin-types';
import { pluginEventBus } from './plugin-events';
import { pluginCommandRegistry } from './plugin-commands';
import { pluginHotkeyRegistry } from './plugin-hotkeys';
import { hasContextEnded, NOTHING_TO_DISPOSE } from './plugin-api-shared';
import { useAgentStore } from '../stores/agentStore';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useToastStore } from '../stores/toastStore';
import { useUIStore } from '../stores/uiStore';
import { EmptyState } from '../components/EmptyState';
import { isDispatcherAgent } from '../features/dispatcher/dispatcherStore';
import { closeDispatcher, openDispatcher } from '../features/dispatcher/dispatcherNav';

/** Plugin input is untrusted: keep only well-typed fields, and a short single-line label. */
function confirmOptions(options: unknown): ConfirmDialogOptions | undefined {
  if (!options || typeof options !== 'object') return undefined;
  const { destructive, confirmLabel } = options as Record<string, unknown>;
  const label = typeof confirmLabel === 'string' ? confirmLabel.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
  return {
    ...(typeof destructive === 'boolean' && { destructive }),
    ...(label && { confirmLabel: label }),
  };
}

const MAX_TOAST_LABEL_LENGTH = 60;
const MAX_TOAST_MESSAGE_LENGTH = 500;
const INVISIBLE_OR_LONE_SURROGATE_RE = /\p{Cs}|\p{Bidi_Control}|\p{Cf}|\u{180E}/gu;
const CONTROL_OR_SPACE_RE = /[\p{Cc}\p{Zl}\p{Zp}\s]+/gu;

/** Plugin input is untrusted: accept strings only, drop invisible/unpaired chars, collapse whitespace, and bound length. */
function normalizeToastText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const normalized = value
    // Strip unpaired surrogates, BiDi controls, and invisible format characters before collapsing whitespace
    // so mid-word \uFEFF is removed without inserting a space and invisible-only strings become ''.
    .replace(INVISIBLE_OR_LONE_SURROGATE_RE, '')
    .replace(CONTROL_OR_SPACE_RE, ' ')
    .trim();
  if (normalized.length <= maxLength) return normalized;
  // Never cut between a UTF-16 surrogate pair.
  return `${normalized.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}

export function createUIAPI(ctx: PluginContext, manifest?: PluginManifest): UIAPI {
  const pluginLabel = normalizeToastText(manifest?.name, MAX_TOAST_LABEL_LENGTH)
    || normalizeToastText(ctx.pluginId, MAX_TOAST_LABEL_LENGTH)
    || 'Plugin';

  const emitToast = (message: unknown, type: 'info' | 'error'): void => {
    const prefix = type === 'error' ? '[Plugin Error]' : '[Plugin Notice]';
    const log = type === 'error' ? console.error : console.log;
    if (typeof message === 'string') log(`${prefix} ${message}`);
    else log(prefix, message);
    if (hasContextEnded(ctx)) return;
    const cleanMessage = normalizeToastText(message, MAX_TOAST_MESSAGE_LENGTH);
    if (!cleanMessage) return;
    useToastStore.getState().addToast(`${pluginLabel}: ${cleanMessage}`, type);
  };

  return {
    EmptyState,
    showNotice(message: string): void {
      emitToast(message, 'info');
    },
    showError(message: string): void {
      emitToast(message, 'error');
    },
    async showConfirm(message: string, options?: ConfirmDialogOptions): Promise<boolean> {
      const { promise, cleanup } = showConfirmDialog(message, confirmOptions(options));
      ctx.subscriptions.push({ dispose: cleanup });
      return promise;
    },
    async showInput(prompt: string, defaultValue = ''): Promise<string | null> {
      const { promise, cleanup } = showInputDialog(prompt, defaultValue);
      ctx.subscriptions.push({ dispose: cleanup });
      return promise;
    },
    async showApprovalDialog(options: ApprovalDialogOptions): Promise<string | null> {
      if (!options.actions || options.actions.length === 0) {
        throw new Error('showApprovalDialog requires at least one action');
      }
      const { promise, cleanup } = showApprovalDialog(options);
      ctx.subscriptions.push({ dispose: cleanup });
      return promise;
    },
    async openExternalUrl(url: string): Promise<void> {
      await window.clubhouse.app.openExternalUrl(url);
    },
  };
}

export function createCommandsAPI(ctx: PluginContext): CommandsAPI {
  return {
    register(commandId: string, handler: (...args: unknown[]) => void | Promise<void>): Disposable {
      if (hasContextEnded(ctx)) return NOTHING_TO_DISPOSE;
      const fullId = `${ctx.pluginId}:${commandId}`;
      const disposable = pluginCommandRegistry.register(fullId, handler);
      ctx.subscriptions.push(disposable);
      return disposable;
    },
    async execute(commandId: string, ...args: unknown[]): Promise<void> {
      // Try with plugin prefix first, then raw
      const fullId = `${ctx.pluginId}:${commandId}`;
      if (pluginCommandRegistry.has(fullId)) {
        await pluginCommandRegistry.execute(fullId, ...args);
      } else {
        await pluginCommandRegistry.execute(commandId, ...args);
      }
    },
    registerWithHotkey(
      commandId: string,
      title: string,
      handler: (...args: unknown[]) => void | Promise<void>,
      defaultBinding: string,
      options?: { global?: boolean },
    ): Disposable {
      if (hasContextEnded(ctx)) return NOTHING_TO_DISPOSE;
      const fullId = `${ctx.pluginId}:${commandId}`;
      const cmdDisposable = pluginCommandRegistry.register(fullId, handler);
      const hotkeyDisposable = pluginHotkeyRegistry.register(
        ctx.pluginId,
        commandId,
        title,
        handler,
        defaultBinding,
        options,
      );
      const disposable = {
        dispose: () => {
          cmdDisposable.dispose();
          hotkeyDisposable.dispose();
        },
      };
      ctx.subscriptions.push(disposable);
      return disposable;
    },
    getBinding(commandId: string): string | null {
      return pluginHotkeyRegistry.getBinding(ctx.pluginId, commandId);
    },
    clearBinding(commandId: string): void {
      pluginHotkeyRegistry.clearBinding(ctx.pluginId, commandId);
    },
  };
}

export function createEventsAPI(): EventsAPI {
  return {
    on(event: string, handler: (...args: unknown[]) => void): Disposable {
      return pluginEventBus.on(event, handler);
    },
  };
}

export function createNavigationAPI(): NavigationAPI {
  return {
    focusAgent(agentId: string): void {
      const agent = useAgentStore.getState().agents[agentId];
      if (isDispatcherAgent(agent)) { openDispatcher(); return; }
      closeDispatcher();
      const projectId = agent?.projectId || useProjectStore.getState().activeProjectId || undefined;
      useUIStore.getState().setExplorerTab('agents', projectId);
      useAgentStore.getState().setActiveAgent(agentId, projectId);
    },
    setExplorerTab(tabId: string): void {
      const projectId = useProjectStore.getState().activeProjectId || undefined;
      useUIStore.getState().setExplorerTab(tabId, projectId);
    },
    async popOutAgent(agentId: string): Promise<void> {
      const agent = useAgentStore.getState().agents[agentId];
      await window.clubhouse.window.createPopout({
        type: 'agent',
        agentId,
        projectId: agent?.projectId,
        title: agent?.name,
      });
    },
    toggleSidebar(): void {
      useChromeStore.getState().toggleSidebar();
    },
    toggleAccessoryPanel(): void {
      // Retained for plugins targeting API versions 0.7–0.9.
    },
  };
}

let _widgetsCache: WidgetsAPI | null = null;

export function createWidgetsAPI(): WidgetsAPI {
  if (_widgetsCache) return _widgetsCache;

  // Lazy imports to avoid circular deps — these are only needed when a plugin renders widgets.
  // Wrapped in try/catch for test environments where these modules may not be available.

  let parts: Record<
    'AgentTerminal' | 'AgentView' | 'SleepingAgent' | 'AgentAvatar' | 'AgentAvatarWithRing' | 'QuickAgentGhost' | 'PoppedOutPlaceholder',
    React.ComponentType<any>
  >;
  try {
    parts = {
      AgentTerminal: require('../features/agents/AgentTerminal').AgentTerminal,
      AgentView: require('../features/agents/chat/AgentView').AgentView,
      SleepingAgent: require('../features/agents/SleepingAgent').SleepingAgent,
      AgentAvatar: require('../features/agents/AgentAvatar').AgentAvatar,
      AgentAvatarWithRing: require('../features/agents/AgentAvatar').AgentAvatarWithRing,
      QuickAgentGhost: require('../features/agents/QuickAgentGhost').QuickAgentGhost,
      PoppedOutPlaceholder: require('../features/popout/PoppedOutPlaceholder').PoppedOutPlaceholder,
    };
  } catch { // telemetry-exempt: expected in tests, where the widget modules are absent; stubs are used.
    // In test environments, return stub components
    const stub = ((): null => null) as unknown as React.ComponentType<any>;
    _widgetsCache = {
      AgentTerminal: stub,
      AgentView: stub,
      SleepingAgent: stub,
      AgentAvatar: stub,
      QuickAgentGhost: stub,
      PopoutPlaceholder: stub,
    };
    return _widgetsCache;
  }

  // The adapters take an agentId and resolve the agent reactively, in the local
  // and the remote store, so remote canvas views work.
  const useAgent = (agentId: string) => {
    const localAgent = useAgentStore((s) => s.agents[agentId]);
    const remoteAgent = useRemoteProjectStore((s) => s.remoteAgents[agentId]);
    return localAgent || remoteAgent;
  };

  const SleepingAgentAdapter = ({ agentId }: { agentId: string }) => {
    const agent = useAgent(agentId);
    return agent ? React.createElement(parts.SleepingAgent, { agent }) : null;
  };

  // With showStatusRing, the ring variant with status colors.
  const AgentAvatarAdapter = ({ agentId, size, showStatusRing }: { agentId: string; size?: '2xs' | 'sm' | 'md'; showStatusRing?: boolean }) => {
    const agent = useAgent(agentId);
    if (!agent) return null;
    return showStatusRing && parts.AgentAvatarWithRing
      ? React.createElement(parts.AgentAvatarWithRing, { agent })
      : React.createElement(parts.AgentAvatar, { agent, size });
  };

  _widgetsCache = {
    AgentTerminal: parts.AgentTerminal,
    AgentView: parts.AgentView,
    SleepingAgent: SleepingAgentAdapter,
    AgentAvatar: AgentAvatarAdapter,
    QuickAgentGhost: parts.QuickAgentGhost,
    PopoutPlaceholder: parts.PoppedOutPlaceholder,
  };
  return _widgetsCache;
}
