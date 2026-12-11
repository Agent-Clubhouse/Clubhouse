import { create } from 'zustand';
import type { McpBindCause, McpBindResult, McpUnbindCause } from '../../shared/mcp-unbind';
import { useToastStore } from './toastStore';

export interface McpBindingEntry {
  agentId: string;
  targetId: string;
  targetKind: 'browser' | 'agent' | 'terminal' | 'group-project' | 'plugin';
  label: string;
  /** Human-readable name of the source agent (e.g. "scrappy-robin"). */
  agentName?: string;
  /** Human-readable name of the target (e.g. "faithful-urchin" for agents). */
  targetName?: string;
  /** Human-readable project name (e.g. "my-frontend-app"). */
  projectName?: string;
  /**
   * Per-wire custom instructions injected into tool descriptions.
   * Keys are tool suffixes (e.g. "send_message") or "*" for all tools.
   */
  instructions?: Record<string, string>;
  /**
   * Tool suffixes disabled on this wire (e.g. ["read_output", "broadcast"]).
   */
  disabledTools?: string[];
  /** Switches its source started it with on (wake, #3214), while nothing is saved for it. */
  enabledTools?: string[];
  /** SVG path string from ELK layout. Used instead of direct bezier when present. */
  routedPath?: string;
}

interface McpBindingStoreState {
  bindings: McpBindingEntry[];
  loadBindings: () => Promise<void>;
  /** `cause: 'restore'` brings back a stored wire; it never adds a group project member (#3357). */
  bind: (agentId: string, target: { targetId: string; targetKind: string; label: string; agentName?: string; targetName?: string; projectName?: string }, cause?: McpBindCause) => Promise<McpBindResult>;
  /**
   * Unbind a wire. With `cause: 'canvas-cleanup'` (a card or canvas tab
   * closed, a zone member left) main may keep a binding a persisted source
   * still lists, such as a helper wire; the store then keeps it too.
   */
  unbind: (agentId: string, targetId: string, cause?: McpUnbindCause) => Promise<void>;
  setInstructions: (agentId: string, targetId: string, instructions: Record<string, string>) => Promise<void>;
  /**
   * `start`: a wire just drawn, which starts with wake on too (the connection store decides).
   * `turnOn`: the group project tools the person turned on.
   */
  setDisabledTools: (agentId: string, targetId: string, disabledTools: string[], options?: { start?: boolean; turnOn?: string[] }) => Promise<void>;
  registerWebview: (widgetId: string, webContentsId: number) => Promise<void>;
  unregisterWebview: (widgetId: string) => Promise<void>;
}

export const useMcpBindingStore = create<McpBindingStoreState>((set, get) => ({
  bindings: [],

  loadBindings: async () => {
    try {
      const bindings = await window.clubhouse.mcpBinding.getBindings();
      set({ bindings: bindings || [] });
    } catch {
      // Keep defaults
    }
  },

  bind: async (agentId, target, cause) => {
    const result = cause
      ? await window.clubhouse.mcpBinding.bind(agentId, target, cause)
      : await window.clubhouse.mcpBinding.bind(agentId, target);
    if (result?.notMember) return result;
    // Optimistic update — deduplicate since main process may have already broadcast
    set((state) => {
      const exists = state.bindings.some(
        (b) => b.agentId === agentId && b.targetId === target.targetId,
      );
      if (exists) return state;
      return { bindings: [...state.bindings, { agentId, ...target } as McpBindingEntry] };
    });
    return undefined;
  },

  unbind: async (agentId, targetId, cause) => {
    const result = cause
      ? await window.clubhouse.mcpBinding.unbind(agentId, targetId, cause)
      : await window.clubhouse.mcpBinding.unbind(agentId, targetId);
    if (result?.kept) return;
    if (result?.removalNotSaved) {
      useToastStore.getState().addToast('Clubhouse couldn\u2019t save that removal. The Dispatcher\u2019s link could come back if the app restarts before it can.', 'error');
    }
    // Optimistic update
    set((state) => ({
      bindings: state.bindings.filter(
        (b) => !(b.agentId === agentId && b.targetId === targetId),
      ),
    }));
  },

  setInstructions: async (agentId, targetId, instructions) => {
    await window.clubhouse.mcpBinding.setInstructions(agentId, targetId, instructions);
    // Optimistic update
    set((state) => ({
      bindings: state.bindings.map((b) =>
        b.agentId === agentId && b.targetId === targetId
          ? { ...b, instructions: Object.keys(instructions).length > 0 ? instructions : undefined }
          : b,
      ),
    }));
  },

  setDisabledTools: async (agentId, targetId, disabledTools, options) => {
    await window.clubhouse.mcpBinding.setDisabledTools(agentId, targetId, disabledTools, ...(options?.start || options?.turnOn ? [options] : []));
    // A group project member may not have every turn-on yet (a change waiting for its host, #5096): show what is live.
    if (get().bindings.some((b) => b.agentId === agentId && b.targetId === targetId && b.targetKind === 'group-project')) {
      await get().loadBindings();
      return;
    }
    // Optimistic update
    set((state) => ({
      bindings: state.bindings.map((b) =>
        b.agentId === agentId && b.targetId === targetId
          ? { ...b, disabledTools: disabledTools.length > 0 ? disabledTools : undefined }
          : b,
      ),
    }));
  },

  registerWebview: async (widgetId, webContentsId) => {
    try {
      await window.clubhouse.mcpBinding.registerWebview(widgetId, String(webContentsId));
    } catch {
      // MCP not enabled — ignore
    }
  },

  unregisterWebview: async (widgetId) => {
    try {
      await window.clubhouse.mcpBinding.unregisterWebview(widgetId);
    } catch {
      // MCP not enabled — ignore
    }
  },
}));

/** Initialize listener for binding changes from main process. */
export function initMcpBindingListener(
  onProjectNameChanged?: (agentId: string, targetId: string, projectName: string) => void,
): () => void {
  return window.clubhouse.mcpBinding.onBindingsChanged((bindings) => {
    const validated = (bindings || []).filter(
      (b): b is McpBindingEntry =>
        b != null &&
        typeof b.agentId === 'string' &&
        typeof b.targetId === 'string' &&
        typeof b.label === 'string' &&
        (b.targetKind === 'browser' || b.targetKind === 'agent' || b.targetKind === 'terminal' || b.targetKind === 'group-project' || b.targetKind === 'plugin'),
    );

    if (onProjectNameChanged) {
      const prev = useMcpBindingStore.getState().bindings;
      for (const b of validated) {
        if (b.targetKind === 'group-project' && b.projectName) {
          const prevBinding = prev.find(p => p.agentId === b.agentId && p.targetId === b.targetId);
          if (prevBinding && prevBinding.projectName !== b.projectName) {
            onProjectNameChanged(b.agentId, b.targetId, b.projectName);
          }
        }
      }
    }

    useMcpBindingStore.setState({ bindings: validated });
  });
}
