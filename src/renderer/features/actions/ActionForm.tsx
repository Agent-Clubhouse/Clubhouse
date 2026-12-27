/**
 * New / edit action (#2953): trigger first, then steps, then the overlap rule.
 * Run now fires the saved action as a normal run. The footer says who usage
 * counts toward.
 */

import { useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { reportChromeActionFailed } from '../../chrome/telemetry';
import {
  AGENT_EVENT_KINDS,
  FAILOVER_PROVIDERS,
  FAILOVER_COOLDOWN_MINUTES,
  FAILOVER_HEADROOM_PERCENT,
  QUOTA_TRIGGER_PROVIDERS,
  QUOTA_COOLDOWN_MINUTES,
  isQuotaWindowKey,
  type FailoverDispatcherRole,
  type QuotaTriggerProvider,
  APP_EVENT_KINDS,
  DEVICE_EVENT_KINDS,
  EVENT_LABELS,
  GIT_EVENT_KINDS,
  GROUP_PROJECT_EVENT_KINDS,
  MAX_ACTION_STEPS,
  MAX_DELAY_MINUTES,
  MIN_ABSENCE_MINUTES,
  DEFAULT_ABSENCE_MINUTES,
  DEFAULT_COALESCE_SECONDS,
  MIN_COALESCE_SECONDS,
  MAX_COALESCE_SECONDS,
  ANY_AGENT_EVENT_KINDS,
  MISSED_RUN_LABELS,
  OVERLAP_LABELS,
  PRESET_LABELS,
  SCHEDULE_PRESETS,
  describeCron,
  nextCronTimes,
  parseCron,
  suggestActionName,
  describeAction,
  QUICK_STEP_ACCESS,
  type ActionEventKind,
  type ActionDryRunReport,
  type ActionInput,
  type ActionOwner,
  type ActionStepKind,
  type ActionView,
  type MissedRunRule,
  type OverlapRule,
  type SchedulePreset,
} from '../../../shared/actions';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { HELPER_AUTO_RULE_PROVIDERS, HELPER_AUTO_RULE_PRIORITY_MIN, HELPER_AUTO_RULE_PRIORITY_MAX } from '../../../shared/helper-auto-rules';
import { loadShownQuotas } from '../settings/usage-quota-cache';
import { accessLabel } from '../../../shared/agent-access';
import { HELPER_DIFFICULTIES, isHelperDifficulty } from '../../../shared/helper-routing';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { Toggle } from '../../components/Toggle';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useAnnexStore } from '../../stores/annexStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { settingsError, settingsHelp, settingsInput, settingsLabel, settingsTextArea } from '../settings/SettingsLayout';
import { draftCron, draftFrom, draftToInput, emptyStep, newDraft, type ActionDraft, type StepDraft } from './action-draft';
import { ownerLabel, useActionChange, useActionNames, type AgentOption, type ProjectOption } from './useActions';
import { ActionDryRunResult } from './ActionDryRunResult';
import { useActionsApi, useActionsHost } from './ActionsSurface';

const STEP_LABELS: Record<ActionStepKind, string> = {
  wake: 'Wake an agent',
  message: 'Message an agent',
  quick: 'Start a quick agent',
  sleep: 'Put an agent to sleep',
  notify: 'Notify me',
  notify_dispatcher: 'Notify Dispatcher',
  helper_auto_rule: 'Adjust helper Auto rule',
  failover_provider: 'Fail over provider (lossy)',
  group_post: 'Post to the group board',
  group_tap: 'Tap a group member',
};
const STEP_ORDER: ActionStepKind[] = ['wake', 'message', 'quick', 'sleep', 'notify', 'notify_dispatcher', 'helper_auto_rule', 'failover_provider', 'group_post', 'group_tap'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const selectClass = settingsInput;
const fieldGap = 'mt-3';

function Field({ label, htmlFor, help, children }: { label: string; htmlFor?: string; help?: ReactNode; children: ReactNode }) {
  return (
    <div className={fieldGap}>
      <label className={settingsLabel} {...(htmlFor && { htmlFor })}>{label}</label>
      {children}
      {help && <div className={`${settingsHelp} mt-1`}>{help}</div>}
    </div>
  );
}

type LabelledProps = { id: string; label: string; help?: ReactNode; onValue: (value: string) => void };

function SelectField({ label, help, onValue, ...select }: LabelledProps & Omit<ComponentProps<'select'>, 'id' | 'className' | 'onChange'>) {
  return (
    <Field label={label} htmlFor={select.id} help={help}>
      <select {...select} className={`${selectClass} w-full`} onChange={(e) => onValue(e.target.value)} />
    </Field>
  );
}

function InputField({ label, help, onValue, className = 'w-full', ...input }: LabelledProps & Omit<ComponentProps<'input'>, 'id' | 'onChange'>) {
  return (
    <Field label={label} htmlFor={input.id} help={help}>
      <input {...input} className={`${settingsInput} ${className}`} onChange={(e) => onValue(e.target.value)} />
    </Field>
  );
}

function formatRun(d: Date): string {
  return d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function AgentSelect({ id, value, onChange, agents, projects, includeProjects, includeAny, placeholder }: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  agents: AgentOption[];
  projects: ProjectOption[];
  /** Offer "Any agent in <project>" (values 'project:<id>'), with agents as 'agent:<id>'. */
  includeProjects?: boolean;
  includeAny?: boolean;
  placeholder: string;
}) {
  const byProject = projects.map((p) => ({ project: p, agents: agents.filter((a) => a.projectId === p.id) }))
    .filter((g) => g.agents.length > 0 || includeProjects);
  const other = agents.filter((a) => !projects.some((p) => p.id === a.projectId));
  const v = (a: AgentOption) => (includeProjects ? `agent:${a.id}` : a.id);
  return (
    <select id={id} className={`${selectClass} w-full`} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {includeAny && <option value="any">Any readable agent</option>}
      {byProject.map(({ project, agents: list }) => (
        <optgroup key={project.id} label={project.name}>
          {includeProjects && <option value={`project:${project.id}`}>Any agent in {project.name}</option>}
          {list.map((a) => <option key={a.id} value={v(a)}>{a.name}</option>)}
        </optgroup>
      ))}
      {other.length > 0 && (
        <optgroup label="Other">
          {other.map((a) => <option key={a.id} value={v(a)}>{a.name}</option>)}
        </optgroup>
      )}
    </select>
  );
}

const providerName = (id: string) => providerDescriptor(id)?.displayName ?? id;

function QuotaEditor({ quota, onChange }: { quota: ActionDraft['quota']; onChange: (value: ActionDraft['quota']) => void }) {
  const uid = useId();
  const host = useActionsHost();
  const [cached] = useState(() => host ? {} : loadShownQuotas());
  const bars = cached[quota.provider]?.bars ?? [];
  const options = new Map([['weekly', 'Weekly'], ['fiveHour', '5-hour']]);
  for (const bar of bars) {
    if (isQuotaWindowKey(bar.key)) options.set(bar.key, bar.group ? `${bar.group} · ${bar.label}` : bar.label);
  }
  const custom = !options.has(quota.windowKey);
  const set = (patch: Partial<ActionDraft['quota']>) => onChange({ ...quota, ...patch });
  return <>
    <SelectField id={`${uid}-provider`} label="Quota provider" value={quota.provider}
      onValue={(provider) => set({ provider: provider as QuotaTriggerProvider, windowKey: 'weekly' })}>
      {QUOTA_TRIGGER_PROVIDERS.map((id) => <option key={id} value={id}>{providerName(id)}</option>)}
    </SelectField>
    <SelectField id={`${uid}-window`} label="Bucket or window" value={custom ? '' : quota.windowKey}
      onValue={(windowKey) => set({ windowKey })}>
      {[...options].map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      <option value="">Custom window key</option>
    </SelectField>
    {custom && <InputField id={`${uid}-window-key`} label="Exact window key" value={quota.windowKey} maxLength={200}
      placeholder="bucket:Gemini Models|weekly|Weekly limit" onValue={(windowKey) => set({ windowKey })}
      help="Use the exact key for a model or bucket. Each bucket is evaluated separately." />}
    <InputField id={`${uid}-threshold`} label="Quota threshold (%)" type="number" min={1} max={100}
      value={quota.threshold} onValue={(threshold) => set({ threshold })}
      help="Leave this blank to trigger only on a limit reached." />
    <Field label="When limit is reached" htmlFor={`${uid}-limit`}>
      <Toggle id={`${uid}-limit`} checked={quota.limit} onChange={(limit) => set({ limit })} />
    </Field>
    <InputField id={`${uid}-rearm`} label="Re-arm at or below (%)" type="number" min={0}
      max={quota.threshold ? Math.max(0, Number(quota.threshold) - 1) : 99}
      value={quota.rearm} onValue={(rearm) => set({ rearm })}
      placeholder={String(quota.threshold ? Math.max(0, Number(quota.threshold) - 5) : 95)}
      help="Usage must fall to this level, or the quota window must reset, before the action can fire again." />
    <InputField id={`${uid}-cooldown`} label="Trigger cooldown (minutes)" type="number" min={1} max={10080}
      placeholder={String(QUOTA_COOLDOWN_MINUTES)} value={quota.cooldown} onValue={(cooldown) => set({ cooldown })} />
  </>;
}

function HelperRuleEditor({ rule, onChange }: {
  rule: NonNullable<StepDraft['helperRule']>;
  onChange: (value: NonNullable<StepDraft['helperRule']>) => void;
}) {
  const uid = useId();
  const set = (patch: Partial<typeof rule>) => onChange({ ...rule, ...patch });
  return <>
    <SelectField id={`${uid}-operation`} label="Helper Auto operation" value={rule.operation}
      onValue={(operation) => set({ operation: operation as typeof rule.operation })}>
      <option value="expire_provider">Expire rules for a provider</option>
      <option value="expire_rule">Expire a rule by ID</option>
      <option value="shift_priority">Set rule priority</option>
    </SelectField>
    {rule.operation !== 'expire_rule' && <SelectField id={`${uid}-provider`} label="Helper Auto provider" value={rule.provider}
      onValue={(provider) => set({ provider })}>
      <option value="">{rule.operation === 'shift_priority' ? 'Any provider for this rule ID' : 'Pick a provider'}</option>
      {HELPER_AUTO_RULE_PROVIDERS.map((provider) => <option value={provider} key={provider}>{providerName(provider)}</option>)}
    </SelectField>}
    {rule.operation !== 'expire_provider' && <InputField id={`${uid}-rule`} label="Rule ID" maxLength={128}
      value={rule.ruleId} onValue={(ruleId) => set({ ruleId })} />}
    {rule.operation === 'shift_priority' && <InputField id={`${uid}-priority`} label="Priority" type="number"
      min={HELPER_AUTO_RULE_PRIORITY_MIN} max={HELPER_AUTO_RULE_PRIORITY_MAX}
      value={rule.priority} onValue={(priority) => set({ priority })} />}
  </>;
}

function FailoverEditor({ step, agents, projects, onChange }: {
  step: StepDraft;
  agents: AgentOption[];
  projects: ProjectOption[];
  onChange: (patch: Partial<StepDraft>) => void;
}) {
  const uid = useId();
  const failover = step.failover!;
  const set = (patch: Partial<typeof failover>) => onChange({ failover: { ...failover, ...patch } });
  return <>
    <SelectField id={`${uid}-target`} label="Failover target" value={failover.target}
      onValue={(target) => set({ target: target as typeof failover.target, allowLossyHandoff: false })}>
      <option value="dispatcher">Dispatcher</option>
      <option value="agent">Local durable chat agent</option>
    </SelectField>
    {failover.target === 'dispatcher' ? (
      <SelectField id={`${uid}-role`} label="Dispatcher role" value={failover.role}
        onValue={(role) => set({ role: role as FailoverDispatcherRole, allowLossyHandoff: false })}
        help="Moving one role requires Choose models yourself in Settings > Dispatcher.">
        <option value="both">Chat and Controller</option>
        <option value="chat">Chat only</option>
        <option value="work">Controller only</option>
      </SelectField>
    ) : (
      <Field label="Local durable chat agent" htmlFor={`${uid}-agent`}>
        <AgentSelect id={`${uid}-agent`} value={step.agentId} agents={agents.filter((agent) => !agent.quick && !agent.remote && !agent.parentAgentId)}
          projects={projects} placeholder="Pick an agent" onChange={(agentId) => onChange({ agentId, failover: { ...failover, allowLossyHandoff: false } })} />
      </Field>
    )}
    <fieldset className="mt-3 min-w-0">
      <legend className={settingsLabel}>Fallback providers, tried in order</legend>
      {failover.providers.map((value, index) => <div key={index} className="flex items-end gap-2 [&>div]:min-w-0 [&>div]:flex-1">
        <SelectField id={`${uid}-provider-${index}`} label={`Fallback provider ${index + 1}`} value={value}
          onValue={(provider) => set({ providers: failover.providers.map((item, i) => index === i ? provider : item), allowLossyHandoff: false })}>
          <option value="">Pick a provider</option>
          {FAILOVER_PROVIDERS.map((provider) => <option key={provider} value={provider}
            disabled={value !== provider && failover.providers.includes(provider)}>{providerName(provider)}</option>)}
        </SelectField>
        {failover.providers.length > 1 && <Button kind="quiet" aria-label={`Remove fallback provider ${index + 1}`}
          onClick={() => set({ providers: failover.providers.filter((_, i) => i !== index), allowLossyHandoff: false })}>Remove</Button>}
      </div>)}
      {failover.providers.length < FAILOVER_PROVIDERS.length && <Button className="mt-2" kind="ghost"
        onClick={() => set({ providers: [...failover.providers, ''] })}>Add fallback provider</Button>}
    </fieldset>
    <InputField id={`${uid}-headroom`} label="Minimum fallback quota headroom (%)" type="number" min={1} max={95}
      value={failover.headroom} placeholder={String(FAILOVER_HEADROOM_PERCENT)} onValue={(headroom) => set({ headroom })} />
    <InputField id={`${uid}-cooldown`} label="Failover cooldown (minutes)" type="number" min={5} max={1440}
      value={failover.cooldown} placeholder={String(FAILOVER_COOLDOWN_MINUTES)} onValue={(cooldown) => set({ cooldown })} />
    <Field label="Allow lossy summary handoff" htmlFor={`${uid}-lossy`}
      help="A fallback starts a fresh native session using a lossy summary handoff. Earlier native session context will be replaced.">
      <Toggle id={`${uid}-lossy`} checked={failover.allowLossyHandoff} onChange={(allowLossyHandoff) => set({ allowLossyHandoff })} />
    </Field>
  </>;
}

function StepEditor({ index, step, onChange, onRemove, agents, projects, canRemove }: {
  index: number;
  step: StepDraft;
  onChange: (s: StepDraft) => void;
  onRemove: () => void;
  agents: AgentOption[];
  projects: ProjectOption[];
  canRemove: boolean;
}) {
  const uid = useId();
  const localOrchestrators = useOrchestratorStore((s) => s.allOrchestrators);
  const host = useActionsHost();
  const orchestrators = host ? host.options?.orchestrators ?? [] : localOrchestrators;
  const set = (patch: Partial<StepDraft>) => onChange({ ...step, ...patch });
  const remoteTarget = agents.some((a) => a.id === step.agentId && a.remote);
  const worktreeAgents = agents.filter((a) => a.projectId === step.projectId && a.worktreePath);
  return (
    <div className="py-3 border-t border-surface-0" data-testid={`action-step-${index}`}>
      <div className="flex items-center gap-2">
        <span className="text-xs text-ctp-overlay1 w-12 flex-shrink-0">Step {index + 1}</span>
        <select aria-label={`Step ${index + 1} type`} className={`${selectClass} min-w-0 flex-1`} value={step.kind}
          onChange={(e) => onChange({ ...emptyStep(e.target.value as ActionStepKind), agentId: step.agentId, projectId: step.projectId, text: step.text })}>
          {STEP_ORDER.map((k) => <option key={k} value={k}>{STEP_LABELS[k]}</option>)}
        </select>
        {canRemove && <Button kind="quiet" onClick={onRemove} aria-label={`Remove step ${index + 1}`}>Remove</Button>}
      </div>
      {(step.kind === 'wake' || step.kind === 'message' || step.kind === 'sleep' || step.kind === 'group_tap') && (
        <Field label="Agent" htmlFor={`${uid}-agent`}>
          <AgentSelect id={`${uid}-agent`} value={step.agentId} onChange={(agentId) => set({ agentId, ...(agents.some((a) => a.id === agentId && a.remote) && { delivery: 'queue', latestOnly: false, maxWaitMinutes: '' }) })} agents={agents.filter((a) => !a.remote || step.kind === 'message')} projects={projects} placeholder="Pick an agent" />
        </Field>
      )}
      {step.kind === 'group_post' && <InputField id={`${uid}-topic`} label="Topic" value={step.topic} onValue={(v) => set({ topic: v })} />}
      {(step.kind === 'group_post' || step.kind === 'group_tap') && <Field label="Message" htmlFor={`${uid}-group-text`}><textarea id={`${uid}-group-text`} className={`${settingsTextArea} w-full`} value={step.text} onChange={(e) => set({ text: e.target.value })} /></Field>}
      {step.kind === 'quick' && (
        <>
          <SelectField id={`${uid}-project`} label="Project" value={step.projectId} onValue={(v) => set({ projectId: v, worktreeAgentId: '' })}>
            <option value="">Pick a project</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </SelectField>
          <SelectField id={`${uid}-where`} label="Where it runs" value={step.worktreeAgentId} onValue={(v) => set({ worktreeAgentId: v })}>
            <option value="">The project folder</option>
            {worktreeAgents.map((a) => <option key={a.id} value={a.id}>{a.name}’s worktree</option>)}
          </SelectField>
          <SelectField id={`${uid}-provider`} label="Provider" value={step.orchestrator} onValue={(v) => set({ orchestrator: v, model: '' })}>
            <option value="">The project’s provider</option>
            <option value="auto">Auto</option>
            {orchestrators.map((o) => <option key={o.id} value={o.id}>{o.displayName}</option>)}
          </SelectField>
          {step.orchestrator === 'auto' && (
            <SelectField id={`${uid}-difficulty`} label="Difficulty"
              help="Auto uses your helper routing settings to choose a provider and model."
              value={step.difficulty} onValue={(v) => { if (isHelperDifficulty(v)) set({ difficulty: v }); }}>
              {HELPER_DIFFICULTIES.map((difficulty) => <option key={difficulty} value={difficulty}>{difficulty}</option>)}
            </SelectField>
          )}
          <div className={`${settingsHelp} mt-1`} data-testid="action-form-quick-access">
            Agent steps run with {accessLabel(QUICK_STEP_ACCESS)}, so they never stop to ask.
          </div>
        </>
      )}
      {step.kind === 'helper_auto_rule' && <HelperRuleEditor rule={step.helperRule!} onChange={(helperRule) => set({ helperRule })} />}
      {step.kind === 'failover_provider' && <FailoverEditor step={step} agents={agents} projects={projects} onChange={set} />}
      {(step.kind === 'wake' || step.kind === 'message' || step.kind === 'notify' || step.kind === 'notify_dispatcher' || step.kind === 'quick') && (
        <Field
          label={step.kind === 'wake' ? 'Task (optional)' : step.kind === 'notify' ? 'Notice text' : step.kind === 'quick' ? 'Task' : 'Message'}
          htmlFor={`${uid}-text`}
          help={step.kind === 'wake' ? 'It resumes its last session. If it’s already awake, it gets this as a message.'
            : step.kind === 'message' && remoteTarget ? 'Annex queues this durably while the receiving agent is busy or asleep. Receipt confirms runtime acceptance, not model processing.'
            : step.kind === 'message' ? 'If it is asleep, it is woken with the message. Choose how a busy agent receives it below.'
              : step.kind === 'notify' ? 'Shown as a Clubhouse notification, following Settings > Notifications & alerts.' : undefined}
        >
          <textarea id={`${uid}-text`} rows={3} className={settingsTextArea} value={step.text} onChange={(e) => set({ text: e.target.value })} />
        </Field>
      )}
      {step.kind === 'message' && !remoteTarget && (
        <>
          <SelectField id={`${uid}-delivery`} label="When the agent is busy"
            help="Queue waits for its next turn. Steer uses the same mid-turn path as your messages, falling back to queue when unsupported."
            value={step.delivery || 'queue'} onValue={(v) => set({ delivery: v as 'queue' | 'steer' })}>
            <option value="queue">Queue for the next turn</option>
            <option value="steer">Steer the current turn</option>
          </SelectField>
          <Field label="Keep only the latest queued message" htmlFor={`${uid}-latest`}
            help="A newer queued message from this action replaces its older messages. Other actions and your messages are unchanged.">
            <Toggle id={`${uid}-latest`} checked={step.latestOnly ?? false} onChange={(v) => set({ latestOnly: v })} aria-label="Keep only the latest queued message" />
          </Field>
          <InputField id={`${uid}-max-wait`} label="Maximum queue wait (minutes, optional)" className="w-32"
            help="An undelivered message is removed when this time passes and recorded as expired in history. Applies if steering falls back to queue too."
            type="number" min={1} max={MAX_DELAY_MINUTES} step={1} value={step.maxWaitMinutes} onValue={(v) => set({ maxWaitMinutes: v })} />
        </>
      )}
    </div>
  );
}

export function ActionForm({ open, action, initial, initialGroupProjectId, onClose, onSaved }: {
  open: boolean;
  /** Editing this action; otherwise a new one. */
  action?: ActionView;
  /** A pre-filled new action (a starter pattern, or "New action for <agent>"). */
  initial?: Partial<ActionInput>;
  initialGroupProjectId?: string;
  onClose: () => void;
  onSaved?: (a: ActionView) => void;
}) {
  const uid = useId();
  const { names, agents, projects } = useActionNames();
  const api = useActionsApi();
  const host = useActionsHost();
  const loadOrchestrators = useOrchestratorStore((s) => s.loadSettings);
  useEffect(() => { if (!host) void loadOrchestrators(); }, [loadOrchestrators, host]);
  const [draft, setDraft] = useState<ActionDraft>(() => (action ? draftFrom(action) : initial ? draftFrom(initial) : newDraft()));
  const [openedDraft, setOpenedDraft] = useState(draft);
  const [openedLifetime, setOpenedLifetime] = useState(host?.lifetime);
  const [reviewedAction, setReviewedAction] = useState(action);
  const [hostReview, setHostReview] = useState<{ lifetime: string; action?: ActionView }>();
  const latestHost = useRef(host); latestHost.current = host;
  const { busy: saving, error, setError, change } = useActionChange();
  const [running, setRunning] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<{ draft: ActionDraft; groupOwner: string; report: ActionDryRunReport }>();
  const [runNote, setRunNote] = useState<string | null>(null);
  const [groupOwner, setGroupOwner] = useState('');
  const localDevices = useAnnexStore((s) => s.devices);
  const devices = host ? host.options?.devices ?? [] : localDevices;
  const loadDevices = useAnnexStore((s) => s.loadDevices);
  const eventIsDevice = DEVICE_EVENT_KINDS.includes(draft.event);
  const eventIsGroup = GROUP_PROJECT_EVENT_KINDS.includes(draft.event);
  const eventIsQueued = draft.event === 'agent.message_queued';
  const eventIsIdle = draft.event === 'agent.idle' || draft.event === 'agent.no_progress' || draft.event === 'group_project.board_idle';
  const localGroupProjects = useGroupProjectStore((s) => s.projects);
  const groupProjects = host ? host.options?.groupProjects ?? [] : localGroupProjects;
  const loadGroupProjects = useGroupProjectStore((s) => s.loadProjects);
  useEffect(() => { if (open && !host) void loadGroupProjects(); }, [open, loadGroupProjects, host]);
  useEffect(() => {
    if (!host && open && draft.when === 'event' && eventIsDevice) void loadDevices();
  }, [open, draft.when, eventIsDevice, loadDevices, host]);

  useEffect(() => {
    if (!open) return;
    const next = action ? draftFrom(action) : initial ? draftFrom(initial) : newDraft();
    setDraft(next);
    setOpenedDraft(next);
    setOpenedLifetime(latestHost.current?.currentLifetime());
    setReviewedAction(action); setHostReview(undefined);
    setError(null);
    setRunNote(null);
    setPreview(undefined);
    setGroupOwner(action?.owner.kind === 'group_project' ? action.owner.groupProjectId : initialGroupProjectId ?? '');
  }, [open, action, initial, initialGroupProjectId]);

  const set = (patch: Partial<ActionDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const converted = useMemo(() => draftToInput(draft), [draft]);
  const suggested = converted.ok ? suggestActionName(converted.input, names) : '';
  const cron = draft.when === 'schedule' ? draftCron(draft) : '';
  const parsedCron = cron ? parseCron(cron) : null;
  const nextRuns = parsedCron?.ok ? nextCronTimes(parsedCron.spec, Date.now(), 3) : [];
  const owner: ActionOwner = reviewedAction?.owner ?? (groupOwner ? { kind: 'group_project', groupProjectId: groupOwner } : { kind: 'user' });

  const save = async () => {
    if (host && openedLifetime !== host.currentLifetime()) { setError('This draft was kept after the host connection changed. Review current host state before applying it.'); return; }
    const result = draftToInput(draft);
    if (!result.ok) { setError(result.error); return; }
    await change(action ? 'action_update' : 'action_create', async () => {
      const saved = action
        ? await api.update(action.id, result.input, reviewedAction)
        : await api.create(result.input, groupOwner || undefined, openedLifetime);
      onSaved?.(saved);
      onClose();
    });
  };

  const previewDraft = async () => {
    if (!api.dryRunDraft) return;
    const result = draftToInput(draft);
    if (!result.ok) { setError(result.error); return; }
    setPreviewing(true);
    setError(null);
    setPreview(undefined);
    try {
      const report = await api.dryRunDraft(result.input, reviewedAction?.id, groupOwner || undefined);
      setPreview({ draft, groupOwner, report });
    } catch (err) {
      // telemetry-exempt: preview errors are shown inline without writing a run.
      setError(ipcErrorMessage(err));
    } finally {
      setPreviewing(false);
    }
  };

  const runNow = async () => {
    if (!action) return;
    if (host && openedLifetime !== host.currentLifetime()) { setError('This draft was kept after the host connection changed. Review current host state before running it.'); return; }
    setRunning(true);
    setRunNote(null);
    try {
      await api.runNow(action.id, reviewedAction);
      setRunNote('Started a run of the saved action. Its result shows on its card.');
    } catch (err) {
      reportChromeActionFailed('action_run', err);
      setError(ipcErrorMessage(err));
    } finally {
      setRunning(false);
    }
  };

  const eventIsGit = GIT_EVENT_KINDS.includes(draft.event);
  const eventIsApp = APP_EVENT_KINDS.includes(draft.event);
  const projectEvent = draft.event === 'project.added' || draft.event === 'project.removed';
  const networkDevices = devices.filter((d) => d.role === 'member' && (!draft.deviceKind || (d.kind === 'phone' ? 'phone' : 'computer') === draft.deviceKind));
  const sourceSelect = (none: string, options: ReactNode) => (
    <select id={`${uid}-source`} className={`${selectClass} w-full`} value={draft.source} onChange={(e) => set({ source: e.target.value })}>
      <option value="">{none}</option>
      {options}
    </select>
  );
  const sourceOptions = eventIsGroup ? sourceSelect(
    'Pick a group project',
    groupProjects.map((p) => <option key={p.id} value={`group_project:${p.id}`}>{p.name}</option>),
  ) : eventIsDevice ? sourceSelect(
    'Any device',
    <>
      {draft.source.startsWith('device:') && !networkDevices.some((d) => `device:${d.fingerprint.toLowerCase()}` === draft.source) && (
        <option value={draft.source}>Previously selected device</option>
      )}
      {networkDevices.map((d) => <option key={d.fingerprint} value={`device:${d.fingerprint.toLowerCase()}`}>{d.alias || 'Unnamed device'}</option>)}
    </>,
  ) : projectEvent ? sourceSelect(
    'Any project',
    projects.map((p) => <option key={p.id} value={`project:${p.id}`}>{p.name}</option>),
  ) : eventIsApp ? null : (
    <AgentSelect id={`${uid}-source`} value={draft.source} onChange={(source) => set({ source, ...(source === 'any' && { timing: 'coalesce' }) })} agents={agents.filter((a) => !a.remote)} projects={projects}
      includeProjects includeAny={ANY_AGENT_EVENT_KINDS.includes(draft.event)} placeholder="Pick an agent or project" />
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={saving || running}
      dirty={JSON.stringify(draft) !== JSON.stringify(openedDraft)}
      title={action ? 'Edit action' : 'New action'}
      width="w-[560px] max-w-[calc(100vw-1rem)]"
      testId="action-form"
      footer={(dismiss) => (
        <>
          <span className={`${settingsHelp} mr-auto`}>Usage counts toward {ownerLabel(owner, names) === 'You' ? 'you' : ownerLabel(owner, names)}.</span>
          {action && <Button kind="ghost" disabled={saving || running} onClick={() => { void runNow(); }}>Run now</Button>}
          <Button kind="ghost" onClick={dismiss} disabled={saving || running}>Cancel</Button>
          <Button kind="primary" disabled={saving || running} onClick={() => { void save(); }} data-testid="action-form-save">Save</Button>
        </>
      )}
    >
      <div className="max-h-[65vh] overflow-y-auto pr-1">
        {host && openedLifetime !== host.lifetime && <p role="alert">Retired draft kept. Its text is separate from permission to apply it on the current host connection.</p>}
        {host && <Button kind="ghost" onClick={async () => {
          try {
            const fresh = await api.review!();
            if (fresh.lifetime !== latestHost.current?.currentLifetime()) { setError('The host connection changed during review. Read its current state again.'); return; }
            setHostReview({ lifetime: fresh.lifetime, action: action ? fresh.actions.find(a => a.id === action.id) : undefined });
          } catch (err) {
            // telemetry-exempt: the host-state review error is shown inline; this step does not apply or run the draft.
            setError(ipcErrorMessage(err));
          }
        }}>Review current host state</Button>}
        {hostReview && <div role="dialog" aria-label="Review current host for saved draft">
          <p>Your draft text has been kept. This fresh host read has not changed or run an Action.</p>
          {hostReview.action ? <p>{hostReview.action.name} · {hostReview.action.enabled ? 'On' : 'Off'} · {describeAction(hostReview.action, names)}</p>
            : <p>{action ? 'The original Action is no longer on this host.' : 'The current host targets are shown in the form.'}</p>}
          <Button disabled={!!action && !hostReview.action} onClick={() => {
            if (hostReview.lifetime !== latestHost.current?.currentLifetime()) { setHostReview(undefined); setError('The host connection changed after review. Read its current state again.'); return; }
            setReviewedAction(hostReview.action); setOpenedLifetime(hostReview.lifetime); setHostReview(undefined); setError(null);
          }}>Use this host review for the kept draft</Button><Button onClick={() => setHostReview(undefined)}>Keep draft retired</Button>
        </div>}
        {!action && <SelectField id={`${uid}-owner`} label="Owner" value={groupOwner} onValue={setGroupOwner}>
          <option value="">You</option>
          {groupProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </SelectField>}
        <InputField id={`${uid}-name`} label="Name" value={draft.name} placeholder={suggested || 'Suggested from the trigger and steps'} onValue={(v) => set({ name: v })} />

        <h3 className="text-[13px] font-semibold text-ctp-text mt-5">When</h3>
        <SelectField id={`${uid}-when`} label="Runs" value={draft.when} data-testid="action-form-when" onValue={(v) => set({ when: v as ActionDraft['when'] })}>
          <option value="schedule">On a schedule</option>
          <option value="event">After something happens</option>
          <option value="once">Once, at a time</option>
          <option value="quota">At a quota threshold</option>
        </SelectField>

        {draft.when === 'quota' && <QuotaEditor quota={draft.quota} onChange={(quota) => set({ quota })} />}

        {draft.when === 'schedule' && (
          <>
            <div className="flex gap-3">
              <div className="flex-1">
                <SelectField id={`${uid}-preset`} label="Repeats" value={draft.preset} onValue={(v) => set({ preset: v as SchedulePreset, ...(v === 'cron' && { cron: draftCron(draft) }) })}>
                  {SCHEDULE_PRESETS.map((p) => <option key={p} value={p}>{PRESET_LABELS[p]}</option>)}
                </SelectField>
              </div>
              {draft.preset === 'weekly' && (
                <div className="flex-1">
                  <SelectField id={`${uid}-day`} label="Day" value={draft.weekday} onValue={(v) => set({ weekday: Number(v) })}>
                    {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
                  </SelectField>
                </div>
              )}
              {(draft.preset === 'daily' || draft.preset === 'weekdays' || draft.preset === 'weekly') && (
                <div className="flex-1">
                  <InputField id={`${uid}-time`} label="Time" type="time" value={draft.time} onValue={(v) => set({ time: v })} />
                </div>
              )}
              {draft.preset === 'hourly' && (
                <div className="flex-1">
                  <InputField id={`${uid}-minute`} label="Minutes past the hour"
                    type="number" min={0} max={59} value={draft.minute} onValue={(v) => set({ minute: Math.max(0, Math.min(59, Number(v) || 0)) })} />
                </div>
              )}
            </div>
            {draft.preset === 'cron' && (
              <InputField id={`${uid}-cron`} label="Schedule line" className="w-full font-mono"
                help="Five parts: minute, hour, day of the month, month, day of the week. Local time."
                value={draft.cron} onValue={(v) => set({ cron: v })} />
            )}
            <div className={`${settingsHelp} mt-2`} data-testid="action-form-schedule-words">
              {parsedCron?.ok ? describeCron(cron) : parsedCron?.error}
              {nextRuns.length > 0 && <div>Next runs: {nextRuns.map(formatRun).join('; ')}</div>}
            </div>
            <SelectField id={`${uid}-missed`} label="If Clubhouse was closed or asleep at a run time" value={draft.missed} onValue={(v) => set({ missed: v as MissedRunRule })}>
              {(Object.keys(MISSED_RUN_LABELS) as MissedRunRule[]).map((m) => <option key={m} value={m}>{MISSED_RUN_LABELS[m]}</option>)}
            </SelectField>
          </>
        )}

        {draft.when === 'event' && (
          <>
            <SelectField id={`${uid}-event`} label="What happens"
              value={draft.event} onValue={(v) => {
                const event = v as ActionEventKind;
                if (GROUP_PROJECT_EVENT_KINDS.includes(event)) {
                  set({ event, source: draft.source.startsWith('group_project:') ? draft.source : '', ...(event === 'group_project.board_idle' && { timing: 'delay' }) });
                  return;
                }
                if (DEVICE_EVENT_KINDS.includes(event)) {
                  set({ event, ...(!eventIsDevice && { source: '', deviceKind: '', timing: 'delay', delayUnit: 'seconds', delay: '120' }) });
                  return;
                }
                // App events take no agent; project events may name a project.
                const keep = APP_EVENT_KINDS.includes(event) ? (event.startsWith('project.') && draft.source.startsWith('project:') ? draft.source : '') : draft.source.startsWith('project:') || draft.source.startsWith('agent:') || (draft.source === 'any' && ANY_AGENT_EVENT_KINDS.includes(event)) ? draft.source : '';
                set({ event, source: keep, ...((event === 'agent.idle' || event === 'agent.no_progress' || event === 'agent.message_queued') && { timing: 'delay' }) });
              }}>
              <optgroup label="Agent">{AGENT_EVENT_KINDS.map((k) => <option key={k} value={k}>{EVENT_LABELS[k]}</option>)}</optgroup>
              <optgroup label="Group project">{GROUP_PROJECT_EVENT_KINDS.map((k) => <option key={k} value={k}>{EVENT_LABELS[k]}</option>)}</optgroup>
              <optgroup label="Git">{GIT_EVENT_KINDS.map((k) => <option key={k} value={k}>{EVENT_LABELS[k]}</option>)}</optgroup>
              <optgroup label="App">{APP_EVENT_KINDS.map((k) => <option key={k} value={k}>{EVENT_LABELS[k]}</option>)}</optgroup>
              <optgroup label="Device">{DEVICE_EVENT_KINDS.map((k) => <option key={k} value={k}>{EVENT_LABELS[k]}</option>)}</optgroup>
            </SelectField>
            {sourceOptions && (
              <Field label={eventIsGroup ? 'Group project' : eventIsDevice ? 'Device' : eventIsGit ? 'Repository' : projectEvent ? 'Project' : 'Agent'} htmlFor={`${uid}-source`}
                help={eventIsGit ? 'An agent means its worktree. A project means its folder and every agent worktree in it.' : undefined}>
                {sourceOptions}
              </Field>
            )}
            {draft.event === 'group_project.message_posted' && <InputField id={`${uid}-topic`} label="Topic (optional)" value={draft.topic} onValue={(v) => set({ topic: v })} />}
            {eventIsDevice && (
              <SelectField id={`${uid}-device-kind`} label="Device kind"
                help="This computer's view only. Devices already connected fire once at launch. Local sleep, network loss and quitting do not report other devices as offline. Detection follows Annex reconnect and heartbeat timing."
                value={draft.deviceKind} onValue={(v) => set({ deviceKind: v as ActionDraft['deviceKind'] })}>
                <option value="">Computers and phones</option>
                <option value="computer">Computers</option>
                <option value="phone">Phones</option>
              </SelectField>
            )}
            {eventIsGit && (
              <InputField id={`${uid}-branch`} label="Branch (optional)"
                help="Only for this branch, e.g. main. Changes are seen locally; nothing is fetched."
                value={draft.branch} onValue={(v) => set({ branch: v })} />
            )}
            {draft.event === 'app.returned' && (
              <InputField id={`${uid}-absence`} label="Away for (minutes)" className="w-32"
                help="Uses app focus, screen lock, sleep and system idle time. Relaunching Clubhouse does not count as returning."
                type="number" min={MIN_ABSENCE_MINUTES} step={1} placeholder={String(DEFAULT_ABSENCE_MINUTES)} value={draft.absenceMinutes} onValue={(v) => set({ absenceMinutes: v })} />
            )}
            <SelectField id={`${uid}-timing`} label="Timing"
              help={eventIsQueued
              ? 'Each message has its own wait. Picking it up or removing it cancels that wait. Computer sleep does not count.'
              : draft.event === 'agent.no_progress'
              ? 'Counts while the agent is awake. A finished turn or commit restarts the wait; starting a turn keeps the deadline. Computer sleep does not count.'
              : eventIsDevice
              ? 'Device waits and grouping windows are independent. Delay re-checks the current state; grouping records events. Throttle limits the whole action.'
              : 'Choose no wait, a trailing delay with a re-check, or a fixed grouping window. Throttle is checked when a run starts.'}
              value={draft.source === 'any' ? 'coalesce' : (eventIsIdle || eventIsQueued) ? 'delay' : draft.timing} disabled={draft.source === 'any' || eventIsIdle || eventIsQueued} onValue={(v) => set({ timing: v as ActionDraft['timing'] })}>
              <option value="none">Run without waiting</option>
              <option value="delay">{eventIsQueued ? 'Wait while each message is queued' : 'Wait after the latest event'}</option>
              <option value="coalesce">Group events from the first event</option>
            </SelectField>
            {(draft.source === 'any' || draft.timing === 'coalesce') && !eventIsIdle && !eventIsQueued && (
              <InputField id={`${uid}-coalesce`} label={draft.source === 'any' ? draft.event === 'agent.quick_finished' ? 'Group finishes for (seconds)' : 'Group turns for (seconds)' : 'Group events for (seconds)'} className="w-32"
                help={draft.source === 'any'
                  ? 'Includes durable and quick agents that become readable later. A fixed window from the first event. Later events join without extending it. Excludes the subscriber and Dispatcher-owned agents. Watching activity is allowed by default for the Dispatcher and can be turned off in its Clubhouse permissions. Other agents need agent.watch. Each agent must also be readable. Ask first does not allow unattended runs. Nothing replays after relaunch.'
                  : 'A fixed window from the first event. Later events join without extending it. The run lists every readable event, with a shortened text summary. Nothing replays after relaunch.'}
                type="number" min={MIN_COALESCE_SECONDS} max={MAX_COALESCE_SECONDS} step={1} placeholder={String(DEFAULT_COALESCE_SECONDS)} value={draft.coalesceSeconds} onValue={(v) => set({ coalesceSeconds: v })} />
            )}
            {draft.source !== 'any' && (draft.timing === 'delay' || eventIsIdle || eventIsQueued) && <Field
              label={eventIsIdle ? 'Idle for' : 'Wait first'}
              htmlFor={`${uid}-delay`}
              help={eventIsQueued
                ? 'Runs only if this message is still queued after the wait. Duplicate reports keep the first deadline. App restart cancels messages no longer queued.'
                : eventIsIdle
                ? 'Counts from the end of its last turn. A new turn resets it, and it runs once per idle stretch.'
                : 'Each matching event restarts the wait. When it ends, the condition is checked again. If it no longer holds, the run is cancelled. Waits survive relaunch.'}
            >
              <div className="flex gap-2">
                <input id={`${uid}-delay`} type="number" min={1} max={draft.delayUnit === 'seconds' ? MAX_DELAY_MINUTES * 60 : MAX_DELAY_MINUTES} step={1}
                  className={`${settingsInput} w-32`} value={draft.delay} onChange={(e) => set({ delay: e.target.value })} />
                <select aria-label="Wait unit" className={selectClass} value={draft.delayUnit}
                  onChange={(e) => set({ delayUnit: e.target.value as ActionDraft['delayUnit'] })}>
                  <option value="minutes">Minutes</option>
                  <option value="seconds">Seconds</option>
                </select>
              </div>
            </Field>}
            <InputField id={`${uid}-throttle-runs`} label="Throttle maximum runs (optional)" className="w-32"
              help="A sliding window over started runs, including Run now and failures. Throttled skips are recorded in history and do not consume the daily or lifetime run limit."
              type="number" min={1} step={1} value={draft.throttleMaxRuns} onValue={(v) => set({ throttleMaxRuns: v })} />
            <InputField id={`${uid}-throttle-window`} label="Throttle window (minutes)" className="w-32"
              type="number" min={1} max={MAX_DELAY_MINUTES} step={1} value={draft.throttlePerMinutes} onValue={(v) => set({ throttlePerMinutes: v })} />
            <InputField id={`${uid}-after-time`} label="After local time (optional)" className="w-40"
              help="Only events at or after this time on this computer can run. Queued and delayed runs check again when they start. This also applies to Run now."
              type="time" value={draft.afterLocalTime} onValue={(v) => set({ afterLocalTime: v })} />
            <Field label="Once per calendar day" htmlFor={`${uid}-once-per-day`}
              help="Moving the clock back doesn't give an extra run. Only started runs use the day, including Run now and failed runs.">
              <Toggle id={`${uid}-once-per-day`} checked={draft.oncePerDay} onChange={(v) => set({ oncePerDay: v })} aria-label="Once per calendar day" />
            </Field>
          </>
        )}

        {draft.when === 'once' && (
          <InputField id={`${uid}-once`} label="Date and time"
            help="If Clubhouse is closed then, it runs when Clubhouse next opens. It deletes itself after it runs."
            type="datetime-local" value={draft.onceAt} onValue={(v) => set({ onceAt: v })} />
        )}

        {draft.when !== 'once' && (
          <>
            <InputField id={`${uid}-ends`} label="Ends at (optional)"
              help="The action turns off at this time. A run already in progress finishes normally."
              type="datetime-local" value={draft.endsAt} onValue={(v) => set({ endsAt: v })} />
            <InputField id={`${uid}-max-runs`} label="Maximum runs (optional)" className="w-32"
              help="Every started run counts, including Run now and failed runs. Skipped runs do not count. The count survives restarts and edits."
              type="number" min={1} step={1} value={draft.maxRuns} onValue={(v) => set({ maxRuns: v })} />
          </>
        )}

        <h3 className="text-[13px] font-semibold text-ctp-text mt-5">Then</h3>
        <div className={`${settingsHelp} mb-1`}>Steps run in order and stop at the first one that couldn’t run. Remote messages require an agent or Dispatcher owner, an active connection and agent.message set to Allow. Ask first is unavailable for unattended Actions.</div>
        {draft.steps.map((s, i) => (
          <StepEditor key={i} index={i} step={s} agents={agents.filter((a) => !a.quick && (!a.remote || owner.kind === 'agent' || owner.kind === 'dispatcher'))} projects={projects} canRemove={draft.steps.length > 1}
            onChange={(next) => set({ steps: draft.steps.map((x, j) => (j === i ? next : x)) })}
            onRemove={() => set({ steps: draft.steps.filter((_, j) => j !== i) })} />
        ))}
        {draft.steps.length < MAX_ACTION_STEPS && (
          <Button kind="ghost" className="mt-1" onClick={() => set({ steps: [...draft.steps, emptyStep('notify')] })}>Add a step</Button>
        )}

        <SelectField id={`${uid}-overlap`} label="If it’s still running when it’s set off again" value={draft.overlap} onValue={(v) => set({ overlap: v as OverlapRule })}>
          {(Object.keys(OVERLAP_LABELS) as OverlapRule[]).map((o) => <option key={o} value={o}>{OVERLAP_LABELS[o]}</option>)}
        </SelectField>

        {api.dryRunDraft && <Button kind="ghost" className="mt-3" disabled={saving || running || previewing} onClick={() => void previewDraft()}>Dry run</Button>}
        <ActionDryRunResult busy={previewing} report={preview?.draft === draft && preview.groupOwner === groupOwner ? preview.report : undefined} />
        {error && <div role="alert" className={`${settingsError} mt-3`}>{error}</div>}
        {runNote && <div className={`${settingsHelp} mt-3`}>{runNote}</div>}
      </div>
    </Modal>
  );
}
