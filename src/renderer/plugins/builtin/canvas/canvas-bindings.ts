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

/** The id a wire uses for a card: an agent card's agent, else the card itself. */
export const wireEndId = (view: CanvasView): string => (view.type === 'agent' && view.agentId) || view.id;

/** A wire as it is saved and as a paired computer gets it. Its routed path belongs to this canvas's layout, so only the save adds that. */
export function wireRecord(wire: McpBindingEntry) {
  return {
    agentId: wire.agentId,
    targetId: wire.targetId,
    targetKind: wire.targetKind,
    label: wire.label,
    agentName: wire.agentName,
    targetName: wire.targetName,
    projectName: wire.projectName,
    ...(wire.instructions ? { instructions: wire.instructions } : {}),
    ...(wire.disabledTools && wire.disabledTools.length > 0 ? { disabledTools: wire.disabledTools } : {}),
  };
}

export const connectionKey = (entry: { agentId: string; targetId: string }): string => `${entry.agentId}:${entry.targetId}`;

/** The connections (as agentId:targetId keys) that any of these views take part in. */
export function connectionKeysForViews(views: readonly CanvasView[], entries: McpBindingEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const view of views) for (const entry of findBindingsForView(view, entries)) keys.add(connectionKey(entry));
  return keys;
}

const isWidget = (view: CanvasView, widgetType: string): boolean => view.type === 'plugin' && view.pluginWidgetType === widgetType;
export const isShellTerminalView = (view: CanvasView): boolean => isWidget(view, 'plugin:terminal:shell');
export const isBrowserView = (view: CanvasView): boolean => isWidget(view, 'plugin:browser:webview');
export const isGroupProjectView = (view: CanvasView): boolean => isWidget(view, 'plugin:group-project:group-project');
