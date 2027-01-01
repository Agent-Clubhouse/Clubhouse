import { useEffect, useId, useState } from 'react';
import { isUsageIdentifier, USAGE_DIMENSIONS, USAGE_RETENTION, type UsageBackfillState, type UsageDashboard, type UsageDimension, type UsageInsights, type UsageInsightsQuery,
  type UsageLedgerCommand, type UsageTimeframe, type UsageTimelinePoint } from '../../../shared/usage-ledger';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { textRole } from '../../components/typography';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { SettingsSection, settingsHelp, settingsInput } from './SettingsLayout';

const TIMEFRAME_LABELS: Record<UsageTimeframe, string> = {
  today: 'Today', '7d': '7d', '30d': '30d', '90d': '90d', ytd: 'YTD', all: 'All time',
};
const DIMENSION_LABELS: Record<UsageDimension, string> = {
  provider: 'Provider', model: 'Model', projectId: 'Project', agentId: 'Agent', sessionId: 'Session',
};
const OUTLIER_LABELS = {
  high_turn_count: 'High turn count',
  cache_write_heavy: 'Heavy cache writes, low hits',
  high_tokens_per_turn: 'High tokens per turn',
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
const BACKFILL_REASON = {
  no_source: 'no local history found',
  no_usage_events: 'no eligible usage events found',
  unsupported_format: 'local format unsupported',
  bounded_or_unreadable: 'scan limit reached or files unreadable',
  logging_disabled: 'usage recording is disabled',
};
const providerName = (id: string): string => providerDescriptor(id)?.displayName ?? id;
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const ratio = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const currency = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const clock = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short' });
const chartTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', hour12: false, timeZone: 'UTC' });
const value = (n: number | null): string => n === null ? '—' : compact.format(n);
const percentage = (n: number | null): string => n === null ? '—' : ratio.format(n);
const tile = 'min-w-0 rounded-md border border-surface-1 bg-ctp-mantle p-3';

function TokenTimeline({ points, hourly }: { points: UsageTimelinePoint[]; hourly: boolean }) {
  if (!points.some((point) => point.tokens !== null)) return <p className={settingsHelp}>No token counts reported for this selection.</p>;
  const label = (iso: string) => (hourly ? chartTime : date).format(new Date(iso));
  const max = Math.max(1, ...points.map((point) => point.tokens ?? 0));
  return (
    <div className={tile}>
      <div className="flex justify-between gap-2 mb-2">
        <span className={textRole.label}>Tokens over time</span>
        <span className={textRole.caption}>{compact.format(max)} peak · UTC</span>
      </div>
      <div role="img" aria-label={`Reported input and output tokens from ${label(points[0].start)} to ${label(points[points.length - 1].end)} UTC. Gaps indicate missing counts.`}
        className="h-24 flex items-end gap-px border-b border-surface-1">
        {points.map((point) => (
          <div
            className={`min-w-0 flex-1 rounded-t-sm ${point.tokens === null ? 'bg-surface-1' : 'bg-ctp-blue'}`}
            key={point.start}
            style={{ height: point.tokens === null ? 1 : `${Math.max(2, 100 * point.tokens / max)}%` }}
            title={`${label(point.start)} UTC · ${point.tokens === null ? 'No token counts' : point.tokens.toLocaleString() + ' tokens'}`}
          />
        ))}
      </div>
      <div className={`flex justify-between gap-2 mt-1 ${textRole.caption}`}>
        <span>{label(points[0].start)}</span>
        <span>{label(points[points.length - 1].end)}</span>
      </div>
    </div>
  );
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

function QuotaPacing({ insights }: { insights: UsageInsights }) {
  return (
    <div className={tile}>
      <h4 className={textRole.label}>Quota reset pacing</h4>
      {insights.quotaPacing.length === 0 && <p className={settingsHelp}>Waiting for current plan-limit readings.</p>}
      <ul>
        {insights.quotaPacing.map((row) => (
          <li key={`${row.provider}-${row.window}`} className="py-2 mt-1 border-t border-surface-1">
            <div className={textRole.compact}>{providerName(row.provider)} · {row.window === 'weekly' ? 'Weekly' : '5-hour'}</div>
            <div className={`${textRole.compact} text-ctp-subtext1`}>{percentage(row.usedPercent / 100)} used · {percentage(row.pacePercent === null ? null : row.pacePercent / 100)} even pace · resets {clock.format(row.resetsAt)}</div>
            <details className={`${textRole.compact} text-ctp-subtext1`}>
              <summary>Forecast</summary>
              {row.burnPerHour !== null && `${row.burnPerHour.toFixed(2)} points per hour · `}
              {row.projectedExhaustionAt !== null ? `Runs out around ${clock.format(row.projectedExhaustionAt)}`
                : row.projectedRemainingPercent !== null ? `${percentage(row.projectedRemainingPercent / 100)} left at reset` : 'Not enough readings yet'}
            </details>
          </li>
        ))}
      </ul>
      {insights.advisorySignals.autoRuleHints.map((hint) => (
        <p key={hint.provider} className={settingsHelp}>{hint.kind === 'review_preference'
          ? `Review Auto preferences for ${providerName(hint.provider)} before its weekly reset.`
          : `Consider ${providerName(hint.provider)} for Auto helpers while its weekly headroom is available.`}</p>
      ))}
    </div>
  );
}

function UsageBreakdowns({ insights, label, select }: {
  insights: UsageInsights;
  label: (field: UsageDimension, id: string) => string;
  select: (field: UsageDimension, id: string) => void;
}) {
  return (
    <>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2">
        {USAGE_DIMENSIONS.map((field) => (
          <div className={tile} key={field}>
            <h4 className={textRole.label}>{DIMENSION_LABELS[field]} breakdown</h4>
            <ul className="mt-1">
              {insights.breakdowns[field].slice(0, 5).map(({ id, totals }) => (
                <li key={id} className={`flex items-baseline justify-between gap-2 border-t border-surface-1 py-1 ${textRole.compact}`}>
                  <button className="text-left break-all focus-ring rounded-sm hover:underline disabled:no-underline" disabled={id === '(unattributed)'} onClick={() => select(field, id)} title={id}>
                    {label(field, id)}
                  </button>
                  <span className="shrink-0 tabular-nums" title={`${totals.turns} turns · ${value(totals.tokensPerTurn)} tokens/turn${totals.costUsdEquiv === null ? '' : ` · ${currency.format(totals.costUsdEquiv)} reported`}`}>
                    {totals.input === null && totals.output === null ? '—' : compact.format((totals.input ?? 0) + (totals.output ?? 0))}
                  </span>
                </li>
              ))}
            </ul>
            {insights.breakdowns[field].length === 0 && <p className={settingsHelp}>No matching entries.</p>}
          </div>
        ))}
      </div>
      <div className={tile}>
        <h4 className={textRole.label}>Sessions to review</h4>
        {insights.outliers.length === 0 && <p className={settingsHelp}>No outlier sessions in this selection.</p>}
        <ul className="mt-1">
          {insights.outliers.map((row) => (
            <li key={row.id} className="py-1.5 border-t border-surface-1">
              <button className={`${textRole.compact} text-left break-all focus-ring rounded-sm hover:underline`} onClick={() => select('sessionId', row.id)}>{row.id}</button>
              <p className={settingsHelp}>{row.reasons.map((reason) => OUTLIER_LABELS[reason]).join(' · ')} · {row.totals.turns} turns · {value(row.totals.tokensPerTurn)} tokens/turn</p>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

export function UsageLedgerDashboard({ quotaRefreshing, onHistoryChanged }: { quotaRefreshing: boolean; onHistoryChanged?: () => void }) {
  const prefix = useId();
  const projects = useProjectStore((store) => store.projects);
  const agents = useAgentStore((store) => store.agents);
  const [query, setQuery] = useState<UsageInsightsQuery>({ timeframe: '7d' });
  const [draft, setDraft] = useState<UsageInsightsQuery>({});
  const [dashboard, setDashboard] = useState<UsageDashboard>();
  const [lastScan, setLastScan] = useState<UsageBackfillState>();
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    const bridge = window.clubhouse.app.usageLedger;
    if (!bridge) return;
    let current = true;
    setLoading(true);
    void bridge({ operation: 'read', query }).then((reply) => {
      if (!current) return;
      setDashboard(reply.dashboard);
      setLoading(false);
    }, () => {
      if (!current) return;
      setDashboard(undefined);
      setError('Couldn’t read the usage ledger.');
      setLoading(false);
    });
    return () => { current = false; };
  }, [query, revision, quotaRefreshing]);

  if (!window.clubhouse.app.usageLedger) return null;
  const insights = dashboard?.insights;
  const backfill = lastScan ?? dashboard?.backfill;
  const label = (field: UsageDimension, id: string): string => {
    if (id === '(unattributed)') return 'Unattributed';
    if (field === 'provider') return providerName(id);
    if (field === 'projectId') {
      const project = projects.find((p) => p.id === id);
      return project?.displayName ?? project?.name ?? id;
    }
    return field === 'agentId' ? (agents[id]?.name ?? id) : id;
  };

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

  async function run(command: UsageLedgerCommand, done: string): Promise<void> {
    setBusy(true);
    setError('');
    setStatus(command.operation === 'backfill' ? 'Scanning local provider history…' : '');
    try {
      const result = await window.clubhouse.app.usageLedger(command);
      setStatus(result.saved ? done : '');
      if (command.operation === 'backfill') setLastScan(result.backfill);
      if (command.operation === 'clear') setLastScan(undefined);
      if (result.saved && (command.operation === 'clear' || command.operation === 'retention')) onHistoryChanged?.();
    } catch {
      // telemetry-exempt: main reports the failure without usage metadata or paths.
      setStatus('');
      setError('Couldn’t finish the usage history request.');
    } finally {
      setBusy(false);
      if (command.operation !== 'export') setRevision((value) => value + 1);
    }
  }

  return (
    <SettingsSection title="Usage ledger" meta="UTC">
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
            <label key={field} className={settingsHelp}>
              {DIMENSION_LABELS[field]}
              <input className={`${settingsInput} block w-full mt-0.5`} list={`${prefix}-${field}`} value={draft[field] ?? ''}
                maxLength={128} placeholder="All" onChange={(event) => setDraft((before) => ({ ...before, [field]: event.target.value }))}
                onBlur={(event) => { if (event.target.value.trim() !== (query[field] ?? '')) update(field, event.target.value.trim()); }}
                onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
              <datalist id={`${prefix}-${field}`}>
                {insights?.breakdowns[field].filter(({ id }) => id !== '(unattributed)').map(({ id }) => <option key={id} value={id}>{label(field, id)}</option>)}
              </datalist>
            </label>
          ))}
        </div>
        {USAGE_DIMENSIONS.some((field) => query[field]) && <div><Button kind="quiet" onClick={() => {
          setDraft({});
          setQuery({ timeframe: query.timeframe });
        }}>Reset filters</Button></div>}
        {loading && <p className={settingsHelp} role="status">Reading usage history…</p>}
        {insights && (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {[
                ['Input', value(insights.totals.input)], ['Output', value(insights.totals.output)],
                ['Counted turns', compact.format(insights.totals.turns)], ['Tokens per turn', value(insights.totals.tokensPerTurn)],
              ].map(([name, amount]) => <div key={name} className={tile}><div className={settingsHelp}>{name}</div><div className={`${textRole.label} tabular-nums`}>{amount}</div></div>)}
            </div>
            <p className={settingsHelp}>
              {insights.partialHistory && 'History coverage is partial. '}
              {insights.totals.unreportedTurns > 0 && `${insights.totals.unreportedTurns} turns had no reported tokens. `}
              {insights.totals.partialTurns > 0 && `${insights.totals.partialTurns} turns reported partial counts. `}
              {insights.totals.backfilledTurns > 0 && `${insights.totals.backfilledTurns} counts came from local provider history. `}
              {insights.totals.costUsdEquiv !== null && insights.totals.costUsdPerTurn !== null
                && `Reported cost ${currency.format(insights.totals.costUsdEquiv)} · ${currency.format(insights.totals.costUsdPerTurn)} per reported turn.`}
            </p>
            <TokenTimeline points={insights.timeline} hourly={query.timeframe === 'today'} />
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-2">
              <CacheEfficiency insights={insights} />
              <QuotaPacing insights={insights} />
            </div>
            <UsageBreakdowns insights={insights} label={label} select={update} />
          </>
        )}
      </div>
      <div className="border-t border-surface-1 pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className={settingsHelp}>Retention{' '}
            <select className={settingsInput} disabled={busy || !dashboard} value={dashboard?.retentionDays ?? 'unbounded'} onChange={(event) => {
              const retentionDays = USAGE_RETENTION.find((days) => String(days ?? 'unbounded') === event.target.value);
              if (retentionDays !== undefined) void run({ operation: 'retention', retentionDays }, 'Retention updated.');
            }}>
              {USAGE_RETENTION.map((days) => <option key={days ?? 'unbounded'} value={days ?? 'unbounded'}>{days === null ? 'Unbounded' : `${days} days`}</option>)}
            </select>
          </label>
          <Button kind="ghost" disabled={busy || !dashboard} onClick={() => void run({ operation: 'export', format: 'json', query }, 'JSON export saved.')}>Export JSON</Button>
          <Button kind="ghost" disabled={busy || !dashboard} onClick={() => void run({ operation: 'export', format: 'csv', query }, 'CSV export saved.')}>Export CSV</Button>
          <Button kind="ghost" disabled={busy} onClick={() => void run({ operation: 'backfill' }, 'Local history scan finished.')}>Backfill from local history</Button>
          <Button kind="ghost" disabled={busy} onClick={() => setConfirm(true)}>Clear history…</Button>
        </div>
        {status && <p className={`${settingsHelp} mt-1`} role="status">{status}</p>}
        {error && <p className={`${textRole.error} mt-1`} role="alert">{error}</p>}
        {backfill && <ul aria-label="Last history scan" className={`${settingsHelp} mt-1 flex flex-wrap gap-x-3`}>
          {backfill.providers.map((row) => (
            <li key={row.provider}>
              {providerName(row.provider)} {BACKFILL_STATUS[row.status]}{row.reason ? ` (${BACKFILL_REASON[row.reason]})` : ` · ${row.eligible} eligible`}
              {row.excludedSidechainRecords ? ` · ${row.excludedSidechainRecords} sidechain usage records excluded` : ''}
              {row.excludedSubagentRollouts ? ` · ${row.excludedSubagentRollouts} subagent rollouts excluded` : ''}
            </li>
          ))}
          {backfill.skippedLedgerLines ? <li>{backfill.skippedLedgerLines} malformed ledger {backfill.skippedLedgerLines === 1 ? 'row' : 'rows'} skipped</li> : null}
        </ul>}
      </div>
      <ConfirmDestructiveAction open={confirm} title="Clear usage history?" confirmLabel="Clear history"
        description="This removes the usage ledger’s saved history on this computer. New usage will still be recorded while usage logging is enabled."
        onCancel={() => setConfirm(false)} onConfirm={() => { setConfirm(false); void run({ operation: 'clear', confirm: 'clear_usage_history' }, 'Usage history cleared.'); }} />
    </SettingsSection>
  );
}
