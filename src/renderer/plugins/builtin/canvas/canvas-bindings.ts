import type { CanvasView, AgentCanvasView } from './canvas-types';
import type { McpBindingEntry } from '../../../stores/mcpBindingStore';

/**
 * Collect the real IDs a canvas view participates in for MCP bindings.
 * Returns { agentId, targetIds } where targetIds are IDs used as binding.targetId.
 */
export function viewBindingIds(view: CanvasView): { agentId: string | null; targetIds: string[] } {
  if (view.type === 'agent') {
    const av = view as AgentCanvasView;
    return { agentId: av.agentId ?? null, targetIds: av.agentId ? [av.agentId] : [] };
  }
  if (view.type === 'plugin') {
    const gpId = view.metadata?.groupProjectId as string | undefined;
    if (gpId) return { agentId: null, targetIds: [gpId] };
    // Browser widgets use view.id as targetId
    return { agentId: null, targetIds: [view.id] };
  }
  return { agentId: null, targetIds: [] };
}

/** Find all bindings that reference a given view (as source or target). */
export function findBindingsForView(view: CanvasView, bindings: McpBindingEntry[]): McpBindingEntry[] {
  const { agentId, targetIds } = viewBindingIds(view);
  return bindings.filter((b) =>
    (agentId && b.agentId === agentId) ||
    targetIds.includes(b.targetId),
  );
}

export const connectionKey = (entry: { agentId: string; targetId: string }): string => `${entry.agentId}:${entry.targetId}`;

/** The connections (as agentId:targetId keys) that any of these views take part in. */
export function connectionKeysForViews(views: readonly CanvasView[], entries: McpBindingEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const view of views) for (const entry of findBindingsForView(view, entries)) keys.add(connectionKey(entry));
  return keys;
}

export const isShellTerminalView = (view: CanvasView): boolean =>
  view.type === 'plugin' && view.pluginWidgetType === 'plugin:terminal:shell';
