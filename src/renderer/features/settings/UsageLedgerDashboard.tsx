import { useEffect, useId, useRef, useState } from 'react';
import {
  isUsageIdentifier, USAGE_DIMENSIONS, USAGE_LEDGER_PROVIDERS, USAGE_RETENTION,
  type UsageBackfillProgress, type UsageBackfillProviderResult, type UsageBackfillState, type UsageDashboard,
  type UsageDimension, type UsageInsights, type UsageInsightsQuery, type UsageLedgerCommand, type UsageTimeframe,
} from '../../../shared/usage-ledger';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { textRole } from '../../components/typography';
import { SettingsSection, settingsHelp, settingsInput } from './SettingsLayout';
import { plural } from './usage-format';
import { providerName, useUsageNames } from './usage-names';
import { DIMENSION_LABELS, UsageBreakdowns } from './UsageSessions';
import { TokenTimeline } from './UsageTimeline';

const TIMEFRAME_LABELS: Record<UsageTimeframe, string> = {
  today: 'Today', '7d': '7d', '30d': '30d', '90d': '90d', ytd: 'YTD', all: 'All time',
};
const CACHE_LABELS = {
  anthropic_additive: 'Anthropic additive',
  openai_inclusive: 'OpenAI inclusive',
  unknown: 'Semantics unreported',
};
const BACKFILL_STATUS = {
  complete: 'scanned',
  partial: 'partial scan',
  skipped: 'skipped',
  unavailable: 'unavailable',
};
const BACKFILL_REASON: Record<NonNullable<UsageBackfillProviderResult['reason']>, string> = {
  no_source: 'no local history found',
  no_usage_events: 'no eligible usage events found',
  unsupported_format: 'local format unsupported',
  bounded_or_unreadable: 'some files unreadable or skipped',
  logging_disabled: 'usage recording is disabled',
  cancelled: 'scan cancelled before completion',
};
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat();
const ratio = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const currency = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const value = (n: number | null): string => n === null ? '—' : compact.format(n);
const percentage = (n: number | null): string => n === null ? '—' : ratio.format(n);
const tile = 'min-w-0 rounded-md border border-surface-1 bg-ctp-mantle p-3';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${whole.format(bytes)} B`;
}

function formatBackfillProgress(progress: UsageBackfillProgress): string {
  if (progress.phase === 'cancelling') {
    return `Cancelling scan… ${whole.format(progress.turnsImported)} ${progress.turnsImported === 1 ? 'turn' : 'turns'} imported so far`;
  }
  if (progress.phase === 'indexing') {
    return 'Indexing existing usage ledger…';
  }
  const target = progress.provider ? providerName(progress.provider) : 'local history';
  const action = progress.phase === 'writing' ? 'Writing' : 'Scanning';
  const files = `${whole.format(progress.filesScanned)} ${progress.filesScanned === 1 ? 'file' : 'files'}`;
  const turns = `${whole.format(progress.turnsImported)} ${progress.turnsImported === 1 ? 'turn' : 'turns'} imported`;
  return `${action} ${target}: ${files} (${formatBytes(progress.bytesScanned)}) · ${turns}`;
}

function CacheEfficiency({ insights }: { insights: UsageInsights }) {
  return (
    <div className={tile}>
      <h4 className={textRole.label}>Cache efficiency</h4>
      <details className={`${settingsHelp} my-1`}>
        <summary>How this is counted</summary>
        <p>Anthropic input adds cache reads and writes to uncached input. OpenAI input already includes cache reads. Rates use turns with the relevant counts reported.</p>
      </details>
      {insights.cache.length === 0 && <p className={settingsHelp}>No cache counts for this selection.</p>}
      {insights.cache.map(({ semantics, totals }) => (
        <div key={semantics} className={`flex flex-wrap justify-between gap-x-3 gap-y-1 border-t border-surface-1 pt-2 mt-2 ${textRole.compact}`}>
          <span>{CACHE_LABELS[semantics]}</span>
          <span>Hit {percentage(totals.cacheHitRatio)} · Write {percentage(totals.cacheWriteRatio)} · {value(totals.cacheWrite)} written</span>
        </div>
      ))}
    </div>
  );
}

/** Why the headline totals are short of everything used, shortest first. Empty when nothing is known to be missing. */
function coverageGaps(insights: UsageInsights, backfill: UsageBackfillState | null | undefined, provider: string | undefined): string[] {
  const { totals } = insights;
  const gaps = (backfill?.providers ?? []).filter((row) => !provider || row.provider === provider).flatMap((row) => {
    const name = providerName(row.provider);
    if (row.status === 'partial') {
      const detail = row.reason === 'cancelled'
        ? ' (cancelled)'
        : row.reason === 'bounded_or_unreadable'
          ? ' (capped or unreadable)'
          : '';
      return [`${name} scan partial${detail}`];
    }
    if (row.status !== 'skipped') return [];
    if (row.reason === 'unsupported_format') return [`${name} not imported (unsupported format)`];
    return row.reason === 'logging_disabled' ? [`${name} not scanned (recording off)`] : [];
  });
  if (insights.partialHistory) gaps.push('recording may have gaps in this period');
  if (totals.unreportedTurns > 0) gaps.push(`${plural(totals.unreportedTurns, 'turn')} without tokens`);
  if (totals.partialTurns > 0) gaps.push(`${plural(totals.partialTurns, 'turn')} with partial counts`);
  if (backfill?.skippedLedgerLines) gaps.push(`${plural(backfill.skippedLedgerLines, 'malformed ledger row')} skipped`);
  return gaps;
}

/** What the turn and cost figures are counted over. */
function TurnMath({ insights }: { insights: UsageInsights }) {
  const { totals, coverageStart, partialHistory } = insights;
  const uncosted = totals.turns - totals.costReportedTurns;
  return (
    <div className={settingsHelp} data-testid="usage-turn-math">
      {totals.turns > 0 && (
        <p>
          Tokens per turn divides by the {totals.pairedTurns} of {plural(totals.turns, 'counted turn')} that reported both input and output.
          {totals.unreportedTurns > 0 && ` ${plural(totals.unreportedTurns, 'turn')} had no reported tokens.`}
          {totals.partialTurns > 0 && ` ${plural(totals.partialTurns, 'turn')} reported partial counts.`}
        </p>
      )}
      {totals.costUsdEquiv !== null && totals.costUsdPerTurn !== null ? (
        <p>
          Reported cost {currency.format(totals.costUsdEquiv)} covers {totals.costReportedTurns} of {plural(totals.turns, 'turn')}, {currency.format(totals.costUsdPerTurn)} per reported turn.
          {uncosted > 0 && ` The other ${plural(uncosted, 'turn')} reported no cost and ${uncosted === 1 ? 'is' : 'are'} left out, not counted as $0.`}
        </p>
      ) : totals.turns > 0 && <p>No turn in this selection reported a cost.</p>}
      {totals.backfilledTurns > 0 && (
        <p>{plural(totals.backfilledTurns, 'turn')} came from local provider history, where each model request counts as one.</p>
      )}
      {partialHistory && coverageStart && (
        <p>Recording has had no known gap since {new Date(coverageStart).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}.</p>
      )}
    </div>
  );
}

export function UsageLedgerDashboard({ quotaRefreshing, onHistoryChanged }: { quotaRefreshing: boolean; onHistoryChanged?: () => void }) {
  const prefix = useId();
  const [query, setQuery] = useState<UsageInsightsQuery>({ timeframe: '7d' });
  const [draft, setDraft] = useState<UsageInsightsQuery>({});
  const [dashboard, setDashboard] = useState<UsageDashboard>();
  const [lastScan, setLastScan] = useState<UsageBackfillState>();
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [backfillRunning, setBackfillRunning] = useState(false);
  const [backfillProgress, setBackfillProgress] = useState<UsageBackfillProgress | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const manualBackfillRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  /** The filters the figures on screen were read with. */
  const [shownQuery, setShownQuery] = useState<UsageInsightsQuery>();
  const history = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState('');

  useEffect(() => {
    const subscribe = window.clubhouse.app.onUsageBackfillProgress;
    if (!subscribe) return;
    let sawRunning = false;
    return subscribe((progress) => {
      if (progress.running) {
        sawRunning = true;
        setBackfillProgress(progress);
        if (progress.phase === 'cancelling') setCancelling(true);
      } else {
        setBackfillProgress(null);
        setCancelling(false);
        if (sawRunning) {
          sawRunning = false;
          if (!manualBackfillRef.current) setRevision((value) => value + 1);
        }
      }
    });
  }, []);

  useEffect(() => {
    const bridge = window.clubhouse.app.usageLedger;
    if (!bridge) return;
    let current = true;
    setLoading(true);
    setReadError('');
    void bridge({ operation: 'read', query }).then((reply) => {
      if (!current) return;
      setDashboard(reply.dashboard);
      setShownQuery(query);
      setLoading(false);
    }, () => {
      if (!current) return;
      setDashboard(undefined);
      setReadError('Couldn’t read the usage ledger.');
      setLoading(false);
    });
    return () => { current = false; };
  }, [query, revision, quotaRefreshing]);

  const names = useUsageNames(dashboard?.insights);
  if (!window.clubhouse.app.usageLedger) return null;
  const insights = dashboard?.insights;
  const backfill = lastScan ?? dashboard?.backfill;
  // The figures still on screen were read with other filters.
  const stale = loading && !!insights && shownQuery !== query;
  const rows = (field: UsageDimension) => (insights?.breakdowns[field] ?? []).filter(({ id }) => id !== '(unattributed)');
  const label = (field: UsageDimension, id: string): string => {
    if (id === '(unattributed)') return 'Unattributed';
    if (field === 'provider') return providerName(id);
    if (field === 'model') return id;
    // Rows that can't be named are numbered, so two of them stay apart.
    const position = rows(field).findIndex((row) => row.id === id);
    const unlisted = (kind: string) => `Unlisted ${kind}${position < 0 ? '' : ` ${position + 1}`}`;
    if (field === 'projectId') return names.project(id) ?? unlisted('project');
    if (field === 'agentId') return names.agent(id) ?? unlisted('agent');
    const row = rows('sessionId')[position] ?? insights?.outliers.find((o) => o.id === id);
    return row ? names.session(row) : 'Selected session';
  };
  const applied = USAGE_DIMENSIONS.filter((field) => query[field]);
  const gaps = insights ? coverageGaps(insights, backfill, shownQuery?.provider) : [];
  const scanning = backfillRunning || backfillProgress?.running === true;
  const controlsBusy = busy || scanning;

  function update(field: UsageDimension, id: string): void {
    if (id && !isUsageIdentifier(id, field === 'model')) {
      setError(`Enter a valid ${DIMENSION_LABELS[field].toLowerCase()} ID.`);
      return;
    }
    setError('');
    setDraft((before) => ({ ...before, [field]: id }));
    setQuery((before) => {
      const next = { ...before };
      if (id) next[field] = id;
      else delete next[field];
      return next;
    });
  }

  function reset(): void {
    setError('');
    setDraft({});
    setQuery((before) => ({ timeframe: before.timeframe }));
  }

  function showHistory(): void {
    history.current?.scrollIntoView?.({ block: 'nearest' });
    history.current?.focus();
  }

  async function cancelBackfill(): Promise<void> {
    setCancelling(true);
    setError('');
    try {
      const reply = await window.clubhouse.app.usageLedger({ operation: 'cancel_backfill' });
      if (!reply.saved) setCancelling(false);
    } catch {
      // telemetry-exempt: main reports the failure without usage metadata or paths.
      setCancelling(false);
      setError('Couldn’t cancel the usage history scan.');
    }
  }

  async function run(command: UsageLedgerCommand, done: string): Promise<void> {
    const isBackfill = command.operation === 'backfill';
    setBusy(true);
    if (isBackfill) {
      manualBackfillRef.current = true;
      setBackfillRunning(true);
      setCancelling(false);
    }
    setError('');
    setStatus(isBackfill ? 'Scanning local provider history…' : '');
    try {
      const result = await window.clubhouse.app.usageLedger(command);
      if (isBackfill) {
        const cancelled = result.backfill?.providers.some((row) => row.reason === 'cancelled') === true;
        setStatus(result.saved ? (cancelled ? 'Local history scan cancelled. Imported turns were kept.' : done) : '');
        setLastScan(result.backfill);
      } else {
        setStatus(result.saved ? done : '');
      }
      if (command.operation === 'clear') setLastScan(undefined);
      if (result.saved && (command.operation === 'clear' || command.operation === 'retention')) onHistoryChanged?.();
    } catch {
      // telemetry-exempt: main reports the failure without usage metadata or paths.
      setStatus('');
      setError('Couldn’t finish the usage history request.');
    } finally {
      if (isBackfill) {
        manualBackfillRef.current = false;
        setBackfillRunning(false);
        setBackfillProgress(null);
        setCancelling(false);
      }
      setBusy(false);
      if (command.operation !== 'export') setRevision((value) => value + 1);
    }
  }

  return (
    <SettingsSection title="Usage ledger" meta="Local time">
      <div className="flex flex-col gap-2 pb-4">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Ledger timeframe">
          {(Object.entries(TIMEFRAME_LABELS) as [UsageTimeframe, string][]).map(([frame, label]) => (
            <button key={frame} type="button" onClick={() => setQuery((before) => ({ ...before, timeframe: frame }))}
              aria-pressed={query.timeframe === frame}
              className={`rounded-md px-2.5 py-1 border focus-ring ${textRole.compact} ${query.timeframe === frame ? 'bg-surface-1 border-surface-2 text-ctp-text' : 'border-surface-1 text-ctp-subtext0'}`}>
              {label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-2">
          {USAGE_DIMENSIONS.map((field) => (
            <label key={field} className={`min-w-0 ${settingsHelp}`}>
              {DIMENSION_LABELS[field]}
              {field === 'provider' ? (
                <select className={`${settingsInput} block w-full mt-0.5`} value={query.provider ?? ''}
                  onChange={(event) => update('provider', event.target.value)}>
                  <option value="">All</option>
                  {[...new Set<string>([...USAGE_LEDGER_PROVIDERS, ...(query.provider ? [query.provider] : [])])].map((id) => <option key={id} value={id}>{providerName(id)}</option>)}
                </select>
              ) : (
                <>
                  <input className={`${settingsInput} block w-full mt-0.5`} list={`${prefix}-${field}`} value={draft[field] ?? ''}
                    maxLength={128} placeholder="All" onChange={(event) => {
                      const next = event.target.value;
                      setDraft((before) => ({ ...before, [field]: next }));
                      // Picking a suggestion isn't typing: Chromium says so, and it applies at once.
                      const how = (event.nativeEvent as InputEvent).inputType;
                      if ((!how || how === 'insertReplacementText') && rows(field).some((row) => row.id === next)) update(field, next);
                    }}
                    onBlur={(event) => { if (event.target.value.trim() !== (query[field] ?? '')) update(field, event.target.value.trim()); }}
                    onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
                  <datalist id={`${prefix}-${field}`}>
                    {rows(field).map(({ id }) => <option key={id} value={id}>{label(field, id)}</option>)}
                  </datalist>
                </>
              )}
            </label>
          ))}
        </div>
        {/* One row that is always there, so applying a filter or reading again moves nothing below it. */}
        <div className="flex flex-wrap items-center gap-1.5 min-h-7" data-testid="usage-applied-filters">
          {applied.length === 0 && <span className={settingsHelp}>No filters applied.</span>}
          {applied.map((field) => (
            <button key={field} type="button" aria-label={`Remove ${DIMENSION_LABELS[field]} filter`} onClick={() => update(field, '')}
              className={`max-w-full inline-flex items-center gap-1 rounded-full border border-surface-2 bg-surface-0 px-2 py-0.5 focus-ring ${textRole.compact}`}>
              <span className="truncate">{DIMENSION_LABELS[field]}: {label(field, query[field]!)}</span>
              <span aria-hidden="true">×</span>
            </button>
          ))}
          {applied.length > 0 && <Button kind="quiet" onClick={reset}>Reset filters</Button>}
          <span className={`ml-auto ${settingsHelp}`} role="status">
            {loading ? stale ? 'Updating. Figures below are from the previous filters…' : 'Reading usage history…' : ''}
          </span>
        </div>
        {readError && <p className={textRole.error} role="alert">{readError}</p>}
        {!insights && loading && (
          <div aria-hidden="true" className="flex flex-col gap-2 min-h-[34rem]" data-testid="usage-ledger-skeleton">
            <div className="h-6" />
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">{[0, 1, 2, 3].map((n) => <div key={n} className={`${tile} h-16`} />)}</div>
            <div className={`${tile} h-48`} />
            <div className={`${tile} h-40`} />
          </div>
        )}
        {insights && (
          <div className={`flex flex-col gap-2 ${stale ? 'opacity-60' : ''}`} aria-busy={loading} data-testid="usage-ledger-results">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-h-6" data-testid="usage-coverage">
              {gaps.length > 0 ? (
                <>
                  <span className={`inline-flex items-center gap-1.5 rounded-full border border-surface-1 bg-ctp-mantle px-2 py-0.5 ${textRole.compact}`}>
                    <span aria-hidden="true" className="w-2 h-2 rounded-full bg-ctp-yellow" />
                    Totals are partial
                  </span>
                  <span className={`min-w-0 ${settingsHelp}`}>{gaps.join(' · ')}</span>
                  <Button kind="quiet" onClick={showHistory}>Scan details</Button>
                </>
              ) : <span className={settingsHelp}>No known gaps in this selection.</span>}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {[
                ['Input, incl. cache', value(insights.totals.input)], ['Output', value(insights.totals.output)],
                ['Counted turns', compact.format(insights.totals.turns)], ['Tokens per turn', value(insights.totals.tokensPerTurn)],
              ].map(([name, amount]) => <div key={name} className={tile}><div className={settingsHelp}>{name}</div><div className={`${textRole.label} tabular-nums`}>{amount}</div></div>)}
            </div>
            {insights.totals.turns === 0 && (
              <p className={settingsHelp}>Nothing in the ledger for this selection. It holds turns recorded on this computer and history imported with Backfill from local history.</p>
            )}
            <TurnMath insights={insights} />
            <TokenTimeline points={insights.timeline} />
            <CacheEfficiency insights={insights} />
            <UsageBreakdowns insights={insights} names={names} label={label} select={update} />
          </div>
        )}
      </div>
      <div className="border-t border-surface-1 pt-3 focus-ring rounded-sm" ref={history} tabIndex={-1} aria-label="History retention, export and scan" role="group">
        <div className="flex flex-wrap items-center gap-2">
          <label className={settingsHelp}>Retention{' '}
            <select className={settingsInput} disabled={controlsBusy || !dashboard} value={dashboard?.retentionDays ?? 'unbounded'} onChange={(event) => {
              const retentionDays = USAGE_RETENTION.find((days) => String(days ?? 'unbounded') === event.target.value);
              if (retentionDays !== undefined) void run({ operation: 'retention', retentionDays }, 'Retention updated.');
            }}>
              {USAGE_RETENTION.map((days) => <option key={days ?? 'unbounded'} value={days ?? 'unbounded'}>{days === null ? 'Unbounded' : `${days} days`}</option>)}
            </select>
          </label>
          <Button kind="ghost" disabled={controlsBusy || !dashboard} onClick={() => void run({ operation: 'export', format: 'json', query }, 'JSON export saved.')}>Export JSON</Button>
          <Button kind="ghost" disabled={controlsBusy || !dashboard} onClick={() => void run({ operation: 'export', format: 'csv', query }, 'CSV export saved.')}>Export CSV</Button>
          <Button kind="ghost" disabled={controlsBusy} onClick={() => void run({ operation: 'backfill' }, 'Local history scan finished.')}>Backfill from local history</Button>
          {scanning && (
            <Button kind="ghost" disabled={cancelling} onClick={() => void cancelBackfill()}>
              {cancelling ? 'Cancelling…' : 'Cancel scan'}
            </Button>
          )}
          <Button kind="ghost" disabled={controlsBusy} onClick={() => setConfirm(true)}>Clear history…</Button>
        </div>
        {scanning ? (
          <p className={`${textRole.caption} mt-1 tabular-nums`} role="status" data-testid="usage-backfill-progress">
            {backfillProgress ? formatBackfillProgress(backfillProgress) : 'Scanning local provider history…'}
          </p>
        ) : status ? (
          <p className={`${textRole.caption} mt-1`} role="status">{status}</p>
        ) : null}
        {error && <p className={`${textRole.error} mt-1`} role="alert">{error}</p>}
        {backfill?.providers.some((row) => row.reason === 'bounded_or_unreadable') && (
          <p className={`${settingsHelp} mt-1`}>A partial scan skipped unreadable, linked, malformed, or oversized-line records (or a capped SQLite snapshot).</p>
        )}
        {backfill?.providers.some((row) => row.reason === 'cancelled') && (
          <p className={`${textRole.caption} mt-1`}>The last scan was cancelled before finishing all CLIs. Turns already imported were kept; run Backfill from local history again to import the rest.</p>
        )}
        {backfill && <ul aria-label="Last history scan" className={`${settingsHelp} mt-1 flex flex-wrap gap-x-3`}>
          {backfill.providers.map((row) => (
            <li key={row.provider}>
              {providerName(row.provider)} {BACKFILL_STATUS[row.status]}{row.reason ? ` (${BACKFILL_REASON[row.reason]})` : ` · ${row.eligible} eligible ${row.eligible === 1 ? 'event' : 'events'}`}
              {row.excludedSidechainRecords ? ` · ${plural(row.excludedSidechainRecords, 'sidechain usage record')} excluded` : ''}
              {row.excludedSubagentRollouts ? ` · ${plural(row.excludedSubagentRollouts, 'subagent rollout')} excluded` : ''}
            </li>
          ))}
          {backfill.skippedLedgerLines ? <li>{plural(backfill.skippedLedgerLines, 'malformed ledger row')} skipped</li> : null}
        </ul>}
      </div>
      <ConfirmDestructiveAction open={confirm} title="Clear usage history?" confirmLabel="Clear history"
        description="This removes the usage ledger’s saved history on this computer. New usage will still be recorded while usage logging is enabled."
        onCancel={() => setConfirm(false)} onConfirm={() => { setConfirm(false); void run({ operation: 'clear', confirm: 'clear_usage_history' }, 'Usage history cleared.'); }} />
    </SettingsSection>
  );
}
