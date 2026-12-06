import { useEffect, useState } from 'react';
import { activeHelperAutoRule, helperAutoRuleStatus, isHelperAutoRuleChange, type HelperAutoRule, type HelperAutoRuleChange } from '../../../shared/helper-auto-rules';
import { Button } from '../../components/Button';
import { settingsHelp, settingsInput } from './SettingsLayout';
import { providerName } from './helper-auto-pick';

export type RoutingRuleKind = 'time-window';

export interface TimeWindowRoutingRule {
  kind: 'time-window';
  rule: HelperAutoRule;
}

export type RoutingRuleItem = TimeWindowRoutingRule;

export const ROUTING_RULE_KIND_LABELS: Record<RoutingRuleKind, string> = {
  'time-window': 'Time window',
};

const utcInput = (ms: number) => new Date(ms).toISOString().slice(0, -1);

function displayWindow(rule: HelperAutoRule): string {
  const format = new Intl.DateTimeFormat(undefined, { timeZone: rule.zone, dateStyle: 'medium', timeStyle: 'short' });
  return `${format.format(rule.startMs)} to ${format.format(rule.endMs)} (${rule.zone})`;
}

function TimeWindowRuleRow({ rule, now, isWinner, editable, busy, onEdit, onDelete }: {
  rule: HelperAutoRule;
  now: number;
  isWinner: boolean;
  editable: boolean;
  busy: boolean;
  onEdit: (rule: HelperAutoRule) => void;
  onDelete: (id: string) => void;
}) {
  const status = helperAutoRuleStatus(rule, now);
  return (
    <li className="mt-2 text-[13px] text-ctp-text" data-testid={`helper-auto-rule-${rule.id}`}>
      <div className="flex items-center gap-2">
        <span>{providerName(rule.provider)}</span>
        <span className="text-xs text-ctp-overlay1" data-testid={`helper-auto-rule-${rule.id}-kind`}>{ROUTING_RULE_KIND_LABELS['time-window']}</span>
        <span>{status}</span>
        <Button kind="quiet" disabled={busy || !editable} onClick={() => onEdit(rule)} aria-label={`Edit rule ${rule.id}`}>Edit</Button>
        <Button kind="quiet" disabled={busy || !editable} onClick={() => onDelete(rule.id)} aria-label={`Delete rule ${rule.id}`}>Delete</Button>
      </div>
      <p className={settingsHelp}>{displayWindow(rule)}</p>
      <p className={settingsHelp}>UTC window {new Date(rule.startMs).toISOString()} to {new Date(rule.endMs).toISOString()} (end exclusive).</p>
      {status === 'Active' && !isWinner && <p className={settingsHelp}>Another active rule takes precedence.</p>}
    </li>
  );
}

function RoutingRuleRow({ item, now, winnerId, editable, busy, onEdit, onDelete }: {
  item: RoutingRuleItem;
  now: number;
  winnerId: string | undefined;
  editable: boolean;
  busy: boolean;
  onEdit: (rule: HelperAutoRule) => void;
  onDelete: (id: string) => void;
}) {
  switch (item.kind) {
    case 'time-window':
      return (
        <TimeWindowRuleRow
          rule={item.rule}
          now={now}
          isWinner={winnerId === item.rule.id}
          editable={editable}
          busy={busy}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      );
  }
}

function TimeWindowRuleForm({ editing, now, editable, busy, onSave, onCancel }: {
  editing: HelperAutoRule | 'new';
  now: number;
  editable: boolean;
  busy: boolean;
  onSave: (change: HelperAutoRuleChange) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [provider, setProvider] = useState<HelperAutoRule['provider']>(editing === 'new' ? 'claude-code' : editing.provider);
  const [start, setStart] = useState(utcInput(editing === 'new' ? now : editing.startMs));
  const [end, setEnd] = useState(utcInput(editing === 'new' ? now + 3600000 : editing.endMs));
  const [zone, setZone] = useState(editing === 'new' ? Intl.DateTimeFormat().resolvedOptions().timeZone : editing.zone);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const change = {
      operation: editing === 'new' ? 'create' as const : 'update' as const,
      ...(editing !== 'new' && { id: editing.id }),
      provider,
      startMs: Date.parse(`${start}Z`),
      endMs: Date.parse(`${end}Z`),
      zone,
    };
    if (!isHelperAutoRuleChange(change)) {
      setError('Choose a provider, a UTC end later than the start, and a valid IANA display zone.');
      return;
    }
    if (await onSave(change)) onCancel();
  };

  return (
    <form className="mt-2 flex flex-col gap-2" aria-label="Time window routing rule" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <p className={settingsHelp}>{ROUTING_RULE_KIND_LABELS['time-window']}</p>
      <label className={settingsHelp}>Provider
        <select className={settingsInput} aria-label="Rule provider" disabled={busy} value={provider} onChange={(event) => setProvider(event.target.value as HelperAutoRule['provider'])}>
          {(['claude-code', 'codex-cli', 'copilot-cli'] as const).map((p) => <option key={p} value={p}>{providerName(p)}</option>)}
        </select>
      </label>
      <label className={settingsHelp}>Start (UTC, inclusive)<input className={settingsInput} aria-label="Rule start UTC" type="datetime-local" step="0.001" required disabled={busy} value={start} onChange={(e) => setStart(e.target.value)} /></label>
      <label className={settingsHelp}>End (UTC, exclusive)<input className={settingsInput} aria-label="Rule end UTC" type="datetime-local" step="0.001" required disabled={busy} value={end} onChange={(e) => setEnd(e.target.value)} /></label>
      <label className={settingsHelp}>Display zone<input className={settingsInput} aria-label="Rule display zone" required disabled={busy} value={zone} onChange={(e) => setZone(e.target.value)} /></label>
      <p className={settingsHelp}>Display zone changes formatting only and keeps the saved UTC instants and creation order.</p>
      {error && <p className="text-xs text-ctp-error" role="alert">{error}</p>}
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

  const items: RoutingRuleItem[] = rules.map((rule) => ({ kind: 'time-window', rule }));
  const winner = activeHelperAutoRule(rules, now);

  return (
    <div className="mt-3" data-testid="helper-auto-rules">
      <div className="flex items-center gap-2 text-[13px] text-ctp-text">
        <span>Routing rules</span>
        <Button kind="quiet" disabled={busy || !editable} onClick={() => setEditing('new')}>Add rule</Button>
      </div>
      <p className={settingsHelp}>Rules guide new Auto helpers when eligible without overriding explicit provider or model choices.</p>
      <p className={settingsHelp} data-testid="helper-auto-rules-why">
        {winner ? `Active rule ${winner.id} prefers ${providerName(winner.provider)} when eligible.` : 'No active rule, so Smart routing uses its usual selection.'}
      </p>
      <ul>
        {items.map((item) => (
          <RoutingRuleRow
            key={item.rule.id}
            item={item}
            now={now}
            winnerId={winner?.id}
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
