import { useEffect, useState } from 'react';
import {
  DEFAULT_HELPER_AUTO_RULE_PRIORITY, HELPER_AUTO_RULE_PRIORITY_MAX, HELPER_AUTO_RULE_PRIORITY_MIN, HELPER_AUTO_RULE_PROVIDERS, activeHelperAutoRules, helperAutoRulePriority,
  helperAutoRuleStatus, isHelperAutoRuleChange, type HelperAutoRule, type HelperAutoRuleChange,
} from '../../../shared/helper-auto-rules';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { settingsHelp, settingsInput } from './SettingsLayout';
import { providerName } from './helper-auto-pick';

/** The only kind of routing rule there is. */
const RULE_KIND = 'Time window';

const utcInput = (ms: number) => new Date(ms).toISOString().slice(0, -1);

function displayWindow(rule: HelperAutoRule): string {
  const format = new Intl.DateTimeFormat(undefined, { timeZone: rule.zone, dateStyle: 'medium', timeStyle: 'short' });
  return `${format.format(rule.startMs)} to ${format.format(rule.endMs)} (${rule.zone})`;
}

/** A rule's state as a badge: the words carry it, and the dot and tint mark the active one. */
export function RuleStatusBadge({ status }: { status: ReturnType<typeof helperAutoRuleStatus> }) {
  const active = status === 'Active';
  return (
    <span data-status={status} className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 ${textRole.meta} ${textRole.emphasis} text-ctp-text ${active ? 'border-ctp-success bg-ctp-success/10' : 'border-ctp-overlay1'}`}>
      {active && <span aria-hidden="true" className="h-2 w-2 rounded-full bg-ctp-success" />}
      {status}
    </span>
  );
}

function TimeWindowRuleRow({ rule, now, fallback, editable, busy, onEdit, onDelete }: {
  rule: HelperAutoRule;
  now: number;
  /** How many active rules are tried before this one; 0 for the first, or for a rule that is not active. */
  fallback: number;
  editable: boolean;
  busy: boolean;
  onEdit: (rule: HelperAutoRule) => void;
  onDelete: (id: string) => void;
}) {
  const status = helperAutoRuleStatus(rule, now);
  const priority = helperAutoRulePriority(rule);
  return (
    <li className={`mt-2 ${textRole.label}`} data-testid={`helper-auto-rule-${rule.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={textRole.emphasis}>{providerName(rule.provider)}</span>
        <span className={textRole.help} data-testid={`helper-auto-rule-${rule.id}-kind`}>{RULE_KIND}</span>
        <RuleStatusBadge status={status} />
        {priority !== DEFAULT_HELPER_AUTO_RULE_PRIORITY && <span className={textRole.help} data-testid={`helper-auto-rule-${rule.id}-priority`}>Priority {priority}</span>}
        {/* One unit, so a narrow row never splits them. */}
        <span className="flex gap-2">
          <Button disabled={busy || !editable} onClick={() => onEdit(rule)} aria-label={`Edit rule ${rule.id}`}>Edit</Button>
          <Button kind="danger" disabled={busy || !editable} onClick={() => onDelete(rule.id)} aria-label={`Delete rule ${rule.id}`}>Delete</Button>
        </span>
      </div>
      <p className={settingsHelp}>{displayWindow(rule)}</p>
      {fallback > 0 && <p className={settingsHelp}>Fallback {fallback}: used when the active rules ahead of it have no eligible provider.</p>}
      <details className={settingsHelp}>
        <summary>Details</summary>
        <p className="break-all">Rule ID {rule.id}</p>
        <p className="break-all">UTC window {new Date(rule.startMs).toISOString()} to {new Date(rule.endMs).toISOString()} (end exclusive).</p>
      </details>
    </li>
  );
}

function TimeWindowRuleForm({ editing, now, editable, busy, onSave, onCancel }: {
  editing: HelperAutoRule | 'new';
  now: number;
  editable: boolean;
  busy: boolean;
  onSave: (change: HelperAutoRuleChange) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [provider, setProvider] = useState<HelperAutoRule['provider']>(editing === 'new' ? HELPER_AUTO_RULE_PROVIDERS[0] : editing.provider);
  const [start, setStart] = useState(utcInput(editing === 'new' ? now : editing.startMs));
  const [end, setEnd] = useState(utcInput(editing === 'new' ? now + 3600000 : editing.endMs));
  const [zone, setZone] = useState(editing === 'new' ? Intl.DateTimeFormat().resolvedOptions().timeZone : editing.zone);
  const [priority, setPriority] = useState(String(editing === 'new' ? DEFAULT_HELPER_AUTO_RULE_PRIORITY : helperAutoRulePriority(editing)));
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    // Number('') is 0, so an emptied field is refused here instead of saved as the default.
    const priorityValue = /^-?\d+$/.test(priority.trim()) ? Number(priority) : NaN;
    const change = {
      operation: editing === 'new' ? 'create' as const : 'update' as const,
      ...(editing !== 'new' && { id: editing.id }),
      provider,
      startMs: Date.parse(`${start}Z`),
      endMs: Date.parse(`${end}Z`),
      zone,
      // The default is left out: a rule saved without one stays as it was, and saving 0 clears one.
      ...(priorityValue !== DEFAULT_HELPER_AUTO_RULE_PRIORITY && { priority: priorityValue }),
    };
    if (!isHelperAutoRuleChange(change)) {
      setError(`Choose a provider, a UTC end later than the start, a valid IANA display zone, and a whole-number priority from ${HELPER_AUTO_RULE_PRIORITY_MIN} to ${HELPER_AUTO_RULE_PRIORITY_MAX}.`);
      return;
    }
    if (await onSave(change)) onCancel();
  };

  return (
    <form className="mt-2 flex flex-col gap-2" aria-label="Time window routing rule" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <p className={settingsHelp}>{RULE_KIND}</p>
      <label className={settingsHelp}>Provider
        <select className={settingsInput} aria-label="Rule provider" disabled={busy} value={provider} onChange={(event) => setProvider(event.target.value as HelperAutoRule['provider'])}>
          {HELPER_AUTO_RULE_PROVIDERS.map((p) => <option key={p} value={p}>{providerName(p)}</option>)}
        </select>
      </label>
      <label className={settingsHelp}>Start (UTC, inclusive)<input className={settingsInput} aria-label="Rule start UTC" type="datetime-local" step="0.001" required disabled={busy} value={start} onChange={(e) => setStart(e.target.value)} /></label>
      <label className={settingsHelp}>End (UTC, exclusive)<input className={settingsInput} aria-label="Rule end UTC" type="datetime-local" step="0.001" required disabled={busy} value={end} onChange={(e) => setEnd(e.target.value)} /></label>
      <label className={settingsHelp}>Display zone<input className={settingsInput} aria-label="Rule display zone" required disabled={busy} value={zone} onChange={(e) => setZone(e.target.value)} /></label>
      <p className={settingsHelp}>Display zone only changes how times are shown.</p>
      <label className={settingsHelp}>Priority<input className={settingsInput} aria-label="Rule priority" type="number" min={HELPER_AUTO_RULE_PRIORITY_MIN} max={HELPER_AUTO_RULE_PRIORITY_MAX} step={1} required disabled={busy} value={priority} onChange={(e) => setPriority(e.target.value)} /></label>
      <p className={settingsHelp}>When active rules overlap, the higher priority is tried first. At the same priority the shorter window comes first, then the newest rule. If a rule&apos;s provider is not eligible, the next active rule is tried.</p>
      {error && <p className={textRole.error} role="alert">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !editable}>Save rule</Button>
        <Button kind="quiet" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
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

  useEffect(() => {
    const offset = Date.parse(serverTime) - Date.now();
    setNow(Date.now() + offset);
    const timer = setInterval(() => setNow(Date.now() + offset), 1000);
    return () => clearInterval(timer);
  }, [serverTime]);

  const order = activeHelperAutoRules(rules, now);
  const winner = order[0];

  return (
    <div className="mt-3" data-testid="helper-auto-rules">
      <div className={`flex items-center gap-2 ${textRole.label}`}>
        <span>Routing rules</span>
        <Button disabled={busy || !editable} onClick={() => setEditing('new')}>Add rule</Button>
      </div>
      <p className={settingsHelp}>Steers new Auto helpers. A provider or model you choose yourself still wins.</p>
      <p className={settingsHelp} data-testid="helper-auto-rules-why">
        {!winner ? 'No active rule. Smart routing picks as usual.'
          : `${providerName(winner.provider)} is preferred now, when eligible.${order.length > 1 ? ' If it is not, the next active rule is tried.' : ''}`}
      </p>
      <ul>
        {rules.map((rule) => (
          <TimeWindowRuleRow
            key={rule.id}
            rule={rule}
            now={now}
            fallback={Math.max(0, order.findIndex((active) => active.id === rule.id))}
            editable={editable}
            busy={busy}
            onEdit={setEditing}
            onDelete={(id) => void onSave({ operation: 'delete', id })}
          />
        ))}
      </ul>
      {editing && (
        <TimeWindowRuleForm
          key={editing === 'new' ? 'new' : editing.id}
          editing={editing}
          now={now}
          editable={editable}
          busy={busy}
          onSave={onSave}
          onCancel={() => setEditing(null)}
        />
      )}
    </div>
  );
}
