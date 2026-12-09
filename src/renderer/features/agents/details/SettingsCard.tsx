import { RemoteSettingsCard } from './RemoteSettingsCard';
import { ExecutionPolicyFields } from '../ExecutionPolicyFields';
/**
 * The Settings card (#2280): the agent's key settings at the top of Agent
 * details, collapsed to one line ("Chat · Opus 5.5 · Full access · Sleeps
 * after 30 min"), with "All settings" for the full page.
 *
 * Each row says when it can change (`editable`), so a row can become
 * live-editable later without touching the others. A running agent's spawn
 * settings are locked until it sleeps; Auto-sleep is a Clubhouse-side timer
 * and changes live. Model, effort and access keep their composer chips while
 * the agent runs; the rows here only reflect them. Asleep (#2281), the spawn
 * settings are native selects and switches, saved for the next wake; an
 * agent on another machine is read-only here. A new CLI (#2593) resets the
 * model and starts a new session; main does both, whichever path changed it,
 * and an agent with a session to lose asks first.
 */

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Agent, DurableConfigUpdates, QuickRunChanges } from '../../../../shared/types';
import type { ChatSessionView, ChatViewState } from '../../../stores/chatStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useOrchestratorStore } from '../../../stores/orchestratorStore';
import { isRemoteProjectId, useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { Button } from '../../../components/Button';
import { useEffectiveOrchestrators } from '../../../hooks/useEffectiveOrchestrators';
import { useModelOptions } from '../../../hooks/useModelOptions';
import { useContextWindowOptions } from '../../../hooks/useContextWindowOptions';
import { ContextWindowSelect, contextSummary, contextWindowHelp, contextStatusLine, sessionModelLine } from '../ContextWindowField';
import { useAgentSettingsPages } from '../agentSettingsPages';
import { buildOrchestratorOptions } from '../orchestrator-options';
import { useCliChangeConfirm } from '../useCliChangeConfirm';
import { AccessSelect } from '../AccessSelect';
import {
  accessLabel as levelLabel, isLegacyFreeAgent, startableAccess, type AccessLevel, type AccessRuntime,
} from '../../../../shared/agent-access';
import { AutoSleepRow, SELECT_CLASS } from './AutoSleepRow';
import { AutoRoutingDetailsRow } from './AutoRoutingDetailsRow';
import { CardNote, CardRow, DetailsCard } from './DetailsCard';
import { useAgentDetailsStore } from './detailsStore';
import { useAutoSleep } from './useAutoSleep';
import { isDispatcherAgent } from '../../dispatcher/dispatcherStore';
import { openDispatcherSettings } from '../../dispatcher/dispatcherNav';
import { useManagedParts, useManagedSetup, useManagedStatus, useManagedTemplates } from '../../managed/managedApi';
import { builtFromLine } from '../../managed/attribution';
import { legacyLine, legacyUse, migrationFailedLine } from '../../managed/legacy';
import { SetupCard } from './SetupCard';
import { useEffectiveOrchestrator } from '../effective-orchestrator';

/**
 * When a row's setting can change: at any time (applied live), only while the
 * agent sleeps (it's read at spawn), or never here (the full page edits it).
 */
export type RowEditable = 'always' | 'sleeping' | 'never';

/** A row is locked when it could change, but not while the agent is awake. */
export function isRowLocked(editable: RowEditable, awake: boolean): boolean {
  return editable === 'sleeping' && awake;
}

export const LOCKED_HINT = 'Sleep the agent to change these';

export interface SettingsValues {
  runsIn: 'Chat' | 'Terminal' | null;
  model: string | null;
  access: string | null;
  autoSleep: string | null;
}

/** The one-line answer, from what's known: "Chat · Opus 5.5 · Full access · Sleeps after 30 min". */
export function settingsSummary(v: SettingsValues): string {
  return [v.runsIn, v.model, v.access, v.autoSleep].filter(Boolean).join(' · ');
}

/** The model as people read it: the session's label for it, or the saved id. */
export function modelLabel(model: string | null | undefined, chat?: Pick<ChatViewState, 'models'>): string {
  if (!model || model === 'default') return 'Default model';
  return chat?.models.find((m) => m.id === model)?.label ?? model;
}

/**
 * The level a record starts at (#2761). A record saved without `access` (a
 * quick agent, or one on another machine) with the legacy flag on could be
 * either level that sets it: null.
 */
export function recordAccess(record: { access?: AccessLevel; freeAgentMode?: boolean } | null | undefined): AccessLevel | null {
  if (record?.access) return record.access;
  return record?.freeAgentMode ? null : 'ask';
}

/**
 * Access as people read it: the level it starts at, and the session's level
 * too when the composer changed it ("Auto now, starts at Ask first"). `saved`
 * null is a legacy record that is on at an unknown level.
 */
export function accessText(saved: AccessLevel | null, live: AccessLevel | null | undefined, permissionsSupported: boolean): string {
  if (!permissionsSupported && !live) return 'Set by the CLI';
  const start = saved ? levelLabel(saved) : 'Auto or Full access';
  if (!live) return start;
  if (live === saved || (!saved && isLegacyFreeAgent(live))) return levelLabel(live);
  return `${levelLabel(live)} now, starts at ${start}`;
}

/** "Custom, 12 lines", or null for none. The Dispatcher's reads "Dispatcher" (#2557): Clubhouse writes it. */
export function instructionsLabel(dispatcher: boolean, text: string | null): string | null {
  if (dispatcher) return 'Dispatcher';
  if (!text || !text.trim()) return null;
  const lines = text.trimEnd().split(/\r?\n/).length;
  return `Custom, ${lines} ${lines === 1 ? 'line' : 'lines'}`;
}

/** A read the card makes when opened: pending, failed, or its value. */
type Read<T> = { state: 'pending' } | { state: 'failed' } | { state: 'done'; value: T };

const PENDING = { state: 'pending' } as const;
const FAILED = { state: 'failed' } as const;

/**
 * One read keyed by `key`; a change of key drops the old value at once,
 * unless the old key starts with `keepWithin`: then the last answer stays
 * until the new one comes, so a control fed by it doesn't blink out.
 */
function useRead<T>(key: string | null, read: () => Promise<T>, keepWithin?: string): Read<T> {
  const [result, setResult] = useState<{ key: string; read: Read<T> } | null>(null);
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    if (!key) return;
    let alive = true;
    Promise.resolve().then(() => readRef.current()).then(
      (value) => { if (alive) setResult({ key, read: { state: 'done', value } }); },
      // telemetry-exempt: the row says it couldn't read; the full settings page shows the details.
      () => { if (alive) setResult({ key, read: FAILED }); },
    );
    return () => { alive = false; };
  }, [key]);
  if (!key || !result) return PENDING;
  if (result.key === key) return result.read;
  return keepWithin && result.key.startsWith(keepWithin) && result.read.state === 'done' ? result.read : PENDING;
}

/**
 * Configured file entries (not delivered or connected servers), including the user's
 * global ones), plus the launch wrapper's when the project has a wrapper,
 * which are the agent's own pick or else the project defaults (agent-system.ts).
 */
async function readMcpNames(folder: string, projectPath: string, agentId: string, mcpIds: string[] | undefined): Promise<string[]> {
  const [servers, wrapper] = await Promise.all([
    window.clubhouse.agentSettings.readMcpConfig(folder, projectPath, agentId),
    window.clubhouse.project.readLaunchWrapper(projectPath),
  ]);
  const names = new Set<string>((Array.isArray(servers) ? servers : []).map((s: { name: string }) => s.name));
  if (wrapper) {
    const ids = mcpIds ?? await window.clubhouse.project.readDefaultMcps(projectPath);
    for (const id of Array.isArray(ids) ? ids : []) names.add(id);
  }
  return [...names];
}

function readText<T>(read: Read<T>, text: (value: T) => string): ReactNode {
  if (read.state === 'pending') return <span className="text-ctp-overlay1">Loading</span>;
  if (read.state === 'failed') return <span className="text-ctp-overlay1">Couldn’t read</span>;
  return text(read.value);
}

interface SettingRow {
  id: string;
  label: string;
  editable: RowEditable;
  /** The value as shown; a row with a control of its own draws it instead. */
  value?: ReactNode;
  /** The control while the row can change, when it has one here. */
  control?: ReactNode;
  /** The row itself, for a row that renders its own control (Auto-sleep). */
  render?: () => ReactNode;
}

/** "Applied on the next wake": spawn settings of a sleeping agent take effect when it wakes. */
export const NEXT_WAKE_NOTE = 'Applied on the next wake';

interface SettingsCardProps {
  agent: Agent;
  /** The chat session, when the agent runs in chat. */
  chat?: ChatSessionView;
  /** The project folder on this machine; none for an agent on another machine. */
  projectPath: string | undefined;
  /** The CLI's name ("Claude Code"). */
  provider: string;
}

/** "Release template, plus Extra, minus Tone": names once the library loads. */
function QuickTemplateLine({ templateId, changes }: { templateId: string; changes?: QuickRunChanges }) {
  const templates = useManagedTemplates();
  const lists = [useManagedParts('block').value, useManagedParts('mcp').value, useManagedParts('skill').value];
  const name = templates.value?.find((t) => t.id === templateId)?.name ?? null;
  if (!templates.value) return <span className="text-ctp-overlay1">Loading</span>;
  if (!changes || (changes.added.length === 0 && changes.removed.length === 0)) return <>{name ?? 'No longer in the library'}</>;
  if (lists.some((l) => l === null)) return <span className="text-ctp-overlay1">Loading</span>;
  const byId = new Map(lists.flatMap((l) => l!).map((p) => [p.id, p.name]));
  return (
    <span className="flex flex-col">
      <span>{builtFromLine(name, changes, (id) => byId.get(id))}</span>
      <span className="text-xs text-ctp-overlay1">For this run only</span>
    </span>
  );
}

/** One Settings card for managed, plain and remote agents. */
export function SettingsCard(props: SettingsCardProps) {
  return isRemoteProjectId(props.agent.projectId) ? <RemoteSettingsCard {...props} /> : <LocalSettingsCard {...props} />;
}

function LocalSettingsCard(props: SettingsCardProps) {
  const { agent, chat, projectPath, provider } = props;
  const local = agent.kind === 'durable' && !isRemoteProjectId(agent.projectId) && !!projectPath;
  const { value: setup } = useManagedSetup(local ? projectPath : undefined, local ? agent.id : undefined);
  // The saved model and context, for what the next start uses (#2790).
  const autoSleep = useAutoSleep(agent, chat, projectPath);
  const { config } = autoSleep;
  if (!local || !setup || !projectPath) return <AgentSettingsCard {...props} autoSleep={autoSleep} />;
  const awake = agent.status !== 'sleeping' && agent.status !== 'error';
  const session = chat && awake ? chat : undefined;
  const modelNow = modelLabel(session ? session.model : agent.model, session);
  const savedModel = config ? config.model : agent.model;
  const model = sessionModelLine(session, modelNow, modelLabel(savedModel, session)) || modelNow;
  const runsOn = `${provider} · ${model}`;
  const context = contextStatusLine(session ? contextSummary(session.contextLimits, session.usage.context?.size) : null, config?.contextWindow, session?.contextLimits);
  return <SetupCard agent={agent} projectPath={projectPath} setup={setup} runsOn={runsOn} context={context} autoSleep={autoSleep} />;
}

function AgentSettingsCard({ agent, chat, projectPath, provider, autoSleep }: SettingsCardProps & { autoSleep: ReturnType<typeof useAutoSleep> }) {
  const open = useAgentDetailsStore((s) => s.settingsOpen);
  const setOpen = useAgentDetailsStore((s) => s.setSettingsOpen);
  const hintId = useId();
  const remote = isRemoteProjectId(agent.projectId);
  // Only local durable agents have a config here; one on another machine keeps it there.
  const local = agent.kind === 'durable' && !remote && !!projectPath;
  const { config, loaded, update, runsIn, showAutoSleep, idle, chatFlag, nextRuntime } = autoSleep;
  const orchestrator = useEffectiveOrchestrator(agent);
  const permissionsSupported = useOrchestratorStore((s) => s.allOrchestrators.find((o) => o.id === orchestrator)?.capabilities.permissions ?? true);
  // An unmanaged agent that still names a persona is offered the switch (#2901).
  const unmanaged = local && loaded && !!config && !config.managed && !isDispatcherAgent(agent);
  const legacy = unmanaged ? legacyUse(config) : null;
  // Why the automatic switch didn't happen, if it was tried (D59).
  const { value: managedStatus } = useManagedStatus(unmanaged ? projectPath : undefined, agent.id);
  const migrationFailed = unmanaged ? managedStatus?.migrationFailed : undefined;
  const satelliteProjects = useRemoteProjectStore((s) => s.satelliteProjects);
  const host = remote ? Object.values(satelliteProjects).flat().find((p) => p.id === agent.projectId)?.satelliteName : undefined;

  // A sleeping (or failed) agent can change its spawn settings; anything awake or waking can't.
  const asleep = agent.status === 'sleeping' || agent.status === 'error';
  const running = !asleep;
  // A config that couldn't be read has nothing to show or save over.
  const editing = asleep && local && loaded && config !== null;
  const unreadable = asleep && local && loaded && config === null;

  // The MCP count and instructions aren't in the summary, so they're read once the card is open.
  const folder = agent.worktreePath || projectPath;
  const readKey = open && local && loaded && folder ? `${agent.id}\n${folder}` : null;
  const mcpIds = config?.mcpIds;
  const mcp = useRead(readKey && `${readKey}\n${(mcpIds ?? []).join(',')}:${mcpIds === undefined}`, () => readMcpNames(folder!, projectPath!, agent.id, mcpIds));
  const instructions = useRead(readKey, async () => (await window.clubhouse.agentSettings.readInstructions(folder!, projectPath)).text);

  // Saved values once the config has loaded (main drops unset ones); the agent's own until then.
  const saved = loaded && config ? config : null;
  // Asleep: the runtime the next wake starts in, as main decides it (the override, else the provider setting).
  const modelId = chat && !asleep ? chat.model : (saved ? saved.model : agent.model);
  const model = modelLabel(modelId, asleep ? undefined : chat);
  // A model changed in the chat session isn't saved: the next start uses the saved one (#2790).
  // Only an agent that starts again has a next start, so not a quick agent.
  const savedModelId = saved ? saved.model : agent.model;
  const modelRow = (!asleep && agent.kind === 'durable' && sessionModelLine(chat, model, modelLabel(savedModelId, chat))) || model;
  const savedLevel = recordAccess(saved ?? agent);
  // The level a chat session starts at: the saved one, or the nearest lower one chat has.
  const startLevel = savedLevel && chat && !asleep ? startableAccess(savedLevel, orchestrator, 'chat') : savedLevel;
  const liveLevel = asleep ? null : chat?.level ?? null;
  const access = accessText(startLevel, liveLevel, permissionsSupported);
  // Asleep, the picker offers the levels of the runtime the next wake starts in, when known.
  const accessRuntime: AccessRuntime | undefined = runsIn === 'Chat' ? 'chat' : runsIn === 'Terminal' ? 'terminal' : undefined;
  const summary = settingsSummary({
    runsIn,
    model,
    // The one line keeps the level it runs at now; the row says what it starts at.
    access: liveLevel ? levelLabel(liveLevel) : access,
    autoSleep: autoSleep.summary,
  });
  const effort = !asleep && chat?.effortReported && chat.effort ? chat.effort[0].toUpperCase() + chat.effort.slice(1) + (chat.effortIsDefault ? ' (default)' : '') : null;

  // Saves from the controls: each row says it couldn't save, and the value goes back.
  // Keyed by agent, so a save that ends after switching agents only touches its own agent's rows.
  const [rowState, setRowState] = useState<Record<string, Record<string, 'saving' | 'failed'>>>({});
  const rowStates = rowState[agent.id] ?? {};
  const setRow = (agentId: string, id: string, st: 'saving' | 'failed' | null) => setRowState((prev) => {
    const rows = { ...prev[agentId] };
    if (st) rows[id] = st; else delete rows[id];
    return { ...prev, [agentId]: rows };
  });
  const save = async (id: string, updates: DurableConfigUpdates, patchAgent?: Partial<Agent>) => {
    const agentId = agent.id;
    setRow(agentId, id, 'saving');
    try {
      await update(updates);
      // The toolbar and sidebar read these from the agent store, as the full settings page keeps them.
      if (patchAgent) {
        useAgentStore.setState((st) => {
          const existing = st.agents[agentId];
          return existing ? { agents: { ...st.agents, [agentId]: { ...existing, ...patchAgent } } } : st;
        });
      }
      setRow(agentId, id, null);
    } catch {
      // telemetry-exempt: the row says "Couldn't save. Try again." and the value it showed before comes back.
      // The call returns no typed outcome (#5335), so expected refusals (validation, sender) and operational
      // failures arrive here as the same plain error. Most rows resolve once main accepts the change in memory;
      // the disk write happens later and never rejects here. Only Access and Context wait for it. A rejection
      // says nothing more than that, so this row makes no claim about what main kept.
      setRow(agentId, id, 'failed');
    }
  };
  const busy = (id: string) => rowStates[id] === 'saving';

  const { options: modelOptions, loading: modelsLoading } = useModelOptions(orchestrator, editing && open ? projectPath : '');
  const modelValue = modelId && modelId !== 'default' ? modelId : 'default';
  const modelChoices = modelOptions.some((o) => o.id === modelValue) ? modelOptions : [...modelOptions, { id: modelValue, label: modelValue }];

  // Only read while the row can change, so a closed card or an awake agent asks nothing of the CLI.
  const contextOptions = useContextWindowOptions(editing && open, projectPath, orchestrator, modelValue);
  // What the session reports now, kept apart from the saved next-start choice.
  const contextNow = !asleep && chat ? contextSummary(chat.contextLimits, chat.usage.context?.size) : null;
  const contextRow = contextStatusLine(contextNow, !asleep ? saved?.contextWindow : undefined, chat?.contextLimits);

  const allOrchestrators = useOrchestratorStore((s) => s.allOrchestrators);
  const { effectiveOrchestrators } = useEffectiveOrchestrators();
  const cliOptions = useMemo(
    () => buildOrchestratorOptions(effectiveOrchestrators, allOrchestrators, orchestrator)
      .map((o) => ({ id: o.id, label: o.displayName })),
    [effectiveOrchestrators, allOrchestrators, orchestrator],
  );

  const { requestCliChange, cliChangeDialog } = useCliChangeConfirm({
    projectPath,
    agentId: agent.id,
    agentName: agent.name,
    enabled: editing,
    apply: (v) => save('cli', { orchestrator: v, model: 'default' }, { orchestrator: v, model: undefined }),
  });

  const rows: SettingRow[] = [
    // A quick agent from a template (D25): which one, and what this run changed (#2928).
    ...(agent.kind === 'quick' && agent.managedTemplateId ? [{
      id: 'template', label: 'Template', editable: 'never' as const,
      value: <QuickTemplateLine templateId={agent.managedTemplateId} changes={agent.managedQuickChanges} />,
    }] : []),
    {
      id: 'cli', label: 'CLI', editable: 'sleeping',
      value: <>{provider}{chat?.cliVersion && !asleep ? <span className="text-ctp-overlay1"> {chat.cliVersion}</span> : null}</>,
      control: editing && cliOptions.length > 1 ? (
        <SelectControl
          label="CLI"
          value={orchestrator}
          disabled={busy('cli')}
          onChange={(v) => { if (v !== orchestrator) void requestCliChange(v); }}
          options={cliOptions}
        />
      ) : undefined,
    },
    ...(runsIn ? [{
      id: 'runs-in', label: 'View', editable: 'sleeping' as const, value: runsIn,
      control: editing && chatFlag === true && nextRuntime?.chatAvailable ? (
        <SelectControl
          label="View"
          value={saved?.runtimeMode ?? ''}
          disabled={busy('runs-in')}
          onChange={(v) => void save('runs-in', { runtimeMode: v === '' ? null : v as 'chat' | 'terminal' })}
          options={[{ id: '', label: 'CLI default' }, { id: 'chat', label: 'Chat' }, { id: 'terminal', label: 'Terminal' }]}
        />
      ) : undefined,
    }] : []),
    {
      id: 'model', label: 'Model', editable: 'sleeping', value: modelRow,
      control: editing ? (
        <SelectControl
          label="Model"
          value={modelValue}
          disabled={modelsLoading || busy('model')}
          onChange={(v) => {
            // Only a model the provider listed: a select still loading reads back as '', which main saves as no model.
            if (modelsLoading || !modelOptions.some((o) => o.id === v)) return;
            void save('model', { model: v }, { model: v === 'default' ? undefined : v });
          }}
          options={modelChoices}
        />
      ) : undefined,
    },
    // Effort lives in the chat session; the composer chip changes it.
    ...(effort ? [{ id: 'effort', label: 'Effort', editable: 'never' as const, value: effort }] : []),
    // One Context row beside Model and Effort (#2790): what runs now, then a choice waiting for the next start.
    ...(!editing && contextRow ? [{ id: 'context', label: 'Context', editable: 'never' as const, value: contextRow }] : []),
    ...(editing ? [{
      id: 'context', label: contextOptions?.label ?? 'Context', editable: 'sleeping' as const,
      control: (
        <span title={contextWindowHelp(contextOptions)}>
          <ContextWindowSelect
            options={contextOptions}
            value={saved?.contextWindow}
            disabled={busy('context')}
            className={SELECT_CLASS}
            onChange={(v) => void save('context', { contextWindow: v })}
          />
        </span>
      ),
    }] : []),
    {
      id: 'access', label: 'Access', editable: 'sleeping', value: access,
      control: editing && permissionsSupported ? (
        <AccessSelect
          value={savedLevel ?? 'auto'}
          providerId={orchestrator}
          runtime={accessRuntime}
          disabled={busy('access')}
          className={SELECT_CLASS}
          data-testid="details-access-select"
          onChange={(level) => void save('access', { access: level }, { access: level, freeAgentMode: isLegacyFreeAgent(level) || undefined })}
        />
      ) : undefined,
    },
    {
      id: 'execution-policy', label: 'Sandbox and approvals', editable: 'sleeping',
      value: [saved?.approvalPolicy, saved?.sandbox].filter(Boolean).join(' · ') || 'Existing level defaults',
      control: editing ? <ExecutionPolicyFields value={saved ?? {}} provider={orchestrator} runtime={accessRuntime} version={chat?.provider === orchestrator ? chat.cliVersion ?? undefined : undefined}
        disabled={busy('execution-policy')} className={SELECT_CLASS}
        onChange={(patch) => void save('execution-policy', patch)} /> : undefined,
    },
    ...(showAutoSleep ? [{
      id: 'auto-sleep', label: 'Auto-sleep', editable: 'always' as const,
      render: () => <AutoSleepRow key="auto-sleep" idle={idle} onChange={autoSleep.onChange} />,
    }] : []),
    ...(local ? [
      { id: 'mcp', label: 'MCP servers', editable: 'never' as const, value: readText(mcp, (names) => (names.length === 0 ? 'None' : `${names.length} configured`)) },
      { id: 'instructions', label: 'Instructions', editable: 'never' as const, value: readText(instructions, (text) => instructionsLabel(isDispatcherAgent(agent), typeof text === 'string' ? text : null) ?? 'None') },
    ] : []),
  ];
  const anyLocked = rows.some((r) => isRowLocked(r.editable, running));
  const anyControl = rows.some((r) => r.control);

  return (
    <DetailsCard id="settings" title="Settings" summary={summary} open={open} onToggle={() => setOpen(!open)}>
      {rows.map((r) => {
        if (r.render) return r.render();
        const locked = isRowLocked(r.editable, running);
        const failed = rowStates[r.id] === 'failed';
        return (
          <CardRow key={r.id} label={r.label} labelWidth="wide" testId={`details-setting-${r.id}`} locked={locked} describedBy={locked ? hintId : undefined}>
            {r.control ? (
              <span className="flex flex-col items-start gap-1">
                {r.control}
                {failed && <span className="text-ctp-overlay1" data-testid={`details-setting-${r.id}-error`}>Couldn’t save. Try again.</span>}
              </span>
            ) : r.value}
          </CardRow>
        );
      })}
      {saved?.contextWindowNotice && <CardNote><span data-testid="details-settings-context-notice">{saved.contextWindowNotice}</span></CardNote>}
      {local && <AutoRoutingDetailsRow config={saved} onUpdate={update} />}
      {anyLocked && <CardNote><span id={hintId} data-testid="details-settings-locked-hint">{LOCKED_HINT}</span></CardNote>}
      {unreadable && <CardNote><span data-testid="details-settings-unreadable">Couldn’t read this agent’s settings. Try All settings.</span></CardNote>}
      {anyControl && <CardNote><span data-testid="details-settings-next-wake">{NEXT_WAKE_NOTE}</span></CardNote>}
      {remote && agent.kind === 'durable' && (
        <CardNote><span data-testid="details-settings-remote">Change on {host ?? 'the other machine'}</span></CardNote>
      )}
      {(legacy || migrationFailed) && (
        <div className="pr-3.5 pl-[33px] pt-1 pb-1.5 flex items-center gap-2" data-testid="details-settings-legacy">
          <span className="flex-1 min-w-0 text-xs leading-normal text-ctp-subtext1">
            {legacy && legacyLine(agent.name, legacy)}
            {migrationFailed && <span className="block" data-testid="details-settings-migration-failed">{migrationFailedLine(migrationFailed)}</span>}
          </span>
          <Button kind="ghost" onClick={() => openAllSettings(agent.id)} data-testid="details-settings-switch">Switch to managed…</Button>
        </div>
      )}
      {local && (
        <div className="pr-3.5 pl-[33px] pt-1">
          <Button kind="ghost" onClick={() => (isDispatcherAgent(agent) ? openDispatcherSettings() : openAllSettings(agent.id))} data-testid="details-all-settings">All settings</Button>
        </div>
      )}
      {cliChangeDialog}
    </DetailsCard>
  );
}

function SelectControl({ label, value, options, disabled, onChange }: {
  label: string;
  value: string;
  options: ReadonlyArray<{ id: string; label: string }>;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <select aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={SELECT_CLASS}>
      {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
  );
}

/** Opens the agent's full settings on General, as the agent menu's Settings does. */
export function openAllSettings(agentId: string): void {
  useAgentStore.getState().openAgentSettings(agentId);
  useAgentSettingsPages.getState().setPage('general');
}
