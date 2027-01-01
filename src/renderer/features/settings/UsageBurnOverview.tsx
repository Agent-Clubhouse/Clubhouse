/**
 * Settings › Usage, Summary: one 15-day sparkline per provider, all on the same
 * time and 0–100% used axes so they compare. The provider tab has the full chart.
 */
import { textRole } from '../../components/typography';
import { sameReset, type QuotaHistorySampleV2 } from '../../../shared/quota-pace';
import type { ProviderQuotaHistorySeries, UsageSummaryProvider } from '../../../shared/usage-summary';
import { validSamples } from './UsageBurnChart';
import { settingsHelp } from './SettingsLayout';

const W = 240;
const H = 48;
const PAD = 3;
const SPAN_MS = 15 * 86_400_000;

/** The weekly window when it can be drawn, else the first window that can. */
function sparkSeries(list: readonly ProviderQuotaHistorySeries[]) {
  const drawable = list.map((s) => ({ ...s, samples: validSamples(s.samples).sort((a, b) => a.at - b.at) })).filter((s) => s.samples.length >= 2);
  return drawable.find((s) => s.windowKey === 'weekly') ?? drawable[0];
}

function Sparkline({ name, windowName, samples, end }: { name: string; windowName: string; samples: QuotaHistorySampleV2[]; end: number }) {
  const x = (at: number) => PAD + Math.max(0, (at - (end - SPAN_MS)) / SPAN_MS) * (W - 2 * PAD);
  const y = (used: number) => PAD + (1 - Math.min(100, Math.max(0, used)) / 100) * (H - 2 * PAD);
  // A reset starts a new line: the drop isn't usage.
  const lines: QuotaHistorySampleV2[][] = [];
  samples.forEach((sample, i) => {
    if (i === 0 || !sameReset(sample.resetsAt, samples[i - 1].resetsAt)) lines.push([]);
    lines[lines.length - 1].push(sample);
  });
  const latest = samples[samples.length - 1];
  const peak = Math.round(Math.min(100, Math.max(0, ...samples.map((s) => s.usedPercent))));
  const now = Math.round(Math.min(100, Math.max(0, latest.usedPercent)));
  return (
    <>
      <svg role="img" aria-label={`${name} ${windowName} 15-day burn history: latest ${now}% used, peak ${peak}% used.`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-12 text-ctp-blue">
        <line x1={0} x2={W} y1={H - PAD} y2={H - PAD} stroke="currentColor" strokeOpacity={0.2} strokeWidth={1} />
        {lines.map((line, i) => line.length > 1
          ? <polyline key={i} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinejoin="round" vectorEffect="non-scaling-stroke" points={line.map((s) => `${x(s.at).toFixed(1)},${y(s.usedPercent).toFixed(1)}`).join(' ')} />
          : <circle key={i} cx={x(line[0].at)} cy={y(line[0].usedPercent)} r={1.75} fill="currentColor" />)}
        <circle cx={x(latest.at)} cy={y(latest.usedPercent)} r={2.5} fill="currentColor" />
      </svg>
      <div className={`${textRole.caption} mt-1`}>{windowName} · latest {now}% · peak {peak}%</div>
    </>
  );
}

export function UsageBurnOverview({ providers }: { providers: ReadonlyArray<{ id: string; name: string; quotaKind: 'reader' | 'unknown'; history?: UsageSummaryProvider['quotaHistory'] }> }) {
  const rows = providers.map((p) => ({ ...p, series: p.quotaKind === 'reader' ? sparkSeries(p.history ?? []) : undefined }));
  // The newest reading on the page ends every row's axis.
  const end = Math.max(0, ...rows.map((p) => p.series?.samples[p.series.samples.length - 1].at ?? 0));
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2 py-1">
      {rows.map((p) => (
        <div key={p.id} className="border border-surface-1 rounded-lg bg-ctp-mantle p-3" data-testid={`usage-spark-${p.id}`}>
          <div className={`flex items-center gap-2 mb-1.5 ${textRole.label}`}>
            <span aria-hidden="true" className={`w-2 h-2 rounded-full ${p.series ? 'bg-ctp-blue' : 'bg-surface-2'}`} />
            {p.name}
          </div>
          {p.series
            ? <Sparkline name={p.name} windowName={p.series.group ? `${p.series.group} · ${p.series.label}` : p.series.label} samples={p.series.samples} end={end} />
            : <p className={settingsHelp}>{p.quotaKind === 'unknown' ? 'Doesn’t report plan limits, so there is no history.' : 'Not enough history yet. It takes 2 readings.'}</p>}
        </div>
      ))}
    </div>
  );
}
