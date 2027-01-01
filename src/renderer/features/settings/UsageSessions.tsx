/** The ledger's breakdown cards, the sessions to review, and one session's details. */
import { useId, useState } from 'react';
import {
  USAGE_DIMENSIONS, USAGE_OUTLIER_LIMITS, type UsageDimension, type UsageInsightRow, type UsageInsights, type UsageOutlier,
} from '../../../shared/usage-ledger';
import { Button } from '../../components/Button';
import { textRole } from '../../components/typography';
import { settingsHelp } from './SettingsLayout';
import { plural } from './usage-format';
import type { UsageNames } from './usage-names';

export const DIMENSION_LABELS: Record<UsageDimension, string> = {
  provider: 'Provider', model: 'Model', projectId: 'Project', agentId: 'Agent', sessionId: 'Session',
};
const OUTLIER_LABELS = {
  high_turn_count: 'High turn count',
  cache_write_heavy: 'Heavy cache writes, low hits',
  high_tokens_per_turn: 'High tokens per turn',
};
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const ratio = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const currency = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const value = (n: number | null): string => n === null ? '—' : compact.format(n);
const percentage = (n: number | null): string => n === null ? '—' : ratio.format(n);
const tile = 'min-w-0 rounded-md border border-surface-1 bg-ctp-mantle p-3';
const link = 'text-left wrap-anywhere focus-ring rounded-sm hover:underline disabled:no-underline';

/** Why a session is flagged, against what it was compared with. */
function reasonText(row: UsageOutlier, reason: UsageOutlier['reasons'][number], average: number | null): string {
  const { totals } = row;
  const limits = USAGE_OUTLIER_LIMITS;
  switch (reason) {
    case 'high_turn_count':
      return `${OUTLIER_LABELS[reason]}: ${plural(totals.turns, 'turn')} (flagged from ${limits.turns}).`;
    case 'cache_write_heavy':
      return `${OUTLIER_LABELS[reason]}: writes ${percentage(totals.cacheWriteRatio)} of input, hits ${percentage(totals.cacheHitRatio)} (flagged from ${percentage(limits.cacheWriteRatio)} writes with under ${percentage(limits.cacheHitRatio)} hits).`;
    case 'high_tokens_per_turn': {
      const times = average && totals.tokensPerTurn !== null ? `, ${(totals.tokensPerTurn / average).toFixed(1)}× the selection average of ${value(average)}` : '';
      return `${OUTLIER_LABELS[reason]}: ${value(totals.tokensPerTurn)}${times} (flagged from ${limits.averageMultiple}× the average and at least ${compact.format(limits.tokensPerTurn)}).`;
    }
  }
}

function SessionDetail({ row, reasons, average, names, filter }: {
  row: UsageInsightRow;
  reasons: UsageOutlier | undefined;
  average: number | null;
  names: UsageNames;
  filter: () => void;
}) {
  const { totals } = row;
  const facts: Array<[string, string]> = [
    ['Agent', row.agentId ? names.agent(row.agentId) ?? 'Unlisted agent' : 'Not recorded'],
    ['Project', row.projectId ? names.project(row.projectId) ?? 'Unlisted project' : 'Not recorded'],
    ['When', names.sessionWhen(row) || 'Not recorded'],
    ['Turns', `${plural(totals.turns, 'turn')}${totals.unreportedTurns ? `, ${totals.unreportedTurns} without reported tokens` : ''}`],
    ['Input / output', `${value(totals.input)} / ${value(totals.output)}`],
    ['Tokens per turn', totals.tokensPerTurn === null ? '—' : `${value(totals.tokensPerTurn)}, from ${plural(totals.pairedTurns, 'turn')} with input and output`],
    ['Cache hit / write', `${percentage(totals.cacheHitRatio)} / ${percentage(totals.cacheWriteRatio)}`],
    ['Reported cost', totals.costUsdEquiv === null ? 'None reported' : `${currency.format(totals.costUsdEquiv)} from ${totals.costReportedTurns} of ${plural(totals.turns, 'turn')}`],
  ];
  return (
    <div className="mt-2 mb-1 rounded-md border border-surface-1 bg-ctp-base p-2" data-testid="usage-session-detail">
      <dl className={`grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 ${textRole.compact}`}>
        {facts.map(([name, fact]) => (
          <div key={name} className="contents">
            <dt className="text-ctp-subtext0">{name}</dt>
            <dd className="min-w-0 wrap-anywhere">{fact}</dd>
          </div>
        ))}
      </dl>
      {reasons && (
        <ul className={`${settingsHelp} mt-1`}>
          {reasons.reasons.map((reason) => <li key={reason}>{reasonText(reasons, reason, average)}</li>)}
        </ul>
      )}
      <details className={`${settingsHelp} mt-1`}>
        <summary className="cursor-pointer focus-ring rounded-sm">Details</summary>
        <div className="wrap-anywhere font-mono">
          <div>Session ID: {row.id}</div>
          {row.agentId && <div>Agent ID: {row.agentId}</div>}
          {row.projectId && <div>Project ID: {row.projectId}</div>}
        </div>
      </details>
      <div className="mt-2"><Button kind="ghost" onClick={filter}>Filter to this session</Button></div>
    </div>
  );
}

export function UsageBreakdowns({ insights, names, label, select }: {
  insights: UsageInsights;
  names: UsageNames;
  label: (field: UsageDimension, id: string) => string;
  select: (field: UsageDimension, id: string) => void;
}) {
  const prefix = useId();
  // Which list and session is open, so the same session in both lists opens only where it was asked.
  const [open, setOpen] = useState<string>();
  const average = insights.totals.tokensPerTurn;

  const session = (list: 'breakdown' | 'review', row: UsageInsightRow, index: number, amount?: string) => {
    const key = `${list}:${row.id}`;
    const expanded = open === key;
    const panel = `${prefix}-${list}-${index}`;
    const title = names.session(row);
    const outlier = insights.outliers.find((o) => o.id === row.id);
    const unattributed = row.id === '(unattributed)';
    return (
      <li key={row.id} className={`border-t border-surface-1 py-1.5 ${textRole.compact}`}>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <button type="button" className={link} disabled={unattributed} aria-expanded={unattributed ? undefined : expanded}
              aria-controls={expanded ? panel : undefined} onClick={() => setOpen(expanded ? undefined : key)}>
              {unattributed ? 'Unattributed' : title}
            </button>
            {!unattributed && <div className={settingsHelp}>{names.sessionWhen(row)}</div>}
          </div>
          {amount !== undefined && <span className="shrink-0 tabular-nums">{amount}</span>}
        </div>
        {list === 'review' && outlier && (
          <>
            {!expanded && outlier.reasons.map((reason) => <p key={reason} className={settingsHelp}>{reasonText(outlier, reason, average)}</p>)}
            <div className="mt-1">
              <Button kind="quiet" aria-label={`${expanded ? 'Hide' : 'Inspect'} ${title}`} onClick={() => setOpen(expanded ? undefined : key)}>
                {expanded ? 'Hide details' : 'Inspect'}
              </Button>
            </div>
          </>
        )}
        {expanded && (
          <div id={panel}>
            <SessionDetail row={row} reasons={outlier} average={average} names={names} filter={() => select('sessionId', row.id)} />
          </div>
        )}
      </li>
    );
  };

  const amountOf = ({ totals }: UsageInsightRow): string =>
    totals.input === null && totals.output === null ? '—' : compact.format((totals.input ?? 0) + (totals.output ?? 0));

  return (
    <>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2 items-start">
        {USAGE_DIMENSIONS.map((field) => {
          const rows = insights.breakdowns[field].slice(0, 5);
          const raw = field === 'projectId' || field === 'agentId' ? rows.filter((row) => row.id !== '(unattributed)') : [];
          return (
            <div className={tile} key={field} data-testid={`usage-breakdown-${field}`}>
              <h4 className={textRole.label}>{DIMENSION_LABELS[field]} breakdown</h4>
              <ul className="mt-1">
                {rows.map((row, index) => field === 'sessionId' ? session('breakdown', row, index, amountOf(row)) : (
                  <li key={row.id} className={`flex items-baseline justify-between gap-2 border-t border-surface-1 py-1 ${textRole.compact}`}>
                    <button type="button" className={`min-w-0 ${link}`} disabled={row.id === '(unattributed)'} onClick={() => select(field, row.id)}>
                      {label(field, row.id)}
                    </button>
                    <span className="shrink-0 tabular-nums" title={`${plural(row.totals.turns, 'turn')} · ${value(row.totals.tokensPerTurn)} tokens/turn${row.totals.costUsdEquiv === null ? '' : ` · ${currency.format(row.totals.costUsdEquiv)} reported`}`}>
                      {amountOf(row)}
                    </span>
                  </li>
                ))}
              </ul>
              {rows.length === 0 && <p className={settingsHelp}>No matching entries.</p>}
              {raw.length > 0 && (
                <details className={`${settingsHelp} mt-1`}>
                  <summary className="cursor-pointer focus-ring rounded-sm">Details</summary>
                  {raw.map((row) => <div key={row.id} className="wrap-anywhere">{label(field, row.id)}: <span className="font-mono">{row.id}</span></div>)}
                </details>
              )}
            </div>
          );
        })}
      </div>
      <div className={tile} data-testid="usage-review">
        <h4 className={textRole.label}>Sessions to review</h4>
        {insights.outliers.length === 0 && <p className={settingsHelp}>No outlier sessions in this selection.</p>}
        <ul className="mt-1">
          {insights.outliers.map((row, index) => session('review', row, index))}
        </ul>
      </div>
    </>
  );
}
