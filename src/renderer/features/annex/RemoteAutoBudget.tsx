import { isAutoBudgetPolicy, type AutoBudgetPolicy } from '../../../shared/helper-auto-budget';
import { providerDescriptor } from '../../../shared/providers/descriptors';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
interface Budget { state: 'unknown' | 'absent' | 'invalid' | 'saved'; policy?: AutoBudgetPolicy }
function budget(value: unknown): Budget {
  if (!object(value) || typeof value.invalid !== 'boolean') return { state: 'unknown' };
  if (value.invalid) return { state: value.policy === null ? 'invalid' : 'unknown' };
  if (value.policy === null) return { state: 'absent' };
  return isAutoBudgetPolicy(value.policy) ? { state: 'saved', policy: value.policy } : { state: 'unknown' };
}
function snapshot(value: unknown) {
  if (!object(value) || typeof value.serverTime !== 'string' || value.serverTime.length > 40
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value.serverTime)
    || !Number.isFinite(Date.parse(value.serverTime)) || new Date(value.serverTime).toISOString().slice(0, 19) !== value.serverTime.slice(0, 19)
    || !object(value.providers) || Object.keys(value.providers).length > 32) return;
  const providers = value.providers;
  const saved = budget(value.autoBudget);
  const ids = [...new Set([...Object.keys(providers), ...Object.keys(saved.policy?.reserves ?? {})])];
  return { time: new Date(value.serverTime).toISOString(), budget: saved, rows: ids.map(id => {
    const provider = object(providers[id]) ? providers[id] : {};
    return { name: providerDescriptor(id)?.shortName ?? 'Other provider', enabled: provider.enabled, available: provider.available, candidate: provider.autoCandidate,
      reserve: saved.policy && Object.prototype.hasOwnProperty.call(saved.policy.reserves, id) ? saved.policy.reserves[id as keyof typeof saved.policy.reserves] : undefined };
  }) };
}
const status = (value: unknown, yes: string, no: string) => value === true ? yes : value === false ? no : 'Unknown';

/** Only saved configuration and explicit host flags; never inferred capacity or execution eligibility. */
export function RemoteAutoBudget({ host, connected, loading, value }: { host: string; connected: boolean; loading: boolean; value?: unknown }) {
  const read = snapshot(value);
  return <section aria-label="Host Auto budget and providers" className="space-y-2 text-xs">
    <h3 className="text-sm font-medium">Auto budget and providers</h3>
    {!connected ? <p role="status">Reconnect to read Auto budget and providers.</p> : loading ? <p role="status">Reading Auto budget and providers on {host}…</p>
      : !read ? <p role="status">Auto budget and provider settings are unavailable on {host}. Refresh host settings to read again.</p> : <>
        <p>Host read on {host}: {read.time}.</p>
        <p>Prefer useful work before quota resets: {read.budget.state === 'saved' ? read.budget.policy!.enabled ? 'Enabled (saved)' : 'Disabled (saved)'
          : read.budget.state === 'absent' ? 'No saved policy' : read.budget.state === 'invalid' ? 'Host reports an invalid saved policy' : 'Unknown'}.</p>
        {!read.rows.length ? <p>The host shared no provider settings.</p> : <table aria-label={`Auto budget and providers on ${host}`} className="w-full text-left">
          <thead><tr>{['Provider', 'Enabled', 'Available', 'Auto candidate', 'Saved keep for me (%)'].map(label => <th key={label} scope="col" className="pr-3">{label}</th>)}</tr></thead>
          <tbody>{read.rows.map((row, index) => <tr key={index} className="border-t border-surface-0 align-top">
            <th scope="row" className="py-2 pr-3 font-normal">{row.name}</th>
            <td className="py-2 pr-3">{status(row.enabled, 'Enabled', 'Disabled')}</td>
            <td className="py-2 pr-3">{status(row.available, 'Available', 'Unavailable')}</td>
            <td className="py-2 pr-3">{status(row.candidate, 'Yes', 'No')}</td>
            <td className="py-2">{row.reserve !== undefined ? `${row.reserve}% (saved)` : read.budget.state === 'saved' ? 'Not in policy' : read.budget.state === 'absent' ? 'Not saved' : 'Unknown'}</td>
          </tr>)}</tbody>
        </table>}
        <p>Saved percentages refer to each CLI's shared local login. A disabled policy can retain saved percentages. These are configuration values, not remaining quota or effective runtime gates.</p>
        <p>Provider status alone does not say Auto can start a helper. Quota, reserves, mappings and pressure checks still apply. This preference does not turn on Smart routing itself.</p>
      </>}
  </section>;
}
