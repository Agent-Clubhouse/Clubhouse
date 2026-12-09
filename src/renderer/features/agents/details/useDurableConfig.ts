import { useCallback, useEffect, useRef, useState } from 'react';
import type { DurableAgentConfig, DurableConfigUpdates } from '../../../../shared/types';
import type { DurableConfigUpdateResult } from '../../../../shared/durable-config-result';

export interface DurableConfigState {
  /** The saved config; null until loaded, or when the agent has none. */
  config: DurableAgentConfig | null;
  loaded: boolean;
  /**
   * Save `updates` through `agent.updateDurableConfig`. The change shows at
   * once; on failure the config goes back to what it was and this throws, so
   * the row can say it couldn't save.
   */
  update: (updates: DurableConfigUpdates) => Promise<void>;
  /**
   * The same save, resolving with a typed result for every outcome instead of
   * throwing (#5335): a validation error with its field, a sender refusal, an
   * operational failure, or how far a success got. A failure still puts the
   * config back.
   */
  updateResult: (updates: DurableConfigUpdates) => Promise<DurableConfigUpdateResult>;
}

/**
 * `updates` applied to a config as main saves them (agent-config.ts): null
 * clears a field, and so do the values main stores as "unset" ('inherit'
 * auto-sleep, the 'default' model, false flags, no MCP ids).
 */
export function applyUpdates(config: DurableAgentConfig | null, updates: DurableConfigUpdates): DurableAgentConfig {
  const next: Record<string, unknown> = { ...(config ?? {}) };
  for (const [key, value] of Object.entries(updates)) {
    const unset = value === null || value === undefined || value === false || value === 'inherit'
      || (key === 'model' && (value === '' || value === 'default'))
      || (key === 'mcpIds' && Array.isArray(value) && value.length === 0);
    if (unset) delete next[key];
    else next[key] = value;
  }
  return next as unknown as DurableAgentConfig;
}

/**
 * The agent's durable config for the Settings card (#2280), read once per
 * agent and shared by its rows so each doesn't fetch it again. No folder (an
 * agent on another machine) means nothing to read.
 */
export function useDurableConfig(projectPath: string | undefined, agentId: string): DurableConfigState {
  const key = projectPath ? `${projectPath}\n${agentId}` : null;
  const [state, setState] = useState<{ key: string | null; config: DurableAgentConfig | null; loaded: boolean }>({ key: null, config: null, loaded: false });

  useEffect(() => {
    if (!projectPath || !key) return;
    let alive = true;
    let seq = 0;
    const read = () => {
      const id = ++seq;
      Promise.resolve().then(() => window.clubhouse.agent.getDurableConfig(projectPath, agentId)).then(
        (config) => { if (alive && id === seq) setState({ key, config: (config as DurableAgentConfig | null) ?? null, loaded: true }); },
        // telemetry-exempt: the rows show defaults and the full settings page still works.
        () => { if (alive && id === seq) setState({ key, config: null, loaded: true }); },
      );
    };
    read();
    // A managed agent's settings changed somewhere else (its Settings page, the phone): read again (#2790).
    const off = window.clubhouse.managed?.onChanged?.(read);
    return () => { alive = false; off?.(); };
  }, [projectPath, agentId, key]);

  const current = state.key === key ? state : null;
  // What the rows show, read synchronously when a write starts.
  const configRef = useRef<DurableAgentConfig | null>(null);
  configRef.current = current?.config ?? null;

  // Shows `updates` at once and puts the touched fields back if `save` fails.
  const optimistic = useCallback(async (updates: DurableConfigUpdates, save: () => Promise<DurableConfigUpdateResult | void>) => {
    if (!projectPath || !key) throw new Error('No project folder for this agent');
    // Only the fields this write touches roll back, so a failure doesn't undo another row's save.
    const saved = (configRef.current ?? {}) as unknown as Record<string, unknown>;
    const before = Object.fromEntries(Object.keys(updates).map((k) => [k, saved[k] ?? null])) as DurableConfigUpdates;
    const apply = (u: DurableConfigUpdates) => setState((s) => {
      // A config that failed to load still shows what was saved.
      if (s.key !== key) return s;
      return { ...s, config: applyUpdates(s.config, u) };
    });
    apply(updates);
    let result: DurableConfigUpdateResult | void;
    try {
      result = await save();
    } catch (err) {
      apply(before);
      throw err;
    }
    // The plain save resolves with nothing; only a typed failure is a result.
    if (result && !result.ok) apply(before);
    return result;
  }, [projectPath, key]);

  const update = useCallback(async (updates: DurableConfigUpdates): Promise<void> => {
    await optimistic(updates, () => window.clubhouse.agent.updateDurableConfig(projectPath as string, agentId, updates));
  }, [optimistic, projectPath, agentId]);
  const updateResult = useCallback(async (updates: DurableConfigUpdates): Promise<DurableConfigUpdateResult> => {
    if (!projectPath || !key) return { ok: false, kind: 'unclassified', message: 'No project folder for this agent' };
    // The typed save always resolves with a result.
    return await optimistic(updates, () => window.clubhouse.agent.updateDurableConfigResult(projectPath, agentId, updates)) as DurableConfigUpdateResult;
  }, [optimistic, projectPath, agentId, key]);

  return { config: current?.config ?? null, loaded: current?.loaded ?? false, update, updateResult };
}
