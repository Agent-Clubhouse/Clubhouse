import { useEffect, useState } from 'react';
import { activeHelperAutoRule, helperAutoRuleStatus, isHelperAutoRuleChange, type HelperAutoRule, type HelperAutoRuleChange } from '../../../shared/helper-auto-rules';
import { Button } from '../../components/Button';
import { settingsHelp, settingsInput } from './SettingsLayout';
import { providerName } from './helper-auto-pick';

const utcInput = (ms: number) => new Date(ms).toISOString().slice(0, -1);
function displayWindow(rule: HelperAutoRule): string {
  const format = new Intl.DateTimeFormat(undefined, { timeZone: rule.zone, dateStyle: 'medium', timeStyle: 'short' });
  return `${format.format(rule.startMs)} to ${format.format(rule.endMs)} (${rule.zone})`;
}

export function HelperAutoRules({ rules, editable, busy, serverTime, onSave }: {
  rules: HelperAutoRule[];
  editable: boolean;
  busy: boolean;
  serverTime: string;
  onSave: (change: HelperAutoRuleChange) => Promise<boolean>;
}) {
  const [now, setNow] = useState(Date.parse(serverTime));
  const [editing, setEditing] = useState<HelperAutoRule | 'new' | null>(null);
  const [provider, setProvider] = useState<HelperAutoRule['provider']>('claude-code');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [zone, setZone] = useState('UTC');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const offset = Date.parse(serverTime) - Date.now();
    setNow(Date.now() + offset);
    const timer = setInterval(() => setNow(Date.now() + offset), 1000);
    return () => clearInterval(timer);
  }, [serverTime]);
  const winner = activeHelperAutoRule(rules, now);
  const open = (rule: HelperAutoRule | 'new') => {
    setEditing(rule);
    setError(null);
    setProvider(rule === 'new' ? 'claude-code' : rule.provider);
    setStart(utcInput(rule === 'new' ? now : rule.startMs));
    setEnd(utcInput(rule === 'new' ? now + 3600000 : rule.endMs));
    setZone(rule === 'new' ? Intl.DateTimeFormat().resolvedOptions().timeZone : rule.zone);
  };
  const save = async () => {
    const change = { operation: editing === 'new' ? 'create' as const : 'update' as const,
      ...(editing && editing !== 'new' && { id: editing.id }), provider,
      startMs: Date.parse(`${start}Z`), endMs: Date.parse(`${end}Z`), zone };
    if (!isHelperAutoRuleChange(change)) { setError('Choose a provider, a UTC end later than the start, and a valid IANA display zone.'); return; }
    if (await onSave(change)) setEditing(null);
  };
  return (
    <div className="mt-3" data-testid="helper-auto-rules">
      <div className="flex items-center gap-2 text-[13px] text-ctp-text">
        <span>Scheduled provider preferences</span>
        <Button kind="quiet" disabled={busy || !editable} onClick={() => open('new')}>Add rule</Button>
      </div>
      <p className={settingsHelp}>For new Auto helpers only. The newest active rule wins, then its stable ID. A preferred provider must pass every limit, reserve and pressure check. Explicit provider and model choices still win.</p>
      <p className={settingsHelp} data-testid="helper-auto-rules-why">
        {winner ? `Why this provider: rule ${winner.id} prefers ${providerName(winner.provider)} when eligible. If it is ineligible, Smart routing uses its usual selection.` : 'No active rule. Smart routing uses its usual selection.'}
      </p>
      <ul>
        {rules.map((rule) => (
          <li key={rule.id} className="mt-2 text-[13px] text-ctp-text" data-testid={`helper-auto-rule-${rule.id}`}>
            <div className="flex items-center gap-2">
              <span>{providerName(rule.provider)}</span><span>{helperAutoRuleStatus(rule, now)}</span>
              <Button kind="quiet" disabled={busy || !editable} onClick={() => open(rule)} aria-label={`Edit rule ${rule.id}`}>Edit</Button>
              <Button kind="quiet" disabled={busy || !editable} onClick={() => void onSave({ operation: 'delete', id: rule.id })} aria-label={`Delete rule ${rule.id}`}>Delete</Button>
            </div>
            <p className={settingsHelp}>{displayWindow(rule)}</p>
            <p className={settingsHelp}>UTC: {new Date(rule.startMs).toISOString()} to {new Date(rule.endMs).toISOString()}. End exclusive.</p>
            {helperAutoRuleStatus(rule, now) === 'Active' && winner?.id !== rule.id && <p className={settingsHelp}>Another active rule takes precedence.</p>}
          </li>
        ))}
      </ul>
      {editing && (
        <form className="mt-2 flex flex-col gap-2" aria-label="Provider preference rule" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label className={settingsHelp}>Provider
            <select className={settingsInput} aria-label="Rule provider" disabled={busy} value={provider} onChange={(event) => setProvider(event.target.value as HelperAutoRule['provider'])}>
              {(['claude-code', 'codex-cli', 'copilot-cli'] as const).map((p) => <option key={p} value={p}>{providerName(p)}</option>)}
            </select>
          </label>
          <label className={settingsHelp}>Start (UTC, inclusive)<input className={settingsInput} aria-label="Rule start UTC" type="datetime-local" step="0.001" required disabled={busy} value={start} onChange={(e) => setStart(e.target.value)} /></label>
          <label className={settingsHelp}>End (UTC, exclusive)<input className={settingsInput} aria-label="Rule end UTC" type="datetime-local" step="0.001" required disabled={busy} value={end} onChange={(e) => setEnd(e.target.value)} /></label>
          <label className={settingsHelp}>Display zone<input className={settingsInput} aria-label="Rule display zone" required disabled={busy} value={zone} onChange={(e) => setZone(e.target.value)} /></label>
          <p className={settingsHelp}>The display zone does not change these UTC instants. Editing keeps the rule’s original creation order.</p>
          {error && <p className="text-xs text-ctp-error" role="alert">{error}</p>}
          <div className="flex gap-2"><Button type="submit" disabled={busy || !editable}>Save rule</Button><Button kind="quiet" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button></div>
        </form>
      )}
    </div>
  );
}
