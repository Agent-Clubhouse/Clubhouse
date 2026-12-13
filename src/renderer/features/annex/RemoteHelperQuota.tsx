import { useRef, useState } from 'react';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { QUOTA_STATES, QUOTA_UNKNOWN_REASONS, QUOTA_SOURCES, routingLabel } from '../../../shared/helper-routing';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function instant(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) return null;
  const date = value.slice(0, 10);
  if (new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return null;
  return new Date(value).toISOString();
}
interface Window { state: 'known' | 'missing' | 'invalid'; percent?: number | null; reset?: string | null; reached?: boolean }
interface Row { provider: string; status: string; unknown: boolean; asOf: string | null; weekly: Window; fiveHour: Window; grouped?: boolean; exhausted?: boolean }
interface Snapshot { serverTime: string; rows: Row[] }
function window(value: unknown): Window {
  if (value === undefined || value === null) return { state: 'missing' };
  if (!object(value) || !(value.usedPercent === null || typeof value.usedPercent === 'number' && Number.isFinite(value.usedPercent) && value.usedPercent >= 0 && value.usedPercent <= 100)
    || !(value.resetsAt === null || instant(value.resetsAt)) || !(value.limitReached === undefined || typeof value.limitReached === 'boolean')) return { state: 'invalid' };
  return { state: 'known', percent: value.usedPercent as number | null, reset: instant(value.resetsAt), reached: value.limitReached === true };
}
function quotaRow(provider: string, quota: unknown): Row {
  const row: Row = { provider, status: 'Quota unavailable', unknown: true, asOf: null, weekly: { state: 'missing' }, fiveHour: { state: 'missing' } };
  if (!object(quota) || !(QUOTA_STATES as readonly unknown[]).includes(quota.state) || !(QUOTA_SOURCES as readonly unknown[]).includes(quota.source)
    || !(quota.asOf === null || instant(quota.asOf))) return row;
  row.asOf = instant(quota.asOf);
  if (quota.state === 'unknown') {
    row.status = 'Plan limit unknown';
    if ((QUOTA_UNKNOWN_REASONS as readonly unknown[]).includes(quota.unknownReason)) row.status += `. ${routingLabel('unknown', quota.unknownReason as string)}`;
    return row; // A stale/unknown reading never supplies displayed percentages or reset claims.
  }
  if (!row.asOf || quota.source === 'none') return row;
  const weekly = window(quota.weekly);
  const fiveHour = window(quota.fiveHour);
  const exhausted = quota.state === 'exhausted';
  const reset = exhausted && instant(quota.resetsAt);
  let status = routingLabel('quota', quota.state as string);
  if (reset && reset !== weekly.reset && reset !== fiveHour.reset) status += `. Resets ${reset}`;
  return { ...row, status, unknown: false, exhausted, weekly, fiveHour };
}

/** Closed display projection. Unknown fields, model window names and host label text never enter the view. */
function snapshot(value: unknown): Snapshot | undefined {
  if (!object(value) || !instant(value.serverTime) || !object(value.providers) || Object.keys(value.providers).length > 32) return undefined;
  return { serverTime: instant(value.serverTime)!, rows: Object.entries(value.providers).flatMap(([id, provider]) => {
    const quota = object(provider) ? provider.quota : undefined;
    const row = quotaRow(providerDescriptor(id)?.displayName ?? 'Other provider', quota);
    if (row.unknown || !object(provider) || !Array.isArray(provider.pools) || provider.pools.length > 32) return [row];
    const groups = provider.pools.flatMap((pool, index) => {
      if (!object(pool)) return [];
      const name = pool.id === 'Gemini Models' ? 'Gemini Models'
        : pool.id === 'Claude and GPT models' || pool.id === 'Claude/GPT' ? 'Claude/GPT' : `Model group ${index + 1}`;
      return [quotaRow(name, pool.quota)];
    });
    if (!groups.length) return [row];
    row.grouped = true;
    if (object(quota) && quota.unscopedLimitReached === false && groups.some((group) => group.exhausted)
      && groups.some((group) => !group.unknown && !group.exhausted)) row.status = 'Partially limited';
    return [row, ...groups.filter((group) => !group.exhausted), ...groups.filter((group) => group.exhausted)];
  }) };
}
/** Local observation owner only, never execution authority. Each explicit GET gets one attempt. */
export function useHelperQuotaObservation(context: string) {
  const owner = useRef({ context, token: Symbol() }), serial = useRef(0);
  if (owner.current.context !== context) owner.current = { context, token: Symbol() };
  const [read, setRead] = useState<{ owner: symbol; loading: boolean; value?: Snapshot }>();
  return {
    loading: read?.owner === owner.current.token && read.loading,
    value: read?.owner === owner.current.token ? read.value : undefined,
    begin() {
      const original = owner.current.token, attempt = ++serial.current;
      setRead({ owner: original, loading: true });
      const current = () => owner.current.token === original && serial.current === attempt;
      return { accept(value: unknown) { if (current()) setRead({ owner: original, loading: false, value: snapshot(value) }); },
        reject() { if (current()) setRead({ owner: original, loading: false }); } };
    },
  };
}
function WindowCell({ value, unknown }: { value: Window; unknown: boolean }) {
  return <td className="py-2 pr-3">{unknown ? 'Unknown' : value.state === 'missing' ? 'Not shared' : value.state === 'invalid' ? 'Unavailable' : <>
    <p>{value.percent === null ? 'Usage not reported' : `${value.percent}% used`}</p>
    {value.reached && <p>Host reports limit reached.</p>}
    <p>{value.reset ? `Resets ${value.reset}` : 'Reset not reported'}</p>
  </>}</td>;
}
export function RemoteHelperQuota({ host, connected, loading, value }: { host: string; connected: boolean; loading: boolean; value?: Snapshot }) {
  return <section aria-label="Host helper quota" className="space-y-2 text-xs">
    <h3 className="text-sm font-medium">Helper provider quota</h3>
    {!connected ? <p role="status">Reconnect to read helper quota.</p> : loading ? <p role="status">Reading helper quota on {host}…</p>
      : !value ? <p role="status">Helper quota is unavailable on {host}. Refresh host settings to read again.</p> : <>
        <p>Host read on {host}: {value.serverTime}.</p>
        {!value.rows.length ? <p>The host shared no provider quota entries.</p> : <table aria-label={`Helper provider quota on ${host}`} className="w-full text-left">
          <thead><tr>{['Provider', 'Plan status', 'Weekly usage', '5-hour usage', 'Observed'].map(label => <th key={label} scope="col" className="pr-3">{label}</th>)}</tr></thead>
          <tbody>{value.rows.map((row, index) => <tr key={index} className="border-t border-surface-0 align-top">
            <th scope="row" className="py-2 pr-3 font-normal">{row.provider}</th><td className="py-2 pr-3" colSpan={row.grouped ? 3 : 1}>{row.status}</td>
            {!row.grouped && <><WindowCell value={row.weekly} unknown={row.unknown} /><WindowCell value={row.fiveHour} unknown={row.unknown} /></>}
            <td className="py-2">{row.asOf ?? 'Not reported'}</td>
          </tr>)}</tbody>
        </table>}
        <p>Host-reported evidence at read time. Percentages refer to each provider's plan, not comparable capacity or token cost. Model-specific limits are not shown. Auto may still skip a provider for other reasons.</p>
      </>}
  </section>;
}
