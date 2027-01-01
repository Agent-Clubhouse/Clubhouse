import { useId, useState } from 'react';
import {
  REMOTE_MCP_LIMITS, parseRemoteMcpArgs, remoteMcpInput,
  type RemoteMcpCheck, type RemoteMcpCheckMethod, type RemoteMcpServerInput, type RemoteMcpToolAccess,
} from '../../../shared/remote-mcp';
import { errorText } from '../../../shared/error-text';
import { Button } from '../../components/Button';
import { SettingsField, SettingsSelectField, SettingsToggleField, settingsError, settingsHelp, settingsInput, settingsLabel, settingsTextArea } from '../settings/SettingsLayout';

/** What the fields hold while they are typed: both ways to check are kept, so switching between them loses nothing. */
interface Draft {
  name: string;
  url: string;
  scopes: string;
  toolAccess: RemoteMcpToolAccess;
  enabled: boolean;
  idleMinutes: string;
  burstSeconds: string;
  mode: RemoteMcpCheck['mode'];
  tool: string;
  args: string;
  checkUrl: string;
  method: RemoteMcpCheckMethod;
  field: string;
}

function draftOf({ name, url, scopes, toolAccess, wake }: RemoteMcpServerInput): Draft {
  const { check } = wake;
  return {
    name, url, scopes, toolAccess,
    enabled: wake.enabled, idleMinutes: String(wake.idleMinutes), burstSeconds: String(wake.burstSeconds),
    mode: check.mode, field: check.field,
    tool: check.mode === 'tool' ? check.tool : '',
    args: check.mode === 'tool' && Object.keys(check.args).length ? JSON.stringify(check.args, null, 2) : '',
    checkUrl: check.mode === 'endpoint' ? check.url : '',
    method: check.mode === 'endpoint' ? check.method : 'GET',
  };
}

/** The settings the draft stands for. Throws what to fix, in words for the person. */
function inputOf(draft: Draft): RemoteMcpServerInput {
  const check: RemoteMcpCheck = draft.mode === 'tool'
    ? { mode: 'tool', tool: draft.tool, args: parseRemoteMcpArgs(draft.args), field: draft.field }
    : { mode: 'endpoint', url: draft.checkUrl, method: draft.method, field: draft.field };
  return remoteMcpInput({
    name: draft.name, url: draft.url, scopes: draft.scopes, toolAccess: draft.toolAccess,
    wake: { enabled: draft.enabled, idleMinutes: Number(draft.idleMinutes || NaN), burstSeconds: Number(draft.burstSeconds || NaN), check },
  });
}

/** A labelled text box across the page. */
function TextRow({ label, help, value, onChange, ...input }: { label: string; help?: string; value: string; onChange: (value: string) => void; placeholder?: string; maxLength?: number; autoFocus?: boolean }) {
  const id = useId();
  return (
    <div className="py-2">
      <label htmlFor={id} className={settingsLabel}>{label}</label>
      <input id={id} className={`${settingsInput} w-full`} value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} autoComplete="off" aria-describedby={help ? `${id}-help` : undefined} {...input} />
      {help && <p id={`${id}-help`} className={`${settingsHelp} mt-1`}>{help}</p>}
    </div>
  );
}

function NumberRow({ label, help, unit, range, value, onChange }: { label: string; help: string; unit: string; range: { min: number; max: number }; value: string; onChange: (value: string) => void }) {
  const id = useId();
  return (
    <SettingsField label={label} help={help} htmlFor={id}>
      <input id={id} type="number" className={`${settingsInput} w-20`} min={range.min} max={range.max} value={value} onChange={(e) => onChange(e.target.value)} />
      <span className={settingsHelp}>{unit}</span>
    </SettingsField>
  );
}

export function RemoteMcpForm({ initial, signedIn, agentName, saving, saveError, onSave, onCancel }: {
  initial: RemoteMcpServerInput;
  /** Changing the address or scopes will end a sign-in. */
  signedIn: boolean;
  agentName: string;
  saving: boolean;
  saveError: string | null;
  onSave: (input: RemoteMcpServerInput) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(initial));
  const [problem, setProblem] = useState<string | null>(null);
  const argsId = useId();
  const set = (change: Partial<Draft>) => { setDraft((d) => ({ ...d, ...change })); setProblem(null); };
  const endsSignIn = signedIn && (draft.url.trim() !== initial.url || draft.scopes.trim() !== initial.scopes);

  const submit = () => {
    let input: RemoteMcpServerInput;
    try { input = inputOf(draft); } catch (err) {
      // telemetry-exempt: a field to fix, shown under the form
      setProblem(errorText(err));
      return;
    }
    onSave(input);
  };
  const error = problem ?? saveError;

  return (
    <form className="rounded-md border border-surface-0 px-3.5 pt-2 pb-3.5" data-testid="remote-mcp-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <TextRow label="Name" value={draft.name} onChange={(name) => set({ name })} maxLength={REMOTE_MCP_LIMITS.name} autoFocus />
      <TextRow label="Server address" value={draft.url} onChange={(url) => set({ url })} placeholder="https://example.com/mcp" />
      <TextRow label="Scopes (optional)" help="Leave empty to ask for what the service suggests." value={draft.scopes} onChange={(scopes) => set({ scopes })} />
      <SettingsToggleField
        label="Read-only tools only"
        help={draft.toolAccess === 'read'
          ? `${agentName} gets only the tools the service marks as read only.`
          : `${agentName} can use every tool, including ones that send, change or delete things. Codex runs them without asking you first.`}
        checked={draft.toolAccess === 'read'}
        onChange={(readOnly) => set({ toolAccess: readOnly ? 'read' : 'all' })}
      />
      <SettingsToggleField
        label="Wake for new activity"
        help={`Clubhouse checks this service while the app is open and wakes ${agentName} when something is new. Each wake uses tokens.`}
        checked={draft.enabled}
        onChange={(enabled) => set({ enabled })}
      />
      {draft.enabled && (
        <div data-testid="remote-mcp-wake-fields">
          <NumberRow label="Check every" help="When it’s quiet" unit="minutes" range={REMOTE_MCP_LIMITS.idleMinutes} value={draft.idleMinutes} onChange={(idleMinutes) => set({ idleMinutes })} />
          <NumberRow label="After new activity, check every" help="Slows down again as it goes quiet" unit="seconds" range={REMOTE_MCP_LIMITS.burstSeconds} value={draft.burstSeconds} onChange={(burstSeconds) => set({ burstSeconds })} />
          <SettingsSelectField
            label="How to check"
            value={draft.mode}
            options={[{ value: 'tool', label: 'Use a tool' }, { value: 'endpoint', label: 'Open a web address' }]}
            onChange={(mode) => set({ mode: mode as Draft['mode'] })}
          />
          {draft.mode === 'tool' ? (
            <>
              <TextRow label="Tool or event" help="Leave empty to follow the service’s events, if it has them. The tool runs on every check, so pick one that only reads." value={draft.tool} onChange={(tool) => set({ tool })} placeholder="list_unread" />
              <div className="py-2">
                <label htmlFor={argsId} className={settingsLabel}>Arguments (optional)</label>
                <textarea id={argsId} className={settingsTextArea} rows={3} spellCheck={false} value={draft.args} onChange={(e) => set({ args: e.target.value })} placeholder={'{"limit": 5}'} />
              </div>
            </>
          ) : (
            <>
              <TextRow label="Address to check" help="Must be on the same site as the server address." value={draft.checkUrl} onChange={(checkUrl) => set({ checkUrl })} placeholder="https://example.com/api/unread" />
              <SettingsSelectField
                label="Request type"
                value={draft.method}
                options={(['GET', 'POST', 'HEAD'] as const).map((method) => ({ value: method, label: method }))}
                onChange={(method) => set({ method: method as RemoteMcpCheckMethod })}
              />
            </>
          )}
          <TextRow label="Field to watch (optional)" help="A number counts as new when it goes up. Leave empty to compare the whole answer." value={draft.field} onChange={(field) => set({ field })} placeholder="unreadCount" />
        </div>
      )}
      {endsSignIn && <p className={`${settingsHelp} mt-2`}>Saving this ends the current sign-in. You’ll sign in again.</p>}
      {error && <p role="alert" className={`${settingsError} mt-2`}>{error}</p>}
      <div className="flex justify-end gap-2 mt-3">
        <Button onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button type="submit" kind="primary" disabled={saving}>Save</Button>
      </div>
    </form>
  );
}
