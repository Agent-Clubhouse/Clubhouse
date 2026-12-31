/**
 * Settings controls the builder's Settings tab, the template editor and a
 * managed agent's Settings page share (#2895, #2898): effort, helper
 * selection, the helper template and auto-sleep. Each surface lays them out
 * in its own rows and saves them its own way. Each edits an ordinary agent
 * setting, stored where it always is.
 */
import { useId, type ReactNode } from 'react';
import { ANTIGRAVITY_MCP_ISOLATION_NOTE, isListed } from '../../../shared/managed-agents-types';
import { AGENT_IDLE_SLEEP_MINUTES, formatIdleMinutes, normalizeIdleSleep, resolveIdleSleep, type AgentIdleSleep } from '../../../shared/idle-sleep';
import { Toggle } from '../../components/Toggle';
import { Field } from '../agents/agentSettingsUi';
import { useReadFor } from '../../hooks/useRead';
import { effortWord } from '../agents/chat/effort-word';
import { useAppIdleMinutes } from '../agents/details/AutoSleepRow';
import { managed, unwrap, useLive, useManagedTemplates } from './managedApi';
import { autoPickSentence, useAutoPick } from '../settings/helper-auto-pick';

/**
 * The effort levels each model of a CLI takes, read from its model list.
 * `levelsFor('default')` is the CLI's default model's. Nothing while loading,
 * or when the list can't be read.
 */
export function useModelEfforts(cli: string | undefined, projectPath?: string): { levelsFor: (model: string) => string[]; loading: boolean } {
  // A list that can't be read leaves the Effort row only the CLI default.
  const levels = useReadFor<Record<string, string[]>>(!!cli, [cli, projectPath], () => unwrap(managed().modelEfforts(cli!, projectPath)), {});
  return {
    levelsFor: (model: string) => {
      const id = model && model !== 'default' ? model : 'default';
      return levels?.[id] ?? levels?.[id.replace(/\[1m\]$/i, '')] ?? [];
    },
    loading: !!cli && !levels,
  };
}

export function IsolateMcpsField({ value, onChange, disabled, busy, error }: {
  value?: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  busy?: boolean;
  error?: ReactNode;
}) {
  const id = useId();
  return (
    <Field label="Isolate MCPs" htmlFor={id} testId="isolate-mcps-field" help={
      <>
        {error && <span className="block text-ctp-error">{error}</span>}
        <span className="block">Block user and project MCPs and personal connectors such as Quicken, Wallet, Microsoft 365 (Outlook and SharePoint), Thumbtack, Uber Eats, Redfin, Seats.aero, Agora, and browser or computer use. Clubhouse and attached MCPs stay available.</span>
        <span className="block mt-1">Isolation also blocks ambient dev MCPs such as Claude Docs, Playwright and Azure DevOps. Claude keeps regular plugins such as swift-lsp. Codex disables plugins, including Documents, PDF, Spreadsheets and Node REPL. Attach dev MCPs explicitly, or turn isolation off to use the CLI's own tools.</span>
        <span className="block mt-1">Applies the next time the agent starts. {ANTIGRAVITY_MCP_ISOLATION_NOTE}</span>
      </>
    }>
      <Toggle id={id} aria-label="Isolate MCPs" checked={value !== false} disabled={disabled} busy={busy} onChange={onChange} />
    </Field>
  );
}

/** The Effort row's note: what the list offers for this model. */
export function effortHelp(levels: string[], loading: boolean): string {
  if (loading) return 'Reading the levels this model takes.';
  if (levels.length === 0) return 'This model has no effort levels to choose, so the CLI decides.';
  return 'How hard the model thinks. A new model or CLI goes back to the CLI default.';
}

export function EffortSelect({ id, value, levels, disabled, className, onChange, testId }: {
  id?: string;
  /** Empty: the CLI's default. */
  value: string;
  levels: string[];
  disabled?: boolean;
  className: string;
  onChange: (effort: string) => void;
  testId?: string;
}) {
  // A saved level the list doesn't have still shows as itself.
  const shown = value && !levels.includes(value) ? [...levels, value] : levels;
  return (
    <select id={id} aria-label="Effort" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={className} data-testid={testId}>
      <option value="">CLI default</option>
      {shown.map((level) => <option key={level} value={level}>{effortWord(level)}</option>)}
    </select>
  );
}

/** "Helper selection": Auto is Smart routing (#2671). Unset follows the app setting. */
export function HelperSelectionSelect({ id, value, disabled, className, onChange }: {
  id?: string;
  value: boolean | undefined;
  disabled?: boolean;
  className: string;
  onChange: (autoHelpers: boolean | undefined) => void;
}) {
  const current = value === undefined ? 'app' : value ? 'smart' : 'fixed';
  return (
    <select
      id={id}
      aria-label="Helper selection"
      value={current}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value === 'app' ? undefined : e.target.value === 'smart')}
      className={className}
    >
      <option value="app">App setting</option>
      <option value="smart">Auto</option>
      <option value="fixed">Fixed</option>
    </select>
  );
}

/** The help line under Helper selection, with what Smart routing can pick right now (#3896). */
export function HelperSelectionHelp() {
  const pick = useAutoPick();
  return <>{autoPickSentence(pick, 'Auto lets Smart routing')} This balances plan use, not cost. Fixed keeps the CLI the agent names.</>;
}

/** The app's default helper template id, or null until read. */
export function useDefaultHelperTemplate(): string | null {
  return useLive<string | null>(() => unwrap(managed().getDefaultHelperTemplate()), []).value;
}

/** "Helper template": which template its helpers start from when start_helper names none. Empty is the app's default. A retired built-in shows only while chosen. */
export function HelperTemplateSelect({ id, value, disabled, className, onChange }: {
  id?: string;
  value: string;
  disabled?: boolean;
  className: string;
  onChange: (templateId: string) => void;
}) {
  const templates = useManagedTemplates();
  const defaultId = useDefaultHelperTemplate();
  const all = templates.value ?? [];
  const defaultName = all.find((t) => t.id === defaultId)?.name;
  // A template that was deleted reads as the app's default, as start_helper treats it.
  const current = value && (templates.value === null || all.some((t) => t.id === value)) ? value : '';
  return (
    <select id={id} aria-label="Helper template" value={current} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={className}>
      <option value="">{defaultName ? `App default (${defaultName})` : 'App default'}</option>
      {value && templates.value === null && <option value={value}>{value}</option>}
      {all.filter((t) => isListed(t) || t.id === current).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
    </select>
  );
}

export const HELPER_TEMPLATE_HELP = 'What its helpers start from when it names no template. App default follows the Helpers page in Settings.';

/** "Auto-sleep": this agent's idle timeout, or the app's. Only chat sessions sleep. */
export function IdleSleepSelect({ id, value, disabled, className, onChange }: {
  id?: string;
  value: AgentIdleSleep;
  disabled?: boolean;
  className: string;
  onChange: (idle: AgentIdleSleep) => void;
}) {
  const appMinutes = useAppIdleMinutes();
  const app = formatIdleMinutes(resolveIdleSleep('inherit', appMinutes).minutes);
  // A hand-edited value outside the list still shows as itself.
  const minutes: number[] = [...AGENT_IDLE_SLEEP_MINUTES];
  if (typeof value === 'number' && !minutes.includes(value)) minutes.push(value);
  minutes.sort((a, b) => a - b);
  return (
    <select
      id={id}
      aria-label="Auto-sleep"
      value={typeof value === 'number' ? String(value) : value}
      disabled={disabled}
      onChange={(e) => {
        const v = e.target.value;
        onChange(v === 'inherit' || v === 'never' ? v : normalizeIdleSleep(Number(v)));
      }}
      className={className}
    >
      <option value="inherit">App default ({app})</option>
      {minutes.map((m) => <option key={m} value={String(m)}>After {formatIdleMinutes(m)} idle</option>)}
      <option value="never">Never</option>
    </select>
  );
}

export const IDLE_SLEEP_HELP = 'How long it waits idle before it sleeps. Only chat sessions sleep on their own.';
