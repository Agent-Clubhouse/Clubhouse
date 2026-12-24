/**
 * Binding Manager — manages the mapping between agents and their linked
 * widgets/agents. Bindings are in-memory only (session-scoped).
 */

import type { McpBinding, BindingTargetKind } from './types';
import type { DisplayInput, DisplayReceipt, DisplayValue } from '../display-settings';
import { readWithReceipt, withoutInputs } from '../display-receipt';
import { initializeBindingToolKey } from './binding-tool-key';
import { listenerSet } from '../../util/listener-set';

export type BindingChangeListener = (agentId: string) => void;

/** How a source restored a binding's list: `starting` (#3214) with the switches it turns on. */
export interface RestoreOptions {
  starting: boolean;
  enabledTools?: string[];
}

/** The same tools, in any order (no list: none). */
const sameList = (a: readonly string[] | undefined, b: readonly string[]) => (a ?? []).length === b.length && b.every((t) => a!.includes(t));

const BINDING_DISPLAY_SCAN = 4096;
export const BINDING_DISPLAY_PAGE = 50;
interface BindingDisplayRow {
  targetKind: BindingTargetKind;
  label: DisplayValue<string>;
  targetName: DisplayValue<string | null>;
  projectName: DisplayValue<string | null>;
}
interface BindingDisplayPage { rows: BindingDisplayRow[]; total: number; omitted: number }
const isBindingDisplayKind = (v: unknown): v is BindingTargetKind => v === 'agent' || v === 'browser' || v === 'terminal' || v === 'group-project' || v === 'plugin';
/** One agent's own wires, as names and kinds only. A list that can't be trusted whole is unavailable, never a shorter one. */
function projectBindingDisplay(list: readonly McpBinding[], agentId: string): DisplayValue<BindingDisplayPage> {
  const inputs: DisplayInput[] = [{ field: 'Existing outgoing binding metadata', source: 'host-cache', observedAt: Date.now() }];
  const known = <T>(value: T): DisplayValue<T> => ({ state: 'ok', value, inputs });
  const unknown = <T>(reason: 'invalid' | 'limit' = 'invalid'): DisplayValue<T> => ({ state: 'unavailable', reason, inputs });
  const text = (v: unknown): DisplayValue<string> => typeof v !== 'string' ? unknown() : v.length > 1024 ? unknown('limit') : known(v);
  const optional = (v: unknown): DisplayValue<string | null> => v === undefined || v === '' ? known(null) : text(v);
  if (list.length > BINDING_DISPLAY_SCAN) return unknown('limit');
  const targets = new Set(list.map((b) => b.targetId));
  if (targets.size !== list.length || list.some((b) => b.agentId !== agentId || typeof b.targetId !== 'string' || !b.targetId || b.targetId.length > 512 || !isBindingDisplayKind(b.targetKind))) return unknown();
  const rows = list.slice(0, BINDING_DISPLAY_PAGE).map((b): BindingDisplayRow => ({ targetKind: b.targetKind, label: text(b.label), targetName: optional(b.targetName), projectName: optional(b.projectName) }));
  return known({ rows, total: list.length, omitted: list.length - rows.length });
}

class BindingManager {
  /** agentId → array of bindings */
  private bindings = new Map<string, McpBinding[]>();
  private listeners = listenerSet<Parameters<BindingChangeListener>>();
  private version = 0;

  /**
   * Where a direction's disabled tools come from when one is set (D129): the
   * connection store, registered by main. Unset in tests that don't need it.
   */
  private toolsResolver: ((agentId: string, targetId: string, targetKind: BindingTargetKind) => string[] | undefined) | null = null;
  private toolsRestorer: ((agentId: string, targetId: string, targetKind: BindingTargetKind, legacy: string[], options: RestoreOptions) => void) | null = null;
  private instructionsResolver: ((agentId: string, targetId: string, targetKind: BindingTargetKind) => Record<string, string> | undefined) | null = null;

  setConnectionInstructionsSource(
    resolve: ((agentId: string, targetId: string, targetKind: BindingTargetKind) => Record<string, string> | undefined) | null,
  ): void {
    this.instructionsResolver = resolve;
  }

  /** Source text is restored only when no directional override is saved. */
  restoreInstructions(agentId: string, targetId: string, instructions: Record<string, string>): void {
    const binding = this.bindings.get(agentId)?.find((b) => b.targetId === targetId);
    if (!binding) return;
    this.setInstructions(agentId, targetId, this.instructionsResolver?.(agentId, targetId, binding.targetKind) ?? instructions);
  }

  /** Register the connection store: a new binding takes its list from it, and a restored list migrates into it. */
  setConnectionToolsSource(
    resolve: ((agentId: string, targetId: string, targetKind: BindingTargetKind) => string[] | undefined) | null,
    restore: ((agentId: string, targetId: string, targetKind: BindingTargetKind, legacy: string[], options: RestoreOptions) => void) | null,
  ): void {
    this.toolsResolver = resolve;
    this.toolsRestorer = restore;
  }

  /**
   * A source restored a binding with its own disabled tools (a canvas wire's,
   * from before the connection store): the store's list wins, and a list the
   * store doesn't have yet moves into it. `starting`: the list a helper or
   * Dispatcher link starts with (#3214), not a saved one, with the switches it
   * turns on (`enabledTools`: wake). Without a registered store, set as is.
   */
  restoreDisabledTools(agentId: string, targetId: string, legacy: string[], options: { starting?: boolean; enabledTools?: string[] } = {}): void {
    const binding = this.bindings.get(agentId)?.find((b) => b.targetId === targetId);
    if (!binding) return;
    const starting = options.starting === true;
    const enabledTools = starting ? options.enabledTools ?? [] : undefined;
    if (this.toolsRestorer) this.toolsRestorer(agentId, targetId, binding.targetKind, legacy, { starting, ...(enabledTools && { enabledTools }) });
    else if (!starting || !sameList(binding.disabledTools, legacy) || !sameList(binding.enabledTools, enabledTools ?? [])) this.setDisabledTools(agentId, targetId, legacy, enabledTools);
  }

  /**
   * Add a binding for an agent.
   * Returns true if a new binding was created, false if it already existed.
   * Callers that receive false may want to broadcast the current binding state
   * to keep renderer stores in sync without going through notifyChange.
   */
  bind(agentId: string, target: { targetId: string; targetKind: BindingTargetKind; label: string; agentName?: string; targetName?: string; projectName?: string }): boolean {
    let agentBindings = this.bindings.get(agentId);
    if (!agentBindings) {
      agentBindings = [];
      this.bindings.set(agentId, agentBindings);
    }

    // Don't duplicate
    if (agentBindings.some(b => b.targetId === target.targetId)) return false;

    // A connection's saved permissions apply from the moment it's bound (D129).
    const disabledTools = this.toolsResolver?.(agentId, target.targetId, target.targetKind);
    const instructions = this.instructionsResolver?.(agentId, target.targetId, target.targetKind);
    const binding: McpBinding = {
      agentId, ...target,
      ...(disabledTools && disabledTools.length > 0 && { disabledTools }),
      ...(instructions && Object.keys(instructions).length > 0 && { instructions: { ...instructions } }),
    };
    initializeBindingToolKey(binding);
    agentBindings.push(binding);
    this.notifyChange(agentId);
    return true;
  }

  /** Remove a specific binding from an agent. */
  unbind(agentId: string, targetId: string, observed?: (removed: McpBinding) => void): void {
    const agentBindings = this.bindings.get(agentId);
    if (!agentBindings) return;

    const idx = agentBindings.findIndex(b => b.targetId === targetId);
    if (idx === -1) return;

    const [removed] = agentBindings.splice(idx, 1);
    if (agentBindings.length === 0) {
      this.bindings.delete(agentId);
    }
    // A native caller may account for the actual removal before observers run
    // (and can replace the binding). A void return proves nothing was removed.
    observed?.(removed);
    this.notifyChange(agentId);
  }

  /** Remove all bindings for an agent (agent exited). */
  unbindAgent(agentId: string): void {
    if (!this.bindings.has(agentId)) return;
    this.bindings.delete(agentId);
    this.notifyChange(agentId);
  }

  /** Set custom instructions on a binding. */
  setInstructions(agentId: string, targetId: string, instructions: Record<string, string>): void {
    const agentBindings = this.bindings.get(agentId);
    if (!agentBindings) return;

    const binding = agentBindings.find(b => b.targetId === targetId);
    if (!binding) return;

    // Remove empty entries
    const cleaned = Object.fromEntries(Object.entries(instructions).filter(([, value]) => value.trim()));

    binding.instructions = Object.keys(cleaned).length > 0 ? cleaned : undefined;
    this.notifyChange(agentId);
  }

  /**
   * Update the label fields of a binding in place (a renamed project or
   * agent), keeping the binding itself. Fields left undefined stay as they
   * are. Listeners are notified only when something changed, so the agent's
   * tool list refreshes without the wire dropping. Returns true on a change.
   */
  updateBinding(
    agentId: string,
    targetId: string,
    updates: { label?: string; agentName?: string; targetName?: string; projectName?: string },
  ): boolean {
    const binding = this.bindings.get(agentId)?.find(b => b.targetId === targetId);
    if (!binding) return false;

    let changed = false;
    for (const field of ['label', 'agentName', 'targetName', 'projectName'] as const) {
      const value = updates[field];
      if (value !== undefined && binding[field] !== value) {
        binding[field] = value;
        changed = true;
      }
    }
    if (changed) this.notifyChange(agentId);
    return changed;
  }

  /** Set disabled tools on a binding, and its starting switches turned on when given (#3214). */
  setDisabledTools(agentId: string, targetId: string, disabledTools: string[], enabledTools?: string[]): void {
    const agentBindings = this.bindings.get(agentId);
    if (!agentBindings) return;

    const binding = agentBindings.find(b => b.targetId === targetId);
    if (!binding) return;

    binding.disabledTools = disabledTools.length > 0 ? disabledTools : undefined;
    if (enabledTools) binding.enabledTools = enabledTools.length > 0 ? enabledTools : undefined;
    this.notifyChange(agentId);
  }

  /** Remove a target from all agents (widget closed or agent exited). */
  unbindTarget(targetId: string): void {
    const affectedAgents: string[] = [];

    for (const [agentId, agentBindings] of this.bindings) {
      const idx = agentBindings.findIndex(b => b.targetId === targetId);
      if (idx !== -1) {
        agentBindings.splice(idx, 1);
        if (agentBindings.length === 0) {
          this.bindings.delete(agentId);
        }
        affectedAgents.push(agentId);
      }
    }

    for (const agentId of affectedAgents) {
      this.notifyChange(agentId);
    }
  }

  /** Get all bindings for a specific agent. */
  getBindingsForAgent(agentId: string): McpBinding[] {
    return this.bindings.get(agentId) || [];
  }

  /** Get all bindings across all agents. */
  getAllBindings(): McpBinding[] {
    const all: McpBinding[] = [];
    for (const agentBindings of this.bindings.values()) {
      all.push(...agentBindings);
    }
    return all;
  }

  /** The agent's own wires as a paired computer may see them, with a receipt that they still read the same. */
  readBindingsForDisplay(agentId: string, receipts?: DisplayReceipt[]): DisplayValue<BindingDisplayPage> {
    if (typeof agentId !== 'string' || !agentId || agentId.length > 200) return { state: 'unavailable', reason: 'invalid', inputs: [] };
    return readWithReceipt(() => projectBindingDisplay(this.bindings.get(agentId) ?? [], agentId), withoutInputs, receipts);
  }

  /** Monotonically increasing version counter, bumped on every change. */
  getVersion(): number {
    return this.version;
  }

  /** Register a listener for binding changes. Returns unsubscribe function. */
  readonly onChange = this.listeners.on;

  private notifyChange(agentId: string): void {
    this.version++;
    this.listeners.emit(agentId);
  }

  /** For testing: clear all state. */
  _resetForTesting(): void {
    this.bindings.clear();
    this.listeners.clear();
  }
}

export const bindingManager = new BindingManager();
