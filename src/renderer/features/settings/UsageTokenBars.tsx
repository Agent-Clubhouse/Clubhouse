/**
 * Proportional token bars for Settings › Usage. They draw no text of their own:
 * the figures beside them are the readable totals.
 */
import { textRole } from '../../components/typography';
import { formatTokenCount } from '../../../shared/dispatcher-settings-page';
import type { UsageRollupTotals } from '../../../shared/usage-rollup.mjs';
import { complete, figure, tokenMix, WEIGHT, type TokenKind } from './usage-format';

/** By project reuses these colors, so each kind looks the same across the page. */
export const TOKEN_KINDS: Record<TokenKind, { name: string; color: string }> = {
  allInput: { name: 'Input (cache not broken down)', color: 'bg-ctp-peach' },
  input: { name: 'Uncached input', color: 'bg-ctp-blue' },
  cachedInput: { name: 'Cached input', color: 'bg-ctp-blue/40' },
  cacheWrite: { name: 'Cache write', color: 'bg-ctp-mauve' },
  output: { name: 'Output', color: 'bg-ctp-green' },
};

const PROVIDER_COLORS = ['bg-ctp-blue', 'bg-ctp-mauve', 'bg-ctp-green', 'bg-ctp-peach'];

/** Names the colors the rows' bars use. */
export function TokenLegend({ rows }: { rows: ReadonlyArray<UsageRollupTotals | undefined> }) {
  const used = new Set(rows.flatMap((t) => tokenMix(t).parts.map((part) => part.kind)));
  if (used.size === 0) return null;
  return (
    <ul className={`flex flex-wrap gap-x-3 gap-y-1 py-1.5 ${textRole.caption}`} aria-label="Token types" data-testid="usage-token-legend">
      {Object.entries(TOKEN_KINDS).filter(([key]) => used.has(key as TokenKind)).map(([, kind]) => (
        <li key={kind.name} className="flex items-center gap-1.5">
          <span aria-hidden="true" className={`w-2 h-2 rounded-full ${kind.color}`} />
          {kind.name}
        </li>
      ))}
    </ul>
  );
}

/** One row's token mix. `max` is the largest weight beside it, so rows compare by length. */
export function TokenMixBar({ name, totals, max, testId }: { name: string; totals: UsageRollupTotals | undefined; max: number; testId: string }) {
  const { parts, weight, unknown } = tokenMix(totals);
  if (weight === 0) return null;
  const figures = parts.map((part) => `${TOKEN_KINDS[part.kind].name.toLowerCase()} ${formatTokenCount(part.value)}`);
  const missing = unknown.length > 0 ? `; unknown: ${unknown.join(', ')}` : '';
  const label = `${name} token mix: ${figures.join(', ')}${missing}`;
  return (
    <div role="img" aria-label={label} title={label} className="h-2 mt-1.5 rounded-full overflow-hidden bg-surface-0" data-testid={testId}>
      <div className="flex h-full" style={{ width: `${(weight / Math.max(weight, max)) * 100}%` }}>
        {parts.map((part) => (
          <div key={part.kind} className={TOKEN_KINDS[part.kind].color} style={{ width: `${((part.value * WEIGHT) / weight) * 100}%` }} data-kind={part.kind} />
        ))}
      </div>
    </div>
  );
}

/**
 * Each row's share of the known input and output tokens among the rows given.
 * A reported 0 is a 0% share; only a row that reported neither is unknown.
 */
export function ProviderShareBar({ providers }: { providers: ReadonlyArray<{ id: string; name: string; totals?: UsageRollupTotals }> }) {
  const used = providers.filter((p) => p.totals && p.totals.turns > 0).map((p) => {
    const t = p.totals!;
    const counted = ['input', 'output'] as const;
    return {
      ...p,
      ...tokenMix(t),
      known: counted.some((key) => figure(t[key])),
      partial: !counted.every((key) => figure(t[key]) && complete(t, key)),
    };
  });
  if (!used.some((p) => p.known)) return null;
  // Taken against the largest row first, so adding rows can't overflow.
  const largest = used.reduce((max, p) => Math.max(max, p.weight), 0);
  const scaled = (weight: number) => (largest > 0 ? weight / largest : 0);
  const sum = used.reduce((total, p) => total + scaled(p.weight), 0);
  const rows = used.map((p, index) => {
    const percent = sum > 0 ? (scaled(p.weight) / sum) * 100 : 0;
    const share = !p.known ? 'unknown' : percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`;
    return { ...p, percent, share, color: PROVIDER_COLORS[index % PROVIDER_COLORS.length] };
  });
  return (
    <div className="py-2.5 border-t border-surface-0" data-testid="usage-provider-share">
      <div className={`${textRole.caption} mb-1.5`}>Share of reported input and output tokens among the providers listed below</div>
      <div aria-hidden="true" className="flex h-2 rounded-full overflow-hidden bg-surface-0">
        {rows.filter((p) => p.percent > 0).map((p) => <div key={p.id} className={p.color} style={{ width: `${p.percent}%` }} />)}
      </div>
      <ul className={`flex flex-wrap gap-x-3 gap-y-1 mt-1.5 ${textRole.caption}`}>
        {rows.map((p) => (
          <li key={p.id} className="flex items-center gap-1.5">
            <span aria-hidden="true" className={`w-2 h-2 rounded-full ${p.color}`} />
            {p.name} {p.share}{p.known && p.partial ? ' (partial)' : ''}
          </li>
        ))}
      </ul>
    </div>
  );
}
