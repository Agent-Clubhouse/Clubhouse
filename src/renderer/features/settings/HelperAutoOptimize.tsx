/** Auto-optimize: presets suggested from a benchmark, shown as before and after. Only Apply saves them. */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  type AutoOptimizeChange, type AutoOptimizeIneligibleReason, autoOptimizePreview, type AutoOptimizeProposal, BUNDLED_BENCHMARK_CATALOG,
  computeAutoOptimizeProposal,
} from '../../../shared/helper-benchmarks';
import type { ProviderRoutingView } from '../../../shared/helper-routing';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { settingsHelp } from './SettingsLayout';
import { orderedProviders, providerName } from './helper-auto-pick';
import { choiceName, formatCost, formatSuccess, number, TIERS, UNAVAILABLE } from './helper-chart-text';

const INELIGIBLE_REASON: Record<AutoOptimizeIneligibleReason, string> = {
  inactive: 'it’s turned off or not available',
  not_editable: 'its presets can’t be edited here',
  no_live_models: 'its live model list isn’t available',
};
export const AUTO_OPTIMIZE_PENDING = 'Previewing Auto-optimize. Nothing is saved yet.';
const signed = (value: number, text: string) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${text}`;

/**
 * Auto-optimize for a page that edits presets. It only computes from what the
 * page already loaded. While `open`, the proposal follows the selected
 * benchmark and the presets, so what is shown is always what would be saved.
 * `scope` limits it to one CLI, while the page tunes only that one.
 */
export function useAutoOptimize(providers: Readonly<Record<string, ProviderRoutingView>> | undefined, scope?: string) {
  const { benchmarks } = BUNDLED_BENCHMARK_CATALOG;
  const [open, setOpen] = useState(false);
  const [benchmarkId, setBenchmarkId] = useState(benchmarks[0].id);
  const proposals = useMemo(() => {
    const all = providers ? orderedProviders(providers) : [];
    const scoped = all.filter(([provider]) => provider === scope);
    const entries = scoped.length ? scoped : all;
    return new Map(benchmarks.map((item): [string, AutoOptimizeProposal] => [item.id, computeAutoOptimizeProposal(item, entries)]));
  }, [benchmarks, providers, scope]);
  const benchmark = benchmarks.find(({ id }) => id === benchmarkId) ?? benchmarks[0];
  const proposal = open ? proposals.get(benchmark.id) : undefined;
  const preview = useMemo(() => (proposal ? autoOptimizePreview(proposal) : undefined), [proposal]);
  return {
    open, setOpen, benchmark, benchmarkId, setBenchmarkId, proposal, preview,
    canOptimize: [...proposals.values()].some((item) => item.providers.length > 0),
    /** The selected benchmark suggests at least one change. */
    hasSuggestion: !!proposals.get(benchmark.id)?.hasChanges,
  };
}

function ChangeRow({ provider, change, metricLabel }: { provider: string; change: AutoOptimizeChange; metricLabel: string }) {
  const { tier, before, after, beforeEntry, afterEntry, costDeltaUsd, scoreDeltaPp, follows, keepsCurrent } = change;
  return (
    <li data-testid={`helper-optimize-${provider}-${tier}`} className="border-t border-surface-1 py-1.5">
      <p className="break-words text-ctp-text">
        <span className={textRole.emphasis}>{TIERS[tier]}</span>: {before ? choiceName(before.model, before.effort) : UNAVAILABLE}
        <span aria-hidden="true"> → </span><span className="sr-only"> changes to </span>
        {choiceName(after.model, after.effort)}
      </p>
      <p className="text-ctp-subtext0">
        {metricLabel}: {formatSuccess(beforeEntry)} → {formatSuccess(afterEntry)}
        {scoreDeltaPp !== null && ` (${signed(scoreDeltaPp, `${number.format(Math.abs(scoreDeltaPp))} pp`)})`}
        {' · Approx. cost/task: '}{formatCost(beforeEntry?.costUsdPerTask)} → {formatCost(afterEntry.costUsdPerTask)}
        {costDeltaUsd !== null && ` (${signed(costDeltaUsd, formatCost(Math.abs(costDeltaUsd)))})`}
      </p>
      {follows && <p className="text-ctp-subtext0">Still follows {TIERS[follows]}.</p>}
      {keepsCurrent && <p className="text-ctp-subtext0">Keeps this model, saved as its own choice instead of following another tier.</p>}
    </li>
  );
}

/** The Auto-optimize button and its before and after review. Only Apply saves. */
export function AutoOptimizeControls({ optimize, disabled, busy, error, onApply }: {
  optimize: ReturnType<typeof useAutoOptimize>;
  /** Opening is off, because something else is being edited. */
  disabled?: boolean;
  busy: boolean;
  error?: string | null;
  onApply: () => void;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const { open, setOpen, benchmark, proposal, canOptimize } = optimize;
  const shown = !!proposal;
  useEffect(() => {
    if (shown) heading.current?.focus();
    else if (wasOpen.current) trigger.current?.focus();
    wasOpen.current = shown;
  }, [shown]);
  const changed = proposal?.providers.filter(({ changes }) => changes.length > 0) ?? [];
  const names = (ids: readonly string[]) => ids.map(providerName).join(', ');
  return (
    <div className={`mb-3 space-y-2 ${textRole.compact}`}>
      <div className="flex items-center gap-2.5">
        <p className={`${settingsHelp} min-w-0 flex-1`}>
          {canOptimize ? 'Suggests presets from the selected benchmark, using only models your CLIs offer. You review the changes before anything is saved.'
            : 'Auto-optimize needs a CLI that is turned on, with a live model list that includes benchmarked models.'}
        </p>
        <Button ref={trigger} disabled={disabled || busy || open || !canOptimize} aria-expanded={shown} onClick={() => setOpen(true)} data-testid="helper-optimize">
          Auto-optimize
        </Button>
      </div>
      {proposal && (
        <section role="region" aria-labelledby={headingId} data-testid="helper-optimize-preview" className="space-y-2 rounded-md border border-surface-1 bg-surface-0 p-2.5"
          onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setOpen(false); }}>
          <h4 id={headingId} ref={heading} tabIndex={-1} className={`${textRole.sectionTitle} focus:outline-none`}>Review Auto-optimize changes</h4>
          <p className={settingsHelp}>
            {benchmark.name} {benchmark.version}.
            {proposal.hasChanges ? ' Nothing is saved until you apply. The chart shows the proposed presets over the current ones.'
              : proposal.providers.length ? ' These presets already match the suggestion, so there is nothing to change.'
                : ' It has no results for the models your CLIs offer, so there is nothing to suggest. Try another benchmark.'}
          </p>
          {changed.map(({ provider, changes }) => (
            <div key={provider}>
              <h5 className={`${textRole.subheading} text-ctp-text`}>{providerName(provider)}</h5>
              <ul aria-label={`${providerName(provider)} changes`}>
                {changes.map((change) => <ChangeRow key={change.tier} provider={provider} change={change} metricLabel={benchmark.metricLabel} />)}
              </ul>
            </div>
          ))}
          <ul className="text-ctp-subtext0" data-testid="helper-optimize-notes">
            {proposal.unchangedProviders.length > 0 && <li>Already optimal: {names(proposal.unchangedProviders)}.</li>}
            {proposal.unbenchmarkedProviders.length > 0 && <li>Not benchmarked here, so left unchanged: {names(proposal.unbenchmarkedProviders)}.</li>}
            {proposal.ineligibleProviders.map(({ provider, reason }) => (
              <li key={provider}>Left unchanged: {providerName(provider)}, because {INELIGIBLE_REASON[reason]}.</li>
            ))}
          </ul>
          {error && <p className="text-ctp-error" role="alert" data-testid="helper-presets-error">{error}</p>}
          <div className="flex gap-2">
            <Button kind="primary" disabled={busy || !proposal.hasChanges} onClick={onApply} data-testid="helper-optimize-apply">Apply</Button>
            <Button disabled={busy} onClick={() => setOpen(false)} data-testid="helper-optimize-cancel">Cancel</Button>
          </div>
        </section>
      )}
    </div>
  );
}
