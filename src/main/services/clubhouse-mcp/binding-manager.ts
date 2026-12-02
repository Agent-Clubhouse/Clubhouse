/**
 * Binding Manager — manages the mapping between agents and their linked
 * widgets/agents. Bindings are in-memory only (session-scoped).
 */

import type { McpBinding, BindingTargetKind } from './types';
import { createHash } from 'crypto';
import type { DisplayInput, DisplayReceipt, DisplayValue } from '../display-settings';
import { initializeBindingToolKey } from './binding-tool-key';

export type BindingChangeListener = (agentId: string) => void;

/** How a source restored a binding's list: `starting` (#3214) with the switches it turns on. */
export interface RestoreOptions {
  starting: boolean;
  enabledTools?: string[];
}

/** The same tools, in any order (no list: none). */
const sameList = (a: readonly string[] | undefined, b: readonly string[]) => (a ?? []).length === b.length && b.every((t) => a!.includes(t));

export const BINDING_DISPLAY_SCAN = 4096;
export const BINDING_DISPLAY_OWNERS = 512;
export const BINDING_DISPLAY_PAGE = 50;
export type BindingDisplayDirection = 'outgoing' | 'incoming';
export interface BindingDisplayRow {
  agentId: string;
  targetId: string;
  targetKind: BindingTargetKind;
  label: DisplayValue<string>;
  agentName: DisplayValue<string | null>;
  targetName: DisplayValue<string | null>;
  projectName: DisplayValue<string | null>;
  disabledTools: DisplayValue<string[]>;
  enabledTools: DisplayValue<string[]>;
}
export interface BindingDisplayPage { rows: BindingDisplayRow[]; total: number; offset: number; omitted: number; nextOffset: number | null }
const bindingSelectedId = (v: unknown): v is string => typeof v === 'string' && !!v && v.length <= 200;
const bindingOffset = (v: unknown): v is number => Number.isInteger(v) && Number(v) >= 0 && Number(v) <= BINDING_DISPLAY_SCAN;
export const isBindingDisplayKind = (v: unknown): v is BindingTargetKind => v === 'agent' || v === 'browser' || v === 'terminal' || v === 'group-project' || v === 'plugin';
/** Safe allowlist only. The owner must first validate selected scope and row identity. */
export function projectBindingRowForDisplay(binding: McpBinding, inputs: DisplayInput[]): BindingDisplayRow {
  const known = <T>(value: T): DisplayValue<T> => ({ state: 'ok', value, inputs });
  const unknown = <T>(reason: 'invalid' | 'limit' = 'invalid'): DisplayValue<T> => ({ state: 'unavailable', reason, inputs });
  const text = (v: unknown): DisplayValue<string> => typeof v !== 'string' ? unknown() : v.length > 1024 ? unknown('limit') : known(v);
  const optional = (v: unknown): DisplayValue<string | null> => v === undefined || v === '' ? known(null) : text(v);
  const tools = (v: unknown): DisplayValue<string[]> => v === undefined ? known([]) : !Array.isArray(v) ? unknown()
    : v.length > 100 ? unknown('limit') : v.every((tool) => typeof tool === 'string' && !!tool && tool.length <= 100) ? known([...new Set(v as string[])]) : unknown();
  return { agentId: binding.agentId, targetId: binding.targetId, targetKind: binding.targetKind,
    label: text(binding.label), agentName: optional(binding.agentName), targetName: optional(binding.targetName), projectName: optional(binding.projectName),
    disabledTools: tools(binding.disabledTools), enabledTools: tools(binding.enabledTools) };
}
function projectBindingDisplay(bindings: ReadonlyMap<string, McpBinding[]>, agentId: string, direction: BindingDisplayDirection, offset: number): DisplayValue<BindingDisplayPage> {
  const inputs: DisplayInput[] = [{ field: `Existing ${direction === 'incoming' ? 'incoming' : 'outgoing'} binding metadata`, source: 'host-cache', observedAt: Date.now() }];
  const known = <T>(value: T): DisplayValue<T> => ({ state: 'ok', value, inputs });
  const unknown = <T>(reason: 'invalid' | 'limit' = 'invalid'): DisplayValue<T> => ({ state: 'unavailable', reason, inputs });
  if (!bindingSelectedId(agentId) || !bindingOffset(offset) || direction !== 'incoming' && direction !== 'outgoing') return unknown();
  // Outgoing is a direct selected bucket. An incomplete incoming scan cannot
  // erase independently available outgoing fields. Count owners (even empty)
  // and ALL rows (even nonmatches), before inspecting selected page content.
  if (direction === 'incoming' && bindings.size > BINDING_DISPLAY_OWNERS) return unknown('limit');
  const buckets: Iterable<[string, McpBinding[]]> = direction === 'outgoing' ? [[agentId, bindings.get(agentId) ?? []]] : bindings;
  const rows: BindingDisplayRow[] = [], keys = new Set<string>(); let scanned = 0, total = 0;
  for (const [owner, list] of buckets) {
    if (!Array.isArray(list)) return unknown();
    if (list.length > BINDING_DISPLAY_SCAN - scanned) return unknown('limit'); scanned += list.length;
    if (direction === 'incoming' && owner === agentId) continue;
    for (const binding of list) {
      if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return unknown();
      if (direction === 'incoming' && (binding.targetId !== agentId || isBindingDisplayKind(binding.targetKind) && binding.targetKind !== 'agent')) continue;
      if (typeof binding.agentId !== 'string' || !binding.agentId || binding.agentId.length > 512 || binding.agentId !== owner || typeof binding.targetId !== 'string' || !binding.targetId || binding.targetId.length > 512 || !isBindingDisplayKind(binding.targetKind)) return unknown();
      const key = `${binding.agentId}\0${binding.targetId}`; if (keys.has(key)) return unknown(); keys.add(key);
      const index = total++; if (index < offset || index >= offset + BINDING_DISPLAY_PAGE) continue;
      rows.push(projectBindingRowForDisplay(binding, inputs));
    }
  }
  return known({ rows, total, offset, omitted: total - rows.length, nextOffset: offset + rows.length < total ? offset + rows.length : null });
}
const bindingDisplaySignature = (value: DisplayValue<BindingDisplayPage>): string => createHash('sha256').update(JSON.stringify(value, (key, v) => key === 'inputs' ? undefined : v)).digest('hex');
/** Selected key/page/hash only; never retain the bindings map, record,
 * instructions, resolver, caller options or unrelated cache data. */
function bindingDisplayReceipt(agentId: string, direction: BindingDisplayDirection, offset: number, key: string): DisplayReceipt {
  return { current: () => { try { return bindingDisplaySignature(bindingManager.readBindingsForDisplay(agentId, { direction, offset })) === key; } catch { return false; } } };
}

class BindingManager {
  /** agentId → array of bindings */
  private bindings = new Map<string, McpBinding[]>();
  private listeners = new Set<BindingChangeListener>();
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

  /** Passive selected page only. No resolver, source inspection, instructions,
   * ordinary global list or notification. This is binding metadata, not an
   * authenticated handshake, effective tool permission or run attestation. */
  readBindingsForDisplay(agentId: string, options: { direction: BindingDisplayDirection; offset?: number; receipts?: DisplayReceipt[] }): DisplayValue<BindingDisplayPage> {
    const offset = options.offset ?? 0, value = projectBindingDisplay(this.bindings, agentId, options.direction, offset);
    if (bindingSelectedId(agentId) && bindingOffset(offset) && (options.direction === 'outgoing' || options.direction === 'incoming')) options.receipts?.push(bindingDisplayReceipt(agentId, options.direction, offset, bindingDisplaySignature(value)));
    return value;
  }

  /** Monotonically increasing version counter, bumped on every change. */
  getVersion(): number {
    return this.version;
  }

  /** Register a listener for binding changes. Returns unsubscribe function. */
  onChange(listener: BindingChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notifyChange(agentId: string): void {
    this.version++;
    for (const listener of this.listeners) {
      try {
        listener(agentId);
      } catch {
        // Listener threw — ignore
      }
    }
  }

  /** For testing: clear all state. */
  _resetForTesting(): void {
    this.bindings.clear();
    this.listeners.clear();
  }
}

export const bindingManager = new BindingManager();
