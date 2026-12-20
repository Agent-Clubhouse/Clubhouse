import { useMemo } from 'react';
import type {
  AntigravityByteBudgetPreview,
  InertManagedPartSummary,
  ManagedNativeInputPreflightReport,
  ManagedPluginProjectionSummary,
  ManagedPluginSelection,
} from '../../../shared/managed-agents-types';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { useManagedPlugins } from './managedApi';

function formatBytes(n: number): string {
  return n.toLocaleString('en-US');
}

/**
 * Live Antigravity 24,000-byte UTF-8 per-file instruction budget banner (#5893, #6004).
 * Highlights exact UTF-8 byte count (multi-byte non-ASCII characters count by UTF-8 bytes,
 * not JS string length) and surfaces actionable remediation before save/create/apply.
 */
export function AntigravityBudgetBanner({ budget, testId = 'antigravity-budget-banner' }: {
  budget: AntigravityByteBudgetPreview | undefined;
  testId?: string;
}) {
  if (!budget) return null;
  const overBy = budget.bytes - budget.maxBytes;
  return (
    <div
      data-testid={testId}
      role={budget.fits ? 'status' : 'alert'}
      className={`rounded-md border px-3 py-2 text-xs flex flex-col gap-1 ${
        budget.fits
          ? 'border-surface-1 bg-ctp-mantle text-ctp-subtext1'
          : 'border-ctp-error/50 bg-ctp-error/10 text-ctp-error'
      }`}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium text-ctp-text">Antigravity instruction budget ({budget.file})</span>
        <span className="font-mono" data-testid={`${testId}-count`}>
          {formatBytes(budget.bytes)} / {formatBytes(budget.maxBytes)} bytes (UTF-8)
        </span>
        {budget.fits ? (
          <span className="px-1.5 py-0.5 rounded text-[11px] bg-ctp-success/15 text-ctp-success">
            Within limit
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded text-[11px] bg-ctp-error/20 text-ctp-error font-medium">
            Exceeds Antigravity limit by {formatBytes(overBy)} byte{overBy === 1 ? '' : 's'}
          </span>
        )}
        {budget.estimated && (
          <span className="text-[11px] text-ctp-overlay1">(template estimate; wildcards expand per agent)</span>
        )}
      </div>
      {!budget.fits && (
        <p className="text-xs text-ctp-error" data-testid={`${testId}-remediation`}>
          Saving or creating is refused while over 24,000 UTF-8 bytes. Unselect a plugin, exclude plugin rules, or trim instruction blocks. Clubhouse never cuts text to fit.
        </p>
      )}
      {budget.contributions.length > 0 && (
        <ul className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-ctp-overlay1">
          {budget.contributions.map((c) => (
            <li key={`${c.source}:${c.id}`} className="font-mono">
              {c.name}: {formatBytes(c.bytes)} B
            </li>
          ))}
        </ul>
      )}

      {onSave && draftDirty && (
        <div className="flex items-center gap-2 pt-1" data-testid="managed-plugins-draft-actions">
          <Button
            kind="primary"
            onClick={onSave}
            disabled={disabled || saving || !canSave}
            data-testid="managed-plugins-save"
          >
            {saving ? 'Saving…' : 'Save plugin changes'}
          </Button>
          {onDiscard && (
            <Button
              kind="quiet"
              onClick={onDiscard}
              disabled={disabled || saving}
              data-testid="managed-plugins-discard"
            >
              Discard
            </Button>
          )}
          <span className="text-xs text-ctp-overlay1">
            {canSave ? 'Unsaved plugin selection changes.' : 'Resolve blocked items above before saving.'}
          </span>
        </div>
      )}
    </div>
  );
}

/** Surfaces canonical plugin projection diagnostics and native auto-discovery preflight findings. */
export function PluginProjectionDiagnostics({ projection, nativePreflight }: {
  projection?: ManagedPluginProjectionSummary;
  nativePreflight?: ManagedNativeInputPreflightReport;
}) {
  const hasReasons = (projection?.reasons.length ?? 0) > 0;
  const hasPreflight = (nativePreflight?.findings.length ?? 0) > 0;
  if (!hasReasons && !hasPreflight) return null;

  return (
    <div className="flex flex-col gap-2" data-testid="managed-projection-diagnostics">
      {hasReasons && projection && (
        <div role="alert" className="rounded-md border border-ctp-error/40 bg-ctp-error/10 px-3 py-2 text-xs text-ctp-error" data-testid="managed-projection-reasons">
          <div className="font-medium mb-1">Projection blocked ({projection.reasons.length})</div>
          <ul className="list-disc pl-4 flex flex-col gap-0.5">
            {projection.reasons.map((r, i) => (
              <li key={`${r.code}:${i}`}>{r.message}</li>
            ))}
          </ul>
        </div>
      )}
      {hasPreflight && nativePreflight && (
        <div
          role={nativePreflight.status === 'refused' ? 'alert' : 'status'}
          data-testid="managed-native-preflight"
          className={`rounded-md border px-3 py-2 text-xs ${
            nativePreflight.status === 'refused'
              ? 'border-ctp-error/40 bg-ctp-error/10 text-ctp-error'
              : 'border-ctp-warning/40 bg-ctp-warning/10 text-ctp-warning'
          }`}
        >
          <div className="font-medium mb-1">
            Native workspace files ({nativePreflight.status})
          </div>
          {nativePreflight.refusalMessage && <p className="mb-1">{nativePreflight.refusalMessage}</p>}
          <ul className="list-disc pl-4 flex flex-col gap-0.5">
            {nativePreflight.findings.map((f) => (
              <li key={`${f.family}:${f.relativePath}`}>
                <span className="font-mono">{f.relativePath}</span> ({f.action}): {f.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * Plugin selection list for ManagedBuilder (existing agent, new agent, or template) (#6004 Phase 1).
 * Toggles imported plugins on/off, displays active skills/always-on rule counts, explicitly badges
 * inert Phase 1 constituents with per-constituent exclusion checkboxes, and surfaces projection diagnostics.
 */
export function PluginSelectionSection({ selections, onChange, projection, antigravityBudget, showAntigravityBudget, disabled, draftDirty, saving, canSave = true, onSave, onDiscard }: {
  selections: ManagedPluginSelection[];
  onChange: (next: ManagedPluginSelection[]) => void;
  projection?: ManagedPluginProjectionSummary;
  antigravityBudget?: AntigravityByteBudgetPreview;
  showAntigravityBudget?: boolean;
  disabled?: boolean;
  /** Existing-agent mode: true when local plugin/exclusion edits have not been committed yet. */
  draftDirty?: boolean;
  saving?: boolean;
  canSave?: boolean;
  onSave?: () => void;
  onDiscard?: () => void;
}) {
  const { value: plugins, error } = useManagedPlugins(true);

  const selectionById = useMemo(
    () => new Map(selections.map((s) => [s.id, s])),
    [selections],
  );

  const togglePlugin = (plugin: InertManagedPartSummary, enabled: boolean) => {
    const existing = selectionById.get(plugin.id);
    if (enabled) {
      if (existing) {
        onChange(selections.map((s) => (s.id === plugin.id ? { ...s, enabled: true } : s)));
      } else {
        onChange([...selections, { id: plugin.id, enabled: true, excludedConstituents: [] }]);
      }
    } else if (existing) {
      onChange(selections.filter((s) => s.id !== plugin.id));
    }
  };

  const toggleExclusion = (pluginId: string, constituentKey: string, excluded: boolean) => {
    onChange(selections.map((s) => {
      if (s.id !== pluginId) return s;
      const nextExcluded = excluded
        ? (s.excludedConstituents.includes(constituentKey) ? s.excludedConstituents : [...s.excludedConstituents, constituentKey])
        : s.excludedConstituents.filter((k) => k !== constituentKey);
      return { ...s, excludedConstituents: nextExcluded };
    }));
  };

  const receiptsByPlugin = useMemo(() => {
    const map = new Map<string, ManagedPluginProjectionSummary['constituents']>();
    for (const c of projection?.constituents ?? []) {
      const list = map.get(c.pluginId) ?? [];
      list.push(c);
      map.set(c.pluginId, list);
    }
    return map;
  }, [projection]);

  const inertByPlugin = useMemo(() => {
    const map = new Map<string, ManagedPluginProjectionSummary['inertConstituents']>();
    for (const item of projection?.inertConstituents ?? []) {
      const list = map.get(item.pluginId) ?? [];
      list.push(item);
      map.set(item.pluginId, list);
    }
    return map;
  }, [projection]);

  return (
    <div data-testid="managed-plugins-builder" className="flex flex-col gap-3">
      <p className="text-xs text-ctp-overlay1">
        Toggle imported managed plugins on or off. Phase 1 delivers skills and always-on rules across all providers;
        scoped rules, bundled MCPs, and hooks remain inert and must be excluded explicitly if present.
      </p>

      {showAntigravityBudget && <AntigravityBudgetBanner budget={antigravityBudget} />}
      <PluginProjectionDiagnostics projection={projection} />
      {error && <p role="alert" className="text-xs text-ctp-error">{error}</p>}

      {plugins === null && !error && <p className="text-xs text-ctp-overlay1">Loading plugins…</p>}
      {plugins !== null && plugins.length === 0 && (
        <p className="text-xs text-ctp-overlay1" data-testid="managed-plugins-empty">
          No managed plugins imported yet. Import one from Settings › Agent parts › Plugins.
        </p>
      )}

      {plugins && plugins.length > 0 && (
        <ul className="rounded-md border border-surface-0" data-testid="managed-plugins-list">
          {plugins.map((plugin) => {
            const sel = selectionById.get(plugin.id);
            const isOn = sel?.enabled === true;
            const receipts = receiptsByPlugin.get(plugin.id) ?? [];
            const inertItems = inertByPlugin.get(plugin.id) ?? [];
            const activeSkillsCount = receipts.filter((c) => c.constituentKind === 'skill' && c.compatibility === 'supported').length;
            const activeRulesCount = receipts.filter((c) => c.constituentKind === 'rule' && c.compatibility === 'supported').length;
            const totalConstituents = plugin.projection.kind === 'plugin' ? plugin.projection.constituents.length : 0;

            return (
              <li
                key={plugin.id}
                data-testid={`managed-plugin-item-${plugin.id}`}
                className="flex flex-col gap-2 px-3 py-2.5 border-b border-surface-0 last:border-b-0"
              >
                <div className="flex items-center gap-3">
                  <Toggle
                    checked={isOn}
                    disabled={disabled}
                    onChange={(next) => togglePlugin(plugin, next)}
                    aria-label={`Use plugin ${plugin.name}`}
                    data-testid={`managed-plugin-toggle-${plugin.id}`}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="text-[13px] text-ctp-text font-medium truncate">{plugin.name}</div>
                    <div className="text-xs text-ctp-overlay1">
                      {isOn && receipts.length > 0
                        ? `Active in Phase 1: ${activeSkillsCount} skill${activeSkillsCount === 1 ? '' : 's'}, ${activeRulesCount} always-on rule${activeRulesCount === 1 ? '' : 's'}`
                        : `${totalConstituents} constituent${totalConstituents === 1 ? '' : 's'} · immutable snapshot r${plugin.revision}`}
                    </div>
                  </div>
                </div>

                {isOn && inertItems.length > 0 && (
                  <div
                    data-testid={`managed-plugin-inert-${plugin.id}`}
                    className="ml-9 rounded border border-ctp-warning/30 bg-ctp-warning/5 px-2.5 py-2 flex flex-col gap-1.5 text-xs"
                  >
                    <div className="font-medium text-ctp-warning">
                      Inert in Phase 1 ({inertItems.length} constituent{inertItems.length === 1 ? '' : 's'} not activated)
                    </div>
                    {inertItems.map((item) => (
                      <label key={item.constituentKey} className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={sel?.excludedConstituents.includes(item.constituentKey) ?? false}
                          disabled={disabled}
                          onChange={(e) => toggleExclusion(plugin.id, item.constituentKey, e.target.checked)}
                          aria-label={`Exclude inert ${item.kind} ${item.constituentKey}`}
                        />
                        <span className="flex-1 min-w-0">
                          <span className="font-mono text-ctp-text">{item.constituentKey}</span>{' '}
                          <span className="px-1 py-0.5 rounded text-[10px] bg-ctp-warning/15 text-ctp-warning">
                            Inert {item.kind}
                          </span>
                          <span className="block text-[11px] text-ctp-subtext0">{item.message}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {onSave && draftDirty && (
        <div className="flex items-center gap-2 pt-1" data-testid="managed-plugins-draft-actions">
          <Button
            kind="primary"
            onClick={onSave}
            disabled={disabled || saving || !canSave}
            data-testid="managed-plugins-save"
          >
            {saving ? 'Saving…' : 'Save plugin changes'}
          </Button>
          {onDiscard && (
            <Button
              kind="quiet"
              onClick={onDiscard}
              disabled={disabled || saving}
              data-testid="managed-plugins-discard"
            >
              Discard
            </Button>
          )}
          <span className="text-xs text-ctp-overlay1">
            {canSave ? 'Unsaved plugin selection changes.' : 'Resolve blocked items above before saving.'}
          </span>
        </div>
      )}
    </div>
  );
}
