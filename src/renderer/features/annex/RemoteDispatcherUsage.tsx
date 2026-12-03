import type { DispatcherUsageSplit, DispatcherUsageTotals } from '../../../shared/dispatcher-usage';
import { describeUsage } from '../../../shared/dispatcher-settings-page';

const counts = ['turns', 'turnsWithoutUsage', 'input', 'cachedInput', 'cacheWrite', 'output', 'reasoning'] as const;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function totals(value: unknown): value is DispatcherUsageTotals {
  return object(value) && counts.every(key => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0)
    && Number(value.turnsWithoutUsage) <= Number(value.turns)
    && typeof value.costUsd === 'number' && Number.isFinite(value.costUsd) && value.costUsd >= 0 && value.costUsd <= Number.MAX_SAFE_INTEGER
    && typeof value.costIsEstimate === 'boolean'
    && (value.turns !== 0 || counts.every(key => value[key] === 0) && value.costUsd === 0);
}
function usage(value: unknown): value is DispatcherUsageSplit {
  if (!object(value) || typeof value.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.day)) return false;
  const day = new Date(`${value.day}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value.day && totals(value.conversations) && totals(value.background);
}
function cost(value: DispatcherUsageTotals): string {
  if (!value.turns) return 'None yet';
  if (!value.costUsd) return 'No positive cost recorded';
  return value.costUsd < 0.0001 ? '< $0.0001' : value.costUsd.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 });
}
/** Only the already-read host snapshot is projected here. No local usage hook or IPC. */
export function RemoteDispatcherUsage({ host, connected, loading, value }: { host: string; connected: boolean; loading: boolean; value: unknown }) {
  const current = connected && !loading && usage(value) ? value : undefined;
  return <section aria-label="Dispatcher usage" className="space-y-2 text-xs">
    <h3 className="text-sm font-medium">Dispatcher usage</h3>
    {!connected ? <p role="status">Reconnect to read Dispatcher usage.</p> : loading ? <p role="status">Reading Dispatcher usage from {host}…</p>
      : !current ? <p role="status">Dispatcher usage is unavailable on {host}. Refresh host settings to read again.</p> : <>
        <p>Host day on {host}: {current.day}. From the latest settings read.</p>
        <table aria-label={`Dispatcher usage on ${host}`} className="w-full text-left">
          <thead><tr><th scope="col" className="pr-3">Work</th><th scope="col" className="pr-3">Reported usage</th><th scope="col">Cost subtotal (USD)</th></tr></thead>
          <tbody>{(['conversations', 'background'] as const).map(kind => {
            const figures = current[kind], allMissing = figures.turns > 0 && figures.turnsWithoutUsage === figures.turns;
            return <tr key={kind} className="border-t border-surface-0 align-top">
              <th scope="row" className="py-2 pr-3 font-normal">{kind === 'conversations' ? 'Conversations' : 'Background work'}</th>
              <td className="py-2 pr-3">{allMissing ? `${figures.turns} ${figures.turns === 1 ? 'turn' : 'turns'}; usage not reported` : describeUsage(figures)}
                {figures.turnsWithoutUsage > 0 && !allMissing && <p>{figures.turnsWithoutUsage} {figures.turnsWithoutUsage === 1 ? 'turn without' : 'turns without'} a usage report.</p>}</td>
              <td className="py-2">{cost(figures)}{figures.costIsEstimate && <p>Includes API-price estimates.</p>}</td>
            </tr>;
          })}</tbody>
        </table>
        <p>Figures include reported usage only. Missing reports are not zero usage. API-price estimates are not subscription charges or remaining quota.</p>
      </>}
  </section>;
}
