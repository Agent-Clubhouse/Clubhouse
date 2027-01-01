import { activeHelperAutoRules, helperAutoRulePriority, helperAutoRuleStatus, isHelperAutoRule, type HelperAutoRule } from '../../../shared/helper-auto-rules';
import { providerName } from '../settings/helper-auto-pick';
import { RuleStatusBadge } from '../settings/HelperAutoRules';
import { isRecord } from '../../../shared/records';

function snapshot(value: unknown): { serverTime: string; now: number; rules: HelperAutoRule[] } | undefined {
  if (!isRecord(value) || typeof value.serverTime !== 'string' || value.serverTime.length > 40
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value.serverTime)) return;
  const now = Date.parse(value.serverTime);
  if (!Number.isFinite(now) || new Date(now).toISOString().slice(0, 19) !== value.serverTime.slice(0, 19)) return;
  if (!isRecord(value.autoRules) || !Array.isArray(value.autoRules.rules) || value.autoRules.rules.length > 1000) return;
  const rules = value.autoRules.rules;
  if (!rules.every(rule => isHelperAutoRule(rule) && rule.zone.length <= 128) || new Set(rules.map(rule => rule.id)).size !== rules.length) return;
  return { serverTime: new Date(now).toISOString(), now, rules };
}

/** A snapshot of saved preferences, not a prediction of the provider a future start will use. */
export function RemoteHelperRules({ host, connected, loading, value }: { host: string; connected: boolean; loading: boolean; value?: unknown }) {
  const read = snapshot(value);
  const order = read ? activeHelperAutoRules(read.rules, read.now) : [];
  const winner = order[0];
  /** 0 is tried first; -1 is not active at the read time. */
  const place = (rule: HelperAutoRule) => order.findIndex((active) => active.id === rule.id);
  return <section aria-label="Host routing rules" className="space-y-2 text-xs">
    <h3 className="text-sm font-medium">Routing rules</h3>
    {!connected ? <p role="status">Reconnect to read routing rules.</p>
      : loading ? <p role="status">Reading routing rules on {host}…</p>
        : !read ? <p role="status">Routing rules are unavailable on {host}. Refresh host settings to read again.</p> : <>
          <p>Host read on {host} at {read.serverTime}. States are at this read time.</p>
          <p>Rules guide new Auto helpers when eligible without overriding explicit provider or model choices.</p>
          <p>{!winner ? 'No active rule, so Smart routing uses its usual selection.'
            : `Active rule ${winner.id} prefers ${providerName(winner.provider)} when eligible.${order.length > 1 ? ' If it is not, the next active rule is tried in order.' : ''}`}</p>
          {!read.rules.length ? <p>No routing rules were saved on this host at read time.</p> : <table aria-label={`Routing rules on ${host}`} className="w-full text-left">
            <thead><tr>{['Rule', 'Type', 'Provider', 'State', 'Priority', 'UTC window', 'Display zone', 'Precedence'].map(label => <th key={label} scope="col" className="pr-3">{label}</th>)}</tr></thead>
            <tbody>{read.rules.map(rule => <tr key={rule.id} className="border-t border-surface-0 align-top">
              <th scope="row" className="py-2 pr-3 font-normal">{rule.id}</th>
              <td className="py-2 pr-3">Time window</td>
              <td className="py-2 pr-3">{providerName(rule.provider)}</td>
              <td className="py-2 pr-3"><RuleStatusBadge status={helperAutoRuleStatus(rule, read.now)} /></td>
              <td className="py-2 pr-3">{helperAutoRulePriority(rule)}</td>
              <td className="py-2 pr-3">{new Date(rule.startMs).toISOString()} to {new Date(rule.endMs).toISOString()}. End exclusive.</td>
              <td className="py-2 pr-3">{rule.zone}</td>
              <td className="py-2">{place(rule) === 0 ? 'Preferred when eligible' : place(rule) > 0 ? `Fallback ${place(rule)} when the rules ahead of it are not eligible` : 'Not active at read time'}</td>
            </tr>)}</tbody>
          </table>}
          {read.rules.length > 0 && <p>When active rules overlap, the higher priority is tried first. At the same priority the shorter window comes first, then the newest rule. If a rule&apos;s provider is not eligible, the next active rule is tried.</p>}
          <p>The display zone does not change these UTC instants. Refresh host settings for a new observation.</p>
        </>}
  </section>;
}
