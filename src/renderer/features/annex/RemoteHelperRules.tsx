import { activeHelperAutoRule, helperAutoRuleStatus, isHelperAutoRule, type HelperAutoRule } from '../../../shared/helper-auto-rules';
import { providerName } from '../settings/helper-auto-pick';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function snapshot(value: unknown): { serverTime: string; now: number; rules: HelperAutoRule[] } | undefined {
  if (!object(value) || typeof value.serverTime !== 'string' || value.serverTime.length > 40
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value.serverTime)) return;
  const now = Date.parse(value.serverTime);
  if (!Number.isFinite(now) || new Date(now).toISOString().slice(0, 19) !== value.serverTime.slice(0, 19)) return;
  if (!object(value.autoRules) || !Array.isArray(value.autoRules.rules) || value.autoRules.rules.length > 1000) return;
  const rules = value.autoRules.rules;
  if (!rules.every(rule => isHelperAutoRule(rule) && rule.zone.length <= 128) || new Set(rules.map(rule => rule.id)).size !== rules.length) return;
  return { serverTime: new Date(now).toISOString(), now, rules };
}

/** A snapshot of saved preferences, not a prediction of the provider a future start will use. */
export function RemoteHelperRules({ host, connected, loading, value }: { host: string; connected: boolean; loading: boolean; value?: unknown }) {
  const read = snapshot(value);
  const winner = read && activeHelperAutoRule(read.rules, read.now);
  return <section aria-label="Host scheduled provider preferences" className="space-y-2 text-xs">
    <h3 className="text-sm font-medium">Scheduled provider preferences</h3>
    {!connected ? <p role="status">Reconnect to read scheduled provider preferences.</p>
      : loading ? <p role="status">Reading scheduled provider preferences on {host}…</p>
        : !read ? <p role="status">Scheduled provider preferences are unavailable on {host}. Refresh host settings to read again.</p> : <>
          <p>Host read on {host}: {read.serverTime}. States are at this read time.</p>
          <p>For new Auto helpers only. The newest active rule wins, then its stable ID. A preferred provider must pass every limit, reserve and pressure check. Explicit provider and model choices still win.</p>
          <p>{winner ? `Why this provider: rule ${winner.id} prefers ${providerName(winner.provider)} when eligible. If it is ineligible, Smart routing uses its usual selection.` : 'No active rule. Smart routing uses its usual selection.'}</p>
          {!read.rules.length ? <p>No scheduled provider preferences were saved on this host at read time.</p> : <table aria-label={`Scheduled provider preferences on ${host}`} className="w-full text-left">
            <thead><tr>{['Rule', 'Provider', 'State', 'UTC window', 'Display zone', 'Precedence'].map(label => <th key={label} scope="col" className="pr-3">{label}</th>)}</tr></thead>
            <tbody>{read.rules.map(rule => <tr key={rule.id} className="border-t border-surface-0 align-top">
              <th scope="row" className="py-2 pr-3 font-normal">{rule.id}</th>
              <td className="py-2 pr-3">{providerName(rule.provider)}</td>
              <td className="py-2 pr-3">{helperAutoRuleStatus(rule, read.now)}</td>
              <td className="py-2 pr-3">{new Date(rule.startMs).toISOString()} to {new Date(rule.endMs).toISOString()}. End exclusive.</td>
              <td className="py-2 pr-3">{rule.zone}</td>
              <td className="py-2">{winner?.id === rule.id ? 'Preferred when eligible' : helperAutoRuleStatus(rule, read.now) === 'Active' ? 'Another active rule takes precedence.' : 'Not active at read time'}</td>
            </tr>)}</tbody>
          </table>}
          <p>The display zone does not change these UTC instants. Refresh host settings for a new observation.</p>
        </>}
  </section>;
}
