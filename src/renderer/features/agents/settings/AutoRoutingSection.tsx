import { useEffect, useState } from 'react';
import {
  DURABLE_AUTO_DEFAULT_LEVEL,
  formatAutoSwitchSummary,
  normalizeDurableAgentAutoRouting,
  type DurableAgentAutoRouting,
  type DurableAgentAutoSwitchRecord,
} from '../../../../shared/agent-auto-routing';
import { AUTO_LEVELS, isAutoCandidateProvider, type AutoLevel } from '../../../../shared/helper-routing';
import { providerDescriptor } from '../../../../shared/providers/descriptors';
import { Field, SectionHeading, selectClass } from '../agentSettingsUi';

const LEVEL_LABELS: Readonly<Record<AutoLevel, string>> = {
  minimum: 'Minimum',
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
  maximum: 'Maximum',
};

export interface AutoRoutingProviderOption {
  id: string;
  displayName: string;
}

function defaultOrder(
  currentProvider: string,
  options: readonly AutoRoutingProviderOption[],
): string[] {
  const candidates = options.filter((o) => isAutoCandidateProvider(o.id)).map((o) => o.id);
  if (isAutoCandidateProvider(currentProvider) && candidates.includes(currentProvider)) {
    return [currentProvider, ...candidates.filter((id) => id !== currentProvider)];
  }
  return candidates;
}

/**
 * Minimal, plain opt-in Auto provider routing controls for local durable agents (#4766).
 * Live-editable so the user can pause, reorder, or pin at any time.
 */
export function AutoRoutingSection({
  projectPath,
  agentId,
  currentProvider,
  providerOptions,
  refreshKey = 0,
}: {
  projectPath: string;
  agentId: string;
  currentProvider: string;
  providerOptions: readonly AutoRoutingProviderOption[];
  refreshKey?: number;
}) {
  const [config, setConfig] = useState<DurableAgentAutoRouting | null>(null);
  const [lastSwitch, setLastSwitch] = useState<DurableAgentAutoSwitchRecord | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const candidateOptions = providerOptions.filter((o) => isAutoCandidateProvider(o.id));
  const labelOf = (id: string) =>
    candidateOptions.find((o) => o.id === id)?.displayName
    ?? providerDescriptor(id)?.displayName
    ?? id;

  useEffect(() => {
    let alive = true;
    void window.clubhouse.agent.getDurableConfig(projectPath, agentId).then((saved) => {
      if (!alive) return;
      setConfig(normalizeDurableAgentAutoRouting(saved?.autoRouting));
      setLastSwitch(saved?.lastAutoSwitch ?? null);
    }).catch(() => {
      // telemetry-exempt: defaults to off in UI if config cannot be read.
    });
    return () => { alive = false; };
  }, [projectPath, agentId, refreshKey]);

  const commit = async (next: DurableAgentAutoRouting) => {
    setSaving(true);
    setError(null);
    const prev = config;
    setConfig(next);
    try {
      await window.clubhouse.agent.updateDurableConfig(projectPath, agentId, { autoRouting: next });
    } catch (err) {
      setConfig(prev);
      setError(err instanceof Error ? err.message : 'Could not save Auto routing settings.');
    } finally {
      setSaving(false);
    }
  };

  const enabled = config?.enabled === true;
  const paused = config?.paused === true;
  const order = config?.providerOrder?.length
    ? config.providerOrder
    : defaultOrder(currentProvider, candidateOptions);
  const level: AutoLevel = config?.level ?? DURABLE_AUTO_DEFAULT_LEVEL;
  const availableToAdd = candidateOptions.filter((o) => !order.includes(o.id));

  const toggleEnabled = () => {
    if (enabled) {
      void commit({
        ...(config ?? { enabled: false }),
        enabled: false,
      });
    } else {
      void commit({
        ...(config ?? {}),
        enabled: true,
        providerOrder: config?.providerOrder?.length ? config.providerOrder : defaultOrder(currentProvider, candidateOptions),
        level: config?.level ?? DURABLE_AUTO_DEFAULT_LEVEL,
      });
    }
  };

  const togglePaused = () => {
    if (!config) return;
    void commit({ ...config, enabled: true, paused: !paused });
  };

  const changeLevel = (nextLevel: AutoLevel) => {
    void commit({
      ...(config ?? { enabled: true }),
      enabled: true,
      providerOrder: order,
      level: nextLevel,
    });
  };

  const moveProvider = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    const nextOrder = [...order];
    [nextOrder[index], nextOrder[target]] = [nextOrder[target], nextOrder[index]];
    void commit({
      ...(config ?? { enabled: true }),
      enabled: true,
      providerOrder: nextOrder,
      level,
    });
  };

  const removeProvider = (id: string) => {
    const nextOrder = order.filter((p) => p !== id);
    if (nextOrder.length === 0) return;
    void commit({
      ...(config ?? { enabled: true }),
      enabled: true,
      providerOrder: nextOrder,
      level,
    });
  };

  const addProvider = (id: string) => {
    if (!id || order.includes(id)) return;
    void commit({
      ...(config ?? { enabled: true }),
      enabled: true,
      providerOrder: [...order, id],
      level,
    });
  };

  const pinProvider = () => {
    void commit({
      ...(config ?? { enabled: false }),
      enabled: false,
      paused: false,
      providerOrder: order,
      level,
    });
  };

  return (
    <>
      <SectionHeading
        title="Auto provider routing"
        sub="Opt-in failover on fresh wake and safe points when quota runs low"
      />
      <Field
        label="Auto provider routing"
        htmlFor="agent-settings-auto-routing-enabled"
        help="Off by default. Pinned provider and model settings stay saved."
      >
        <label className="inline-flex items-center gap-2 text-xs text-ctp-text cursor-pointer">
          <input
            id="agent-settings-auto-routing-enabled"
            type="checkbox"
            checked={enabled}
            disabled={saving}
            onChange={toggleEnabled}
          />
          <span>Enable Auto provider routing</span>
        </label>
      </Field>
      {enabled && (
        <>
          <Field
            label="Pause switching"
            htmlFor="agent-settings-auto-routing-paused"
            help="Hold automatic switches without losing your provider order."
          >
            <label className="inline-flex items-center gap-2 text-xs text-ctp-text cursor-pointer">
              <input
                id="agent-settings-auto-routing-paused"
                type="checkbox"
                checked={paused}
                disabled={saving}
                onChange={togglePaused}
              />
              <span>Pause Auto switching</span>
            </label>
          </Field>
          <Field
            label="Preset level"
            htmlFor="agent-settings-auto-routing-level"
            help="Uses Smart routing presets to pick the model and effort for each candidate provider."
          >
            <select
              id="agent-settings-auto-routing-level"
              value={level}
              disabled={saving}
              onChange={(e) => changeLevel(e.target.value as AutoLevel)}
              className={selectClass}
            >
              {AUTO_LEVELS.map((lvl) => (
                <option key={lvl} value={lvl}>{LEVEL_LABELS[lvl]}</option>
              ))}
            </select>
          </Field>
          <Field
            label="Provider order"
            help="Highest preference first. Switches only at safe points with no pending approvals."
          >
            <div className="flex flex-col gap-1.5" data-testid="agent-auto-routing-order">
              {order.map((id, idx) => {
                const name = labelOf(id);
                return (
                  <div
                    key={id}
                    className="flex items-center justify-between gap-2 px-2 py-1 rounded border border-surface-1 text-xs text-ctp-text"
                  >
                    <span>{idx + 1}. {name}</span>
                    <span className="flex items-center gap-1">
                      <button
                        type="button"
                        aria-label={`Move ${name} up`}
                        disabled={saving || idx === 0}
                        onClick={() => moveProvider(idx, -1)}
                        className="px-1.5 py-0.5 text-xs text-ctp-subtext0 hover:text-ctp-text disabled:opacity-40"
                      >
                        Up
                      </button>
                      <button
                        type="button"
                        aria-label={`Move ${name} down`}
                        disabled={saving || idx === order.length - 1}
                        onClick={() => moveProvider(idx, 1)}
                        className="px-1.5 py-0.5 text-xs text-ctp-subtext0 hover:text-ctp-text disabled:opacity-40"
                      >
                        Down
                      </button>
                      {order.length > 1 && (
                        <button
                          type="button"
                          aria-label={`Remove ${name}`}
                          disabled={saving}
                          onClick={() => removeProvider(id)}
                          className="px-1.5 py-0.5 text-xs text-ctp-subtext0 hover:text-ctp-text disabled:opacity-40"
                        >
                          Remove
                        </button>
                      )}
                    </span>
                  </div>
                );
              })}
              {availableToAdd.length > 0 && (
                <select
                  aria-label="Add provider to order"
                  value=""
                  disabled={saving}
                  onChange={(e) => addProvider(e.target.value)}
                  className={selectClass}
                >
                  <option value="">Add provider…</option>
                  {availableToAdd.map((o) => (
                    <option key={o.id} value={o.id}>{o.displayName}</option>
                  ))}
                </select>
              )}
              <div className="pt-1">
                <button
                  type="button"
                  disabled={saving}
                  onClick={pinProvider}
                  className="text-xs text-ctp-subtext0 hover:text-ctp-text underline"
                >
                  Pin provider
                </button>
              </div>
            </div>
          </Field>
        </>
      )}
      {lastSwitch && (
        <p className="text-xs text-ctp-subtext0 mt-1" data-testid="agent-auto-routing-last-switch">
          {formatAutoSwitchSummary(lastSwitch)}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-ctp-error mt-1">
          {error}
        </p>
      )}
    </>
  );
}
