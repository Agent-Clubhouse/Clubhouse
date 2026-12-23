/**
 * Zone wire expansion — computes the set of individual MCP bindings that
 * should exist based on zone wire definitions and current containment.
 *
 * Zone wires are "shorthand" for connecting all valid entities within a zone:
 * - Zone -> agent: all agents/browsers/group-projects in zone connect to that agent
 * - Zone -> group project: all agents in zone added to group project
 * - Zone -> zone: many:many mapping of all entities in both zones
 */

import type { CanvasView, AgentCanvasView, ZoneCanvasView } from './canvas-types';
import type { PluginCanvasView as PluginCanvasViewType } from './canvas-types';
import type { ZoneWireDefinition } from './zone-wire-store';

export interface ExpandedBinding {
  agentId: string;
  targetId: string;
  targetKind: 'agent' | 'browser' | 'group-project';
  label: string;
  agentName: string;
  targetName: string;
}

/** Get all agent views from a list of views. */
function getAgents(views: CanvasView[]): AgentCanvasView[] {
  return views.filter((v): v is AgentCanvasView => v.type === 'agent' && !!v.agentId);
}

/** What an agent's binding points at. */
type BindingTarget = Pick<ExpandedBinding, 'targetId' | 'targetKind' | 'targetName'>;

function agentTargets(views: CanvasView[]): BindingTarget[] {
  return getAgents(views).map((v) => ({ targetId: v.agentId!, targetKind: 'agent', targetName: v.displayName }));
}

/** The browsers in a list of views, then its group projects. */
function toolTargets(views: CanvasView[]): BindingTarget[] {
  const plugins = views.filter((v): v is PluginCanvasViewType => v.type === 'plugin');
  return [
    ...plugins
      .filter((v) => v.pluginWidgetType === 'plugin:browser:webview')
      .map((v): BindingTarget => ({ targetId: v.id, targetKind: 'browser', targetName: v.displayName })),
    ...plugins
      .filter((v) => v.pluginWidgetType === 'plugin:group-project:group-project' && !!v.metadata?.groupProjectId)
      .map((v): BindingTarget => ({ targetId: v.metadata.groupProjectId as string, targetKind: 'group-project', targetName: v.displayName })),
  ];
}

/** Get views contained in a zone. */
function getContainedViews(zone: ZoneCanvasView, allViews: CanvasView[]): CanvasView[] {
  const ids = new Set(zone.containedViewIds);
  return allViews.filter((v) => ids.has(v.id));
}

/**
 * Expand zone wires into individual MCP bindings based on current containment.
 */
export function expandZoneWires(
  zoneWires: ZoneWireDefinition[],
  allViews: CanvasView[],
): ExpandedBinding[] {
  const bindings: ExpandedBinding[] = [];
  const seen = new Set<string>(); // dedup key: `${agentId}:${targetId}`

  function bind(agents: AgentCanvasView[], targets: BindingTarget[]): void {
    for (const agent of agents) {
      for (const target of targets) {
        if (agent.agentId === target.targetId) continue;
        const key = `${agent.agentId}:${target.targetId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        bindings.push({ ...target, agentId: agent.agentId!, label: target.targetName, agentName: agent.displayName });
      }
    }
  }

  for (const wire of zoneWires) {
    const sourceZone = allViews.find(
      (v): v is ZoneCanvasView => v.id === wire.sourceZoneId && v.type === 'zone',
    );
    if (!sourceZone) continue;

    const contained = getContainedViews(sourceZone, allViews);

    if (wire.targetType === 'agent') {
      // Zone -> agent: each agent in zone connects to target agent;
      // target agent connects to each browser/group-project in zone
      const targetAgent = allViews.find(
        (v): v is AgentCanvasView => v.type === 'agent' && v.agentId === wire.targetId,
      );
      if (!targetAgent || !targetAgent.agentId) continue;

      bind(getAgents(contained), agentTargets([targetAgent]));
      bind([targetAgent], toolTargets(contained));
    } else if (wire.targetType === 'zone') {
      // Zone -> zone: cross-product of all valid entity pairs
      const targetZone = allViews.find(
        (v): v is ZoneCanvasView => v.id === wire.targetId && v.type === 'zone',
      );
      if (!targetZone) continue;

      const targetContained = getContainedViews(targetZone, allViews);
      bind(getAgents(contained), [...agentTargets(targetContained), ...toolTargets(targetContained)]);
      // Reverse: each target agent -> each source browser/group-project
      bind(getAgents(targetContained), toolTargets(contained));
    } else if (wire.targetType === 'group-project' || wire.targetType === 'browser') {
      // Zone -> group project or browser: each agent in zone connects to it
      bind(getAgents(contained), [{ targetId: wire.targetId, targetKind: wire.targetType, targetName: wire.targetId }]);
    }
  }

  return bindings;
}

/**
 * Diff zone-derived bindings across a containment / zone-wire change.
 *
 * This is the auto-update mechanism: when an agent joins or leaves a zone, the
 * zone's expansion changes and we must add the new bindings and remove the ones
 * that no longer apply — without disturbing manually-created wires.
 *
 * Only bindings that were *previously* zone-derived (`prevDesired`) are eligible
 * for removal, so manual wires (which never appear in `prevDesired`) are
 * preserved.
 *
 * A pair the zone newly wants is bound even if it is already bound (by a
 * helper wire, #2225, or a manual wire): BIND is idempotent, and it tells main
 * the zone needs the pair, so a helper being disposed can't unbind it. A pair
 * the zone already wanted is re-bound only if it went missing.
 */
/**
 * Which zone additions are new (#3357): a zone wire just drawn, or a card just
 * moved into a zone. Everything else (the first expansion after hydration,
 * or a binding re-made for a card still in its zone) is a restore, which
 * never adds a group project member or undoes an exclusion. A restore the
 * record refused (`refused`) isn't tried again until the card enters anew.
 */
export function classifyZoneAdds(
  prevDesired: ExpandedBinding[],
  toAdd: ExpandedBinding[],
  hydrating: boolean,
  refused: ReadonlySet<string>,
): Array<{ binding: ExpandedBinding; fresh: boolean }> {
  const keyOf = (b: { agentId: string; targetId: string }) => `${b.agentId}:${b.targetId}`;
  const previous = new Set(prevDesired.map(keyOf));
  return toAdd.flatMap((binding) => {
    const fresh = !hydrating && !previous.has(keyOf(binding));
    return !fresh && refused.has(keyOf(binding)) ? [] : [{ binding, fresh }];
  });
}

export function diffZoneBindings(
  prevDesired: ExpandedBinding[],
  newDesired: ExpandedBinding[],
  currentKeys: Set<string>,
): {
  toAdd: ExpandedBinding[];
  toRemove: Array<{ agentId: string; targetId: string }>;
} {
  const keyOf = (b: { agentId: string; targetId: string }) => `${b.agentId}:${b.targetId}`;
  const newKeys = new Set(newDesired.map(keyOf));
  const prevKeys = new Set(prevDesired.map(keyOf));
  const toAdd = newDesired.filter((b) => !prevKeys.has(keyOf(b)) || !currentKeys.has(keyOf(b)));
  const toRemove = prevDesired
    .filter((b) => !newKeys.has(keyOf(b)))
    .map((b) => ({ agentId: b.agentId, targetId: b.targetId }));
  return { toAdd, toRemove };
}
