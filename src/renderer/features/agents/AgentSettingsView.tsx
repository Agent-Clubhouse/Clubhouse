import { permissionRulesFromLines } from '../../../shared/permission-rules';
import { CodexMcpSection } from './CodexMcpSection';
import { CliConfigScopesSection } from './CliConfigScopesSection';
import { isLocalInstructionsView } from '../../../shared/local-agent-instructions';
import { RemoteAgentSettingsView } from './RemoteAgentSettingsView';
import { AgentConfigRecoveryNotice } from './AgentConfigRecoveryNotice';
import { ExecutionPolicyFields } from './ExecutionPolicyFields';
import { hasExecutionPolicy, type ExecutionPolicy } from '../../../shared/execution-policy';
import { memo, useEffect, useMemo, useState, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAgentConfigRead } from './settings/useAgentConfigRead';
import { sameSaved } from './settings/sameSaved';
import { SAVE_UNCONFIRMED, useConfirmedSave } from './settings/useConfirmedSave';
import { Agent, DurableAgentConfig, DurableConfigUpdates, QuickAgentDefaults, McpCatalogArg, McpCatalogEntry, McpCatalogEntryWithState } from '../../../shared/types';
import { AGENT_COLORS } from '../../../shared/name-generator';
import { useModelOptions } from '../../hooks/useModelOptions';
import { useContextWindowOptions } from '../../hooks/useContextWindowOptions';
import { ContextWindowSelect, contextWindowHelp, formatContextChoice } from './ContextWindowField';
import { useEffectiveOrchestrators } from '../../hooks/useEffectiveOrchestrators';
import { buildOrchestratorOptions } from './orchestrator-options';
import { useCliChangeConfirm } from './useCliChangeConfirm';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { effectiveOrchestratorOf } from './effective-orchestrator';
import { HandshakeRetry } from './HandshakeRetry';
import { UtilityTerminal } from './UtilityTerminal';
import { ImageCropDialog } from '../../components/ImageCropDialog';
import { EmojiPicker } from '../../components/EmojiPicker';
import { SkillsSection } from './SkillsSection';
import { reportedSkillsFor } from './details/reported-skills';
import { useChatStore } from '../../stores/chatStore';
import { McpJsonSection } from './McpJsonSection';
import { AgentAvatar } from './AgentAvatar';
import type { AgentRuntimeMode } from '../../../shared/chat';
import { AccessSelect, accessHelp, useDefaultAccess } from './AccessSelect';
import { accessLabel, isAccessLevel, isLegacyFreeAgent, type AccessLevel, type AccessRuntime } from '../../../shared/agent-access';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { useToastStore } from '../../stores/toastStore';
import { reportChromeActionFailed } from '../../chrome/telemetry';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { AgentActionsPage } from '../actions/AgentActionsPage';
import {
  AGENT_SETTINGS_PAGES,
  useAgentSettingsPages,
  type AgentSettingsPage,
  requestCloseAgentSettings,
  hiddenAgentSettingsPages,
  type SaveHandle,
} from './agentSettingsPages';
import { isRemoteAgentId, isRemoteProjectId } from '../../stores/remoteProjectStore';
import { Field, FieldLabel, inputClass, PageTitle, SectionHeading, selectClass, textareaClass } from './agentSettingsUi';
import { AgentHelpersSettings } from './helpers/AgentHelpersSettings';
import { AgentGrantsSettings } from './AgentGrantsSettings';
import { isGraduatedFlagOn } from '../../../shared/graduated-flags';
import type { ManagedAgentSetup } from '../../../shared/managed-agents-types';
import { ManagedBuilder, PreviewPane } from '../managed/ManagedBuilder';
import { InstructionEditor } from '../managed/InstructionEditor';
import { ManagedEffortField, ManagedHelperTemplateField, ManagedIdleSleepField } from '../managed/ManagedAgentSettingsFields';
import { ManagedGeneralSection } from '../managed/ManagedGeneralSection';
import { legacyUse } from '../managed/legacy';
import { isDispatcherAgent, useDispatcherStore } from '../dispatcher/dispatcherStore';
import { skillsFolderOf } from '../../../shared/skills-folder';
import { MoonIcon } from './chat/icons';

interface Props {
  agent: Agent;
}

/** Catalog diff states as plain colored words (#2015). */
const MCP_STATE_WORD: Partial<Record<McpCatalogEntryWithState['state'], { word: string; className: string }>> = {
  new: { word: 'new', className: 'text-ctp-success' },
  changed: { word: 'changed', className: 'text-ctp-warning' },
  removed: { word: 'removed', className: 'text-ctp-error' },
};

function McpConfigRow({
  entry,
  checked,
  configs,
  disabled,
  onToggle,
  onConfigChange,
}: {
  entry: McpCatalogEntryWithState;
  checked: boolean;
  configs: Record<string, string>;
  disabled?: boolean;
  onToggle: () => void;
  onConfigChange: (flag: string, value: string) => void;
}) {
  const hasArgs = entry.args && entry.args.length > 0;
  const [expanded, setExpanded] = useState(false);
  const isRemoved = entry.state === 'removed';
  const stateWord = MCP_STATE_WORD[entry.state];

  // Detect boolean flags by description heuristic: render them as toggles, not text inputs.
  const isBooleanFlag = (a: McpCatalogArg) =>
    !a.description || /^(enable|disable|force|use)\b/i.test(a.description);
  const booleanArgs = (entry.args || []).filter(isBooleanFlag);
  const textArgs = (entry.args || []).filter((a) => !isBooleanFlag(a));

  return (
    <div className="border-t border-surface-0">
      <div className={`h-[30px] flex items-center gap-2 ${isRemoved ? 'opacity-70' : ''}`}>
        <label className="flex items-center gap-2 flex-1 cursor-pointer min-w-0" title={entry.description}>
          <input
            type="checkbox"
            checked={checked}
            onChange={onToggle}
            disabled={disabled}
            className="w-3.5 h-3.5 rounded accent-ctp-accent shrink-0"
          />
          <span className="text-[13px] text-ctp-text truncate">{entry.name}</span>
          {stateWord && <span className={`text-xs ${stateWord.className}`}>{stateWord.word}</span>}
        </label>
        {hasArgs && (
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            aria-label={`Parameters for ${entry.name}`}
            className="w-7 h-7 rounded-md flex items-center justify-center text-ctp-overlay1 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
              className={`transition-transform ${expanded ? 'rotate-180' : ''}`}>
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
        )}
      </div>
      {expanded && hasArgs && (
        <div className="ml-6 mb-2 space-y-1.5">
          {textArgs.map((arg) => (
            <div key={arg.name} className="flex items-center gap-2">
              <span className="text-xs text-ctp-overlay1 font-mono w-28 text-right shrink-0 flex items-center justify-end gap-1">
                {arg.required && <span className="w-1 h-1 rounded-full bg-ctp-warning inline-block" role="img" aria-label="Required" />}
                {arg.name.replace(/^--/, '')}
              </span>
              <input
                type="text"
                value={configs[arg.name] || ''}
                onChange={(e) => onConfigChange(arg.name, e.target.value)}
                placeholder={arg.description || ''}
                disabled={disabled}
                className={`flex-1 ${inputClass}`}
              />
            </div>
          ))}
          {booleanArgs.length > 0 && (
            <div className="flex flex-col">
              {booleanArgs.map((arg) => (
                <label key={arg.name} className="h-7 flex items-center gap-2 text-xs text-ctp-subtext1 cursor-pointer" title={arg.description || undefined}>
                  <input
                    type="checkbox"
                    checked={configs[arg.name] === 'true'}
                    onChange={(e) => onConfigChange(arg.name, e.target.checked ? 'true' : '')}
                    disabled={disabled}
                    className="w-3.5 h-3.5 rounded accent-ctp-accent shrink-0"
                  />
                  <span className="font-mono">{arg.name.replace(/^--/, '')}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function AgentSettingsView({ agent }: Props) {
  if (isRemoteAgentId(agent.id) || isRemoteProjectId(agent.projectId)) {
    return <RemoteAgentSettingsView key={agent.id} agent={agent} />;
  }
  return <LocalAgentSettingsView agent={agent} />;
}

// Memoized and subscribed field by field (#4352): the panel above re-renders on every agent's
// change, and this view is too large to follow it.
const LocalAgentSettingsView = memo(function LocalAgentSettingsView({ agent }: Props) {
  const isRunning = agent.status === 'running';
  const closeAgentSettings = useAgentStore((s) => s.closeAgentSettings);
  const updateAgent = useAgentStore((s) => s.updateAgent);
  const activeProject = useProjectStore((s) => s.projects.find((p) => p.id === s.activeProjectId));
  const agentProject = useProjectStore((s) => s.projects.find((p) => p.id === agent.projectId));
  const isDispatcher = useDispatcherStore(() => isDispatcherAgent(agent));
  const readConfig = useAgentConfigRead();
  const worktreePath = agent.worktreePath || activeProject?.path || '';
  const allOrchestrators = useOrchestratorStore((s) => s.allOrchestrators);
  const availability = useOrchestratorStore((s) => s.availability);
  // Resolve orchestrators the same way AddAgentDialog does, so the selector
  // behaves consistently with agent creation.
  const projectPath = agentProject?.path;
  const [refreshKey, setRefreshKey] = useState(0);
  // Every row that saves on its own goes through this (#4352).
  const saves = useConfirmedSave(projectPath, agent.id);
  const writeConfig = (updates: DurableConfigUpdates) => window.clubhouse.agent.updateDurableConfig(projectPath as string, agent.id, updates);
  const patchAgent = (patch: Partial<Agent>) => useAgentStore.setState((s) => {
    const existing = s.agents[agent.id];
    return existing ? { agents: { ...s.agents, [agent.id]: { ...existing, ...patch } } } : s;
  });
  /** The line under a row whose last save failed. */
  const saveError = (field: string) => {
    const status = saves.status(field);
    return status?.failed ? <p role="alert" className="text-ctp-error mt-1">{status.text}</p> : null;
  };

  const { effectiveOrchestrators } = useEffectiveOrchestrators();
  const agentOrchestrator = effectiveOrchestratorOf(agent, agentProject, allOrchestrators);
  // Only these fields, so a streamed reply doesn't re-render the view.
  const chatView = useChatStore(useShallow((s) => {
    const chat = s.agents[agent.id];
    return chat && {
      agentId: chat.agentId, level: chat.level, provider: chat.provider, cliVersion: chat.cliVersion,
      providerSkills: chat.providerSkills, sessionId: chat.sessionId, driver: chat.driver, nativeSessionId: chat.nativeSessionId,
    };
  }));
  const reportedSkills = reportedSkillsFor(agent, chatView, agentProject);
  // Scope the model list to *this agent's* orchestrator, not the project default —
  // otherwise a Codex/Copilot agent is offered (and validated against) Claude's ids.
  const { options: MODEL_OPTIONS, loading: modelOptionsLoading } = useModelOptions(agentOrchestrator);
  // Always offer the agent's current orchestrator, even if it's disabled app-wide or
  // missing from this machine's settings (e.g. a worktree-synced agent from a
  // machine with other CLIs enabled). See buildOrchestratorOptions / #fix-orchestrator-selector AC #2.
  const orchestratorOptions = useMemo(
    () => buildOrchestratorOptions(effectiveOrchestrators, allOrchestrators, agentOrchestrator),
    [effectiveOrchestrators, allOrchestrators, agentOrchestrator],
  );

  // The new chrome lists the pages in the sidebar and shows one at a time;
  // the classic shell stacks them on one page.
  const pageMode = useChromeFlagStore((s) => s.enabled);
  const page = useAgentSettingsPages((s) => s.page);
  const setPage = useAgentSettingsPages((s) => s.setPage);
  const setDirtyPages = useAgentSettingsPages((s) => s.setDirtyPages);
  const setCount = useAgentSettingsPages((s) => s.setCount);
  const resetPages = useAgentSettingsPages((s) => s.reset);
  const killAgent = useAgentStore((s) => s.killAgent);

  // Every agent opens on General with its shell closed.
  useEffect(() => {
    resetPages();
  }, [agent.id, resetPages]);

  // Clubhouse-managed agents (#2893): the setup on the agent's config, kept fresh as parts change.
  const [managedSetup, setManagedSetup] = useState<ManagedAgentSetup | null>(null);
  const [managedLoadedFor, setManagedLoadedFor] = useState<string | null>(null);
  const [clubhouseFeatures, setClubhouseFeatures] = useState(true);
  useEffect(() => {
    if (!projectPath || isRemoteProjectId(agent.projectId)) { setManagedSetup(null); return; }
    let cancelled = false;
    const load = () => {
      readConfig(projectPath, agent.id)
        .then((c) => { if (!cancelled) { setManagedSetup(c?.managed ?? null); setClubhouseFeatures(c?.clubhouseFeatures !== false); setManagedLoadedFor(agent.id); } })
        .catch(() => { /* telemetry-exempt: the General page shows the agent as unmanaged until a read works */ });
    };
    load();
    const off = window.clubhouse.managed.onChanged(load);
    return () => { cancelled = true; off(); };
  }, [projectPath, agent.id, agent.projectId]);
  const isManagedAgent = !!managedSetup;
  // One object per agent, so the builder doesn't see a new target on every render.
  const builderAgent = useMemo(
    () => (projectPath ? { projectPath, agentId: agent.id, agentName: agent.name } : null),
    [projectPath, agent.id, agent.name],
  );
  const builderTarget = useMemo(() => (builderAgent ? { kind: 'agent' as const, agent: builderAgent } : null), [builderAgent]);

  // Helpers (#2232): not for a helper or an agent on another machine, like the Orchestration card.
  const setHiddenPages = useAgentSettingsPages((s) => s.setHiddenPages);
  const hiddenPages = useMemo(
    () => hiddenAgentSettingsPages(agent, isRemoteProjectId(agent.projectId), !!managedSetup),
    [agent.parentAgentId, agent.projectId, !!managedSetup],
  );
  useEffect(() => {
    setHiddenPages(hiddenPages);
  }, [agent.id, hiddenPages, setHiddenPages]);
  const showHelpers = !hiddenPages.includes('helpers');

  // A page asked for by whoever opened settings ("What changed" asks for Preview),
  // selected once it shows for this agent: a managed agent's builder pages appear after its setup loads.
  const requestedPage = useAgentSettingsPages((s) => s.requestedPage);
  useEffect(() => {
    if (!requestedPage || requestedPage.agentId !== agent.id) return;
    if (requestedPage.page === 'runtime' && managedLoadedFor !== agent.id) return;
    const targetPage = requestedPage.page === 'runtime' ? (isManagedAgent ? 'settings' : 'general') : requestedPage.page;
    if (hiddenPages.includes(targetPage)) return;
    setPage(targetPage);
    // The classic shell stacks the pages: bring the asked-for section into view instead.
    if (!pageMode) document.getElementById(`agent-settings-section-${targetPage}`)?.scrollIntoView?.({ block: 'start' });
  }, [requestedPage, agent.id, hiddenPages, setPage, pageMode, managedLoadedFor, isManagedAgent]);

  // Shell in worktree: the sidebar row (new chrome) or the row under the page
  // (classic) opens it. It stays mounted once opened.
  const shellOpen = useAgentSettingsPages((s) => s.shellOpen);
  const setShellOpen = useAgentSettingsPages((s) => s.setShellOpen);
  const [shellHasOpened, setShellHasOpened] = useState(false);
  useEffect(() => {
    if (shellOpen) setShellHasOpened(true);
  }, [shellOpen]);

  // Appearance editing state. The name saves on blur or Enter, like the other General settings.
  const [renameValue, setRenameValue] = useState(agent.name);
  const [cropImageDataUrl, setCropImageDataUrl] = useState<string | null>(null);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const emojiButtonRef = useRef<HTMLButtonElement>(null);
  const pickAgentIcon = useAgentStore((s) => s.pickAgentIcon);
  const saveAgentIcon = useAgentStore((s) => s.saveAgentIcon);
  const removeAgentIcon = useAgentStore((s) => s.removeAgentIcon);
  const iconDataUrl = useAgentStore((s) => s.agentIcons[agent.id]);

  const renameInputFor = useRef(agent.id);
  useEffect(() => {
    // While its rename saves, the input keeps the latest choice; the save sets it when done.
    if (renameInputFor.current === agent.id && saves.isSaving('name')) return;
    renameInputFor.current = agent.id;
    setRenameValue(agent.name);
  }, [agent.id, agent.name]);

  const handleRenameConfirm = () => {
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenameValue(agent.name);
      return;
    }
    if (trimmed === agent.name && !saves.isSaving('name')) return;
    saves.save<string>('name', {
      value: trimmed,
      previous: agent.name,
      queue: true,
      write: (name) => updateAgent(agent.id, { name }, projectPath as string),
      isSaved: (config, name) => config.name === name,
      settle: (name, { failed, current }) => {
        if (failed) patchAgent({ name });
        if (current) setRenameValue(name);
      },
    });
  };

  const handleRenameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setRenameValue(agent.name);
    }
  };

  const handleStop = async () => {
    await killAgent(agent.id);
  };

  const handleColorChange = (colorId: string) => {
    if (colorId === agent.color && !saves.isSaving('color')) return;
    saves.save<string>('color', {
      value: colorId,
      previous: agent.color,
      queue: true,
      write: (color) => updateAgent(agent.id, { color }, projectPath as string),
      isSaved: (config, color) => config.color === color,
      settle: (color, { failed }) => { if (failed) patchAgent({ color }); },
    });
  };

  const handlePickIcon = async () => {
    const dataUrl = await pickAgentIcon(agent.id, activeProject?.path || '');
    if (dataUrl) {
      setCropImageDataUrl(dataUrl);
    }
  };

  /** The image and the emoji save as one field: choosing an emoji clears the image. */
  const saveIconField = (write: () => Promise<unknown>, isSaved: (config: DurableAgentConfig) => boolean) => {
    const shown = { icon: agent.icon, emoji: agent.emoji, data: iconDataUrl };
    saves.save('icon', {
      value: shown,
      previous: shown,
      write,
      isSaved,
      settle: (previous, { failed }) => {
        if (!failed) return;
        useAgentStore.setState((s) => {
          const existing = s.agents[agent.id];
          if (!existing) return s;
          const { [agent.id]: _, ...otherIcons } = s.agentIcons;
          return {
            agents: { ...s.agents, [agent.id]: { ...existing, icon: previous.icon, emoji: previous.emoji } },
            agentIcons: previous.data ? { ...otherIcons, [agent.id]: previous.data } : otherIcons,
          };
        });
      },
    });
  };

  const handleCropConfirm = (croppedDataUrl: string) => {
    setCropImageDataUrl(null);
    saveIconField(
      () => saveAgentIcon(agent.id, projectPath as string, croppedDataUrl),
      // Every upload gets a file name of its own.
      (config) => !!config.icon && config.icon !== agent.icon,
    );
  };

  const handleCropCancel = () => {
    setCropImageDataUrl(null);
  };

  const handleRemoveIcon = () => {
    saveIconField(() => removeAgentIcon(agent.id, projectPath as string), (config) => !config.icon);
  };

  const handleEmojiSelect = (emoji: string) => {
    saveIconField(async () => {
      await updateAgent(agent.id, { emoji }, projectPath as string);
      // Clear image icon since emoji takes precedence
      if (agent.icon) {
        await removeAgentIcon(agent.id, projectPath as string).catch(() => {
          // telemetry-exempt: main cleared the image with the emoji, and the read-back checks both.
        });
      }
    }, (config) => config.emoji === emoji && !config.icon);
  };

  const handleRemoveEmoji = () => {
    saveIconField(() => updateAgent(agent.id, { emoji: null }, projectPath as string), (config) => !config.emoji);
  };

  /** Access and the context window say how a save went, and treat a refusal as unconfirmed (#4285). */
  const saveNextStartChoice = <T extends string | null>(field: 'access' | 'contextWindow', value: T, previous: T, settle: (value: T, saved: boolean) => void) => saves.save<T>(field, {
    value,
    previous,
    write: (choice) => writeConfig({ [field]: choice }),
    isSaved: (config, choice) => (config[field] ?? null) === choice,
    settle: (choice, { saved, current }) => { if (current) settle(choice, saved); },
    refusedText: () => SAVE_UNCONFIRMED,
    pendingText: 'Saving…',
    savedText: 'Saved for the next start.',
  });

  const handleAccessChange = (level: AccessLevel) => saveNextStartChoice('access', level, access, (choice, saved) => {
    setAccess(choice);
    if (saved) patchAgent({ access: choice, freeAgentMode: isLegacyFreeAgent(choice) || undefined });
  });

  const handleOrchestratorChange = async (value: string) => {
    if (!projectPath) return;
    try {
      const result = await window.clubhouse.agent.checkOrchestrator(projectPath, value);
      if (!result.available) throw new Error(result.error || 'This CLI is not installed.');
      // Main resets the model on a new CLI, as it can't run the old one's (#2593).
      await window.clubhouse.agent.updateDurableConfig(projectPath, agent.id, { orchestrator: value, model: 'default' });
    } catch (err) {
      reportChromeActionFailed('agent_settings_save', err);
      useToastStore.getState().addToast(`Couldn't change the CLI: ${err instanceof Error ? err.message : String(err)}`, 'error');
      return;
    }
    setSavedModel('default');
    useAgentStore.setState((s) => {
      const existing = s.agents[agent.id];
      if (!existing) return s;
      return {
        agents: {
          ...s.agents,
          [agent.id]: { ...existing, orchestrator: value, model: undefined },
        },
      };
    });
  };

  // A managed agent's model, access and effort can change while it runs: they
  // apply at its next start, and the setup-changed bar offers Restart (D7, D18).
  // Its CLI still waits for it to stop, as for any agent.
  const lockedWhileRunning = isRunning && !managedSetup;

  const { requestCliChange, cliChangeDialog } = useCliChangeConfirm({
    projectPath,
    agentId: agent.id,
    agentName: agent.name,
    enabled: !isRunning,
    apply: handleOrchestratorChange,
  });

  // Agent model state.
  //
  // The persisted id is kept raw in `savedModel`; splitting it into the dropdown
  // selection + custom text box happens in the effect below. That split MUST wait
  // for useModelOptions to finish fetching — while the request is in flight the
  // hook reports a `default`-only placeholder, and classifying against it would
  // mislabel every real id (e.g. `sonnet`) as "Custom...".
  const isKnownModel = (id: string) => MODEL_OPTIONS.some((opt) => opt.id === id);
  const [savedModel, setSavedModel] = useState(agent.model || 'default');
  const [agentModel, setAgentModel] = useState('default');
  const [agentCustomModel, setAgentCustomModel] = useState('');

  /** Shows a model id as the dropdown's choice, or as Custom with its text. */
  const showModel = (id: string) => {
    setAgentModel(isKnownModel(id) ? id : 'custom');
    setAgentCustomModel(isKnownModel(id) ? '' : id);
  };

  // The saved id follows the read-back, so what depends on it reads after the write.
  const saveModel = (value: string) => saves.save<string>('model', {
    value,
    previous: savedModel,
    queue: true,
    write: (model) => writeConfig({ model }),
    isSaved: (config, model) => (config.model || 'default') === model,
    settle: (model, { saved, current }) => {
      if (saved) patchAgent({ model: model === 'default' ? undefined : model });
      if (!current) return;
      setSavedModel(model);
      showModel(model);
    },
  });

  // The saved next-start choice (#2660). Main can clear it on a new model or CLI, so it's read back after those.
  const [contextWindow, setContextWindow] = useState<string | undefined>();
  const [contextWindowNotice, setContextWindowNotice] = useState<string | undefined>();
  // A managed agent's context, like its model, can change while it runs: it applies at the next start (#2790).
  const contextLocked = isRunning && !managedSetup;
  const contextOptions = useContextWindowOptions(!!projectPath && !contextLocked, projectPath, agentOrchestrator, savedModel);
  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    const fresh = saves.watch();
    readConfig(projectPath, agent.id).then((c) => {
      if (!alive || !fresh('contextWindow')) return;
      setContextWindow(c?.contextWindow);
      setContextWindowNotice(c?.contextWindowNotice);
    }).catch(() => {
      // telemetry-exempt: the row shows no saved choice; saving still validates in main.
    });
    return () => { alive = false; };
  }, [projectPath, agent.id, savedModel, agentOrchestrator, refreshKey]);
  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    let seq = 0;
    const read = () => {
      const request = ++seq;
      const fresh = saves.watch();
      void readConfig(projectPath, agent.id).then(config => {
        if (!alive || request !== seq || !config) return;
        if (fresh('access') && isAccessLevel(config.access)) setAccess(config.access);
        if (fresh('contextWindow')) {
          setContextWindow(config.contextWindow); setContextWindowNotice(config.contextWindowNotice);
        }
      }).catch(() => { /* telemetry-exempt: retain the last confirmed values on refresh failure. */ });
    };
    const off = window.clubhouse.managed?.onChanged?.(read);
    return () => { alive = false; off?.(); };
  }, [projectPath, agent.id]);
  const handleContextWindowChange = (value: string | null) => saveNextStartChoice('contextWindow', value, contextWindow ?? null, (choice, saved) => {
    setContextWindow(choice ?? undefined);
    if (saved) setContextWindowNotice(undefined);
  });

  const handleModelChange = (value: string) => {
    setAgentModel(value);
    if (value === 'custom') {
      // Don't persist yet — wait for custom input
      setAgentCustomModel('');
    } else {
      saveModel(value);
    }
  };

  const handleCustomModelBlur = () => {
    const trimmed = agentCustomModel.trim();
    if (trimmed) saveModel(trimmed);
  };

  // Resolve orchestrator display name
  const orchestratorInfo = allOrchestrators.find((o) => o.id === agentOrchestrator);

  // Resolve capabilities for the agent's orchestrator
  const capabilities = allOrchestrators.find((o) => o.id === agentOrchestrator)?.capabilities;

  // Text edits wait for the save bar. Each keeps what was last loaded or saved,
  // so Discard can put it back.
  // Instructions state
  const [instructions, setInstructions] = useState('');
  const instructionsValue = useRef('');
  instructionsValue.current = instructions;
  const [instructionsBase, setInstructionsBase] = useState('');
  const [instructionsToken, setInstructionsToken] = useState<string>();
  const [instructionsSaveError, setInstructionsSaveError] = useState<string>();
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [instructionsSaving, setInstructionsSaving] = useState(false);
  const [instructionsLoaded, setInstructionsLoaded] = useState(false);
  const [instructionsReadError, setInstructionsReadError] = useState<string | null>(null);
  const [instructionsReadAttempt, setInstructionsReadAttempt] = useState(0);
  const instructionsGeneration = useRef(0);

  // Permissions state (main agent — stored in .claude/settings.local.json)
  const [permAllow, setPermAllow] = useState('');
  const [permDeny, setPermDeny] = useState('');
  const [permBase, setPermBase] = useState({ allow: '', deny: '' });
  const [permDirty, setPermDirty] = useState(false);
  const [permSaving, setPermSaving] = useState(false);
  const [permLoaded, setPermLoaded] = useState(false);
  const [permReadError, setPermReadError] = useState(false);

  // Access (#2761): the level the agent starts at. A record without one reads as Ask first until its config loads.
  const [executionPolicy, setExecutionPolicy] = useState<ExecutionPolicy>({});
  const [access, setAccess] = useState<AccessLevel>(agent.access ?? 'ask');

  // Quick Agent Defaults state
  const [qadSystemPrompt, setQadSystemPrompt] = useState('');
  const [qadAllowedTools, setQadAllowedTools] = useState('');
  const [qadDefaultModel, setQadDefaultModel] = useState('');
  const [qadCustomModel, setQadCustomModel] = useState('');
  const [qadSavedModel, setQadSavedModel] = useState('');
  // `access` is the level saved in the quick agent defaults; none means quick agents start at this agent's level.
  // `freeAgentMode` alone is a legacy save, kept as is unless the picker changes it.
  const [qadBase, setQadBase] = useState<{ systemPrompt: string; allowedTools: string; savedModel: string; access?: AccessLevel; freeAgentMode?: boolean }>({ systemPrompt: '', allowedTools: '', savedModel: '' });

  // Split the raw persisted model ids into dropdown selection + custom text box.
  // Deliberately gated on `modelOptionsLoading` and re-run when MODEL_OPTIONS
  // arrives, so a known id is never transiently latched as "Custom...".
  useEffect(() => {
    if (modelOptionsLoading) return;
    if (isKnownModel(savedModel)) {
      setAgentModel(savedModel);
      setAgentCustomModel('');
    } else {
      setAgentModel('custom');
      setAgentCustomModel(savedModel);
    }
    if (qadSavedModel && !isKnownModel(qadSavedModel)) {
      setQadDefaultModel('custom');
      setQadCustomModel(qadSavedModel);
    } else {
      setQadDefaultModel(qadSavedModel);
      setQadCustomModel('');
    }
    // Intentionally keyed on the option list identity rather than isKnownModel,
    // which is re-created every render.
  }, [savedModel, qadSavedModel, modelOptionsLoading, MODEL_OPTIONS]);
  // A level picked here; null keeps what the defaults saved.
  const [qadAccess, setQadAccess] = useState<AccessLevel | null>(null);
  // With no level saved, quick agents start at the app's Default access (#2761).
  const defaultAccess = useDefaultAccess();
  const [qadDirty, setQadDirty] = useState(false);
  const [qadSaving, setQadSaving] = useState(false);
  const [qadLoaded, setQadLoaded] = useState(false);

  // MCP catalog state for per-agent wrapper MCPs
  const [mcpCatalog, setMcpCatalog] = useState<McpCatalogEntry[]>([]);
  const [agentMcpIds, setAgentMcpIds] = useState<string[]>([]);
  const [agentMcpConfigs, setAgentMcpConfigs] = useState<Record<string, Record<string, string>>>({});
  const [mcpLoaded, setMcpLoaded] = useState(false);

  // The persona an unmanaged agent that couldn't switch still names (#2901):
  // General › Setup says so beside the offer to switch.
  const [agentPersona, setAgentPersona] = useState('');

  // Chat / CLI runtime override ('' = provider default). Only offered
  // when Chat is on.
  const [chatFlagEnabled, setChatFlagEnabled] = useState(false);
  const [runtimeMode, setRuntimeMode] = useState<AgentRuntimeMode | ''>('');
  const runtimeTarget = JSON.stringify([projectPath, agent.id]);
  const [runtimeLoadedTarget, setRuntimeLoadedTarget] = useState('');
  const [runtimeLoadFailed, setRuntimeLoadFailed] = useState(false);
  const [runtimeLoadAttempt, setRuntimeLoadAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // Same gate as main: on unless the flag is saved off.
    window.clubhouse.app.getExperimentalSettings()
      .then((s) => { if (!cancelled) setChatFlagEnabled(isGraduatedFlagOn(s, 'chat')); })
      .catch(() => { /* flag stays off */ });
    return () => { cancelled = true; };
  }, []);

  // Load the persona and runtime from durable config
  useEffect(() => {
    if (!projectPath) return;
    let cancelled = false;
    const fresh = saves.watch();
    setRuntimeLoadedTarget(''); setRuntimeLoadFailed(false);
    (async () => {
      try {
        const config = await readConfig(projectPath, agent.id);
        if (cancelled) return;
        setAgentPersona(config?.persona ?? '');
        if (fresh('runtimeMode')) setRuntimeMode(config?.runtimeMode ?? '');
        setRuntimeLoadedTarget(runtimeTarget);
      } catch {
        // telemetry-exempt: do not offer an unknown rollback value after a failed read.
        if (!cancelled) setRuntimeLoadFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [projectPath, agent.id, runtimeLoadAttempt]);

  const handleRuntimeModeChange = (value: AgentRuntimeMode | '') => {
    if (isRunning || runtimeLoadedTarget !== runtimeTarget) return;
    saves.save<AgentRuntimeMode | ''>('runtimeMode', {
      value,
      previous: runtimeMode,
      show: () => setRuntimeMode(value),
      write: (mode) => writeConfig({ runtimeMode: mode === '' ? null : mode }),
      isSaved: (config, mode) => (config.runtimeMode ?? '') === mode,
      settle: (mode, { current }) => { if (current) setRuntimeMode(mode); },
    });
  };

  // Refresh all explicitly re-reads the saved choices too.

  const handleRefreshAll = () => {
    setRefreshKey((k) => k + 1);
    setInstructionsDirty(false);
    setPermDirty(false);
    setQadDirty(false);
  };

  // Load quick agent defaults and agent model from config
  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    const fresh = saves.watch();
    (async () => {
      try {
        const config = await readConfig(projectPath, agent.id);
        if (!alive) return;
        const defaults = config?.quickAgentDefaults;
        if (defaults) {
          const base = {
            systemPrompt: defaults.systemPrompt || '',
            allowedTools: (defaults.allowedTools || []).join('\n'),
            savedModel: defaults.defaultModel || '',
            access: defaults.access,
            freeAgentMode: defaults.freeAgentMode,
          };
          setQadSystemPrompt(base.systemPrompt);
          setQadAllowedTools(base.allowedTools);
          setQadSavedModel(base.savedModel);
          setQadAccess(null);
          setQadBase(base);
        }
        setQadDirty(false);
        // Sync agent model from disk — disk is the source of truth. Classification
        // into known-vs-custom is left to the effect that waits on MODEL_OPTIONS.
        if (fresh('model')) setSavedModel(config?.model || 'default');
        if (fresh('executionPolicy')) setExecutionPolicy({ sandbox: config?.sandbox, approvalPolicy: config?.approvalPolicy });
        if (fresh('access')) setAccess(config?.access ?? (config?.freeAgentMode ? 'auto' : 'ask'));
        setQadLoaded(true);
      } catch {
        if (alive) setQadLoaded(true);
      }
    })();
    return () => { alive = false; };
  }, [projectPath, agent.id, refreshKey]);

  // Load MCP catalog and agent's current MCP state
  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    const fresh = saves.watch();
    (async () => {
      try {
        const [catalog, config] = await Promise.all([
          window.clubhouse.project.readMcpCatalog(projectPath),
          readConfig(projectPath, agent.id),
        ]);
        if (!alive) return;
        setMcpCatalog(catalog || []);
        if (fresh('mcpIds')) setAgentMcpIds(config?.mcpIds || []);
        if (fresh('mcpConfigs')) setAgentMcpConfigs(config?.mcpConfigs || {});
        setMcpLoaded(true);
      } catch {
        if (alive) setMcpLoaded(true);
      }
    })();
    return () => { alive = false; };
  }, [projectPath, agent.id, refreshKey]);

  const handleToggleMcp = (id: string) => {
    const next = agentMcpIds.includes(id)
      ? agentMcpIds.filter((m) => m !== id)
      : [...agentMcpIds, id];
    saves.save<string[]>('mcpIds', {
      value: next,
      previous: agentMcpIds,
      queue: true,
      show: () => setAgentMcpIds(next),
      write: (ids) => writeConfig({ mcpIds: ids.length > 0 ? ids : null }),
      isSaved: (config, ids) => sameSaved(config.mcpIds ?? [], ids),
      settle: (ids, { current }) => { if (current) setAgentMcpIds(ids); },
    });
  };

  const handleMcpConfigChange = (mcpId: string, flag: string, value: string) => {
    const entry = { ...agentMcpConfigs[mcpId] };
    if (value) {
      entry[flag] = value;
    } else {
      delete entry[flag];
    }
    const next = { ...agentMcpConfigs };
    if (Object.keys(entry).length > 0) {
      next[mcpId] = entry;
    } else {
      delete next[mcpId];
    }
    saves.save<Record<string, Record<string, string>>>('mcpConfigs', {
      value: next,
      previous: agentMcpConfigs,
      queue: true,
      show: () => setAgentMcpConfigs(next),
      write: (configs) => writeConfig({ mcpConfigs: Object.keys(configs).length > 0 ? configs : null }),
      isSaved: (config, configs) => sameSaved(config.mcpConfigs ?? {}, configs),
      settle: (configs, { current }) => { if (current) setAgentMcpConfigs(configs); },
    });
  };

  const handleExecutionPolicyChange = (patch: Pick<DurableConfigUpdates, 'sandbox' | 'approvalPolicy'>) => {
    const keys = Object.keys(patch) as (keyof ExecutionPolicy)[];
    saves.save<ExecutionPolicy>('executionPolicy', {
      value: { ...executionPolicy, ...Object.fromEntries(keys.map((k) => [k, patch[k] ?? undefined])) },
      previous: executionPolicy,
      write: () => writeConfig(patch),
      isSaved: (config, policy) => keys.every((k) => (config[k] ?? undefined) === policy[k]),
      settle: (policy, { current }) => { if (current) setExecutionPolicy(policy); },
      refusedText: (error) => (error instanceof Error ? error.message : 'Could not save the execution policy.'),
    });
  };

  // Bind the literal editor to this selected agent and its effective provider.
  useEffect(() => {
    const readPath = worktreePath || projectPath;
    if (!readPath || !projectPath) return;
    let current = true;
    ++instructionsGeneration.current; setInstructionsSaving(false);
    setInstructionsToken(undefined); setInstructionsSaveError(undefined);
    setInstructionsLoaded(false); setInstructionsReadError(null); setInstructions(''); setInstructionsBase(''); setInstructionsDirty(false);
    (async () => {
      try {
        const content = await (isDispatcherAgent(agent)
          ? window.clubhouse.agentSettings.readInstructions(readPath, projectPath)
          : window.clubhouse.agentSettings.readInstructions(readPath, projectPath, agent.id));
        if (!current) return;
        if (!isLocalInstructionsView(content)) throw new Error('Unsupported instructions read.');
        setInstructionsToken(content.token);
        setInstructions(content.text); setInstructionsBase(content.text);
        setInstructionsLoaded(true); setInstructionsDirty(false);
      } catch (error) {
        // telemetry-exempt: read failure is shown inline and cannot enable an empty-file edit.
        if (current) { setInstructionsReadError(error instanceof Error ? error.message : 'Read failed.'); setInstructionsLoaded(true); }
      }
    })();
    return () => { current = false; ++instructionsGeneration.current; };
  }, [worktreePath, projectPath, agent.id, agentOrchestrator, refreshKey, instructionsReadAttempt]);

  // Missing rules are empty; a failed read never enables an empty edit.
  useEffect(() => {
    const readPath = worktreePath || projectPath;
    let current = true; setPermLoaded(false); setPermReadError(false); setPermDirty(false);
    if (!readPath) return;
    window.clubhouse.agentSettings.readPermissions(readPath, projectPath).then(perms => {
      if (!current) return;
      const base = { allow: (perms.allow || []).join('\n'), deny: (perms.deny || []).join('\n') };
      setPermAllow(base.allow); setPermDeny(base.deny); setPermBase(base); setPermLoaded(true);
    }).catch(() => {
      // telemetry-exempt: unavailable state shown inline, without settings file details.
      if (current) setPermReadError(true);
    });
    return () => { current = false; };
  }, [worktreePath, projectPath, refreshKey]);

  const handleSaveInstructions = async () => {
    const writePath = worktreePath || projectPath;
    if (!writePath || !projectPath) return;
    if (!instructionsLoaded || instructionsReadError || !instructionsToken) throw new Error('Read instructions successfully before saving.');
    const generation = instructionsGeneration.current;
    setInstructionsSaving(true);
    try {
      const result = await window.clubhouse.agentSettings.saveInstructions(instructionsToken, instructions).catch(() => {
        // telemetry-exempt: a lost IPC response cannot confirm whether the native effect happened.
        return { status: 'unknown' as const };
      });
      if (generation !== instructionsGeneration.current) return;
      if (result.status !== 'saved') {
        setInstructionsToken(undefined);
        const message = result.status === 'unknown'
          ? 'The instructions outcome is unknown. Your draft is still here. Read current instructions before choosing again.'
          : result.status === 'directory_created'
            ? 'A directory was created, but instructions were not written. Your draft is still here. Read current instructions before choosing again.'
            : 'Instructions were not saved. Your draft is still here. Read current instructions before choosing again.';
        setInstructionsSaveError(message);
        throw new Error(message);
      }
      setInstructionsToken(result.view.token); setInstructionsSaveError(undefined);
      setInstructionsBase(result.view.text);
      setInstructionsDirty(instructionsValue.current !== result.view.text);
    } finally {
      if (generation === instructionsGeneration.current) setInstructionsSaving(false);
    }
  };

  const handleSavePermissions = async () => {
    const writePath = worktreePath || projectPath;
    if (!writePath || !permLoaded || permReadError) return;
    setPermSaving(true);
    const permissions = permissionRulesFromLines(permAllow, permDeny);
    try {
      await window.clubhouse.agentSettings.savePermissions(writePath, permissions, projectPath);
      setPermBase({ allow: permAllow, deny: permDeny });
      setPermDirty(false);
    } finally {
      setPermSaving(false);
    }
  };

  const handleOpenAgentRoot = () => {
    const rootPath = worktreePath || projectPath;
    if (rootPath) {
      window.clubhouse.file.showInFolder(rootPath);
    }
  };

  // Resolve file/dir labels from orchestrator conventions
  const conventions = orchestratorInfo?.conventions;
  const instructionsFileLabel = (() => {
    if (!conventions) return 'instructions';
    const { configDir, localInstructionsFile } = conventions;
    // Claude Code: CLAUDE.md lives at project root, not under configDir
    if (localInstructionsFile === 'CLAUDE.md') return 'CLAUDE.md';
    return `${configDir}/${localInstructionsFile}`;
  })();
  const skillsPathLabel = conventions ? `${skillsFolderOf(conventions)}/` : '.claude/skills/';
  const mcpPathLabel = conventions?.mcpConfigFile || '.mcp.json';
  const permissionsPathLabel = conventions?.permissionRules === false ? 'Not supported by this CLI' : conventions ? `${conventions.configDir}/${conventions.localSettingsFile}` : '.claude/settings.local.json';

  const handleSaveQad = async () => {
    if (!projectPath) return;
    setQadSaving(true);
    const defaults: QuickAgentDefaults = {};
    if (qadSystemPrompt.trim()) defaults.systemPrompt = qadSystemPrompt.trim();
    const tools = qadAllowedTools.split('\n').map((l) => l.trim()).filter(Boolean);
    if (tools.length > 0) defaults.allowedTools = tools;
    const resolvedQadModel = qadDefaultModel === 'custom' ? qadCustomModel.trim() : qadDefaultModel;
    if (resolvedQadModel && resolvedQadModel !== 'default') defaults.defaultModel = resolvedQadModel;
    const qadSaved = qadAccess !== null ? { access: qadAccess, freeAgentMode: isLegacyFreeAgent(qadAccess) } : { access: qadBase.access, freeAgentMode: qadBase.freeAgentMode };
    if (qadSaved.access) defaults.access = qadSaved.access;
    if (qadSaved.freeAgentMode) defaults.freeAgentMode = true;
    try {
      await window.clubhouse.agent.updateDurableConfig(projectPath, agent.id, { quickAgentDefaults: defaults });
      setQadBase({
        systemPrompt: qadSystemPrompt,
        allowedTools: qadAllowedTools,
        savedModel: resolvedQadModel && resolvedQadModel !== 'default' ? resolvedQadModel : '',
        access: qadSaved.access,
        freeAgentMode: qadSaved.freeAgentMode || undefined,
      });
      setQadAccess(null);
      setQadDirty(false);
    } finally {
      setQadSaving(false);
    }
  };

  // ── One save bar ───────────────────────────────────────────────
  //
  // Text edits on this view (instructions, permissions, quick agent defaults)
  // and the .mcp.json section save and discard together. The skills editor
  // keeps its own Save and Cancel, but its open edits still mark the page and
  // guard leaving.

  const [sectionDirty, setSectionDirty] = useState<Record<SectionKey, boolean>>(NO_SECTION_DIRTY);
  const sectionHandles = useRef<Partial<Record<BarSectionKey, SaveHandle>>>({});
  const sectionCallbacks = useMemo(() => {
    const dirty = (key: SectionKey) => (d: boolean) => setSectionDirty((prev) => (prev[key] === d ? prev : { ...prev, [key]: d }));
    const register = (key: BarSectionKey) => (handle: SaveHandle | null) => {
      if (handle) sectionHandles.current[key] = handle;
      else delete sectionHandles.current[key];
    };
    const count = (p: AgentSettingsPage) => (n: number) => setCount(p, n);
    return {
      mcpDirty: dirty('mcp'), skillsDirty: dirty('skills'),
      mcpRegister: register('mcp'),
      skillsCount: count('skills'), mcpCount: count('mcp'),
    };
  }, [setCount]);

  /** What the bar saves and discards, in page order. */
  const barItems: BarItem[] = [];
  if (instructionsDirty) barItems.push({ key: 'instructions', name: 'instructions', save: handleSaveInstructions, discard: () => discardInstructions() });
  if (sectionDirty.mcp) barItems.push({ key: 'mcp', name: 'MCP servers', save: () => sectionHandles.current.mcp?.save() ?? Promise.resolve(), discard: () => sectionHandles.current.mcp?.discard() });
  if (permDirty) barItems.push({ key: 'permissions', name: 'permissions', save: handleSavePermissions, discard: () => discardPermissions() });
  if (qadDirty) barItems.push({ key: 'quick', name: 'quick agent defaults', save: handleSaveQad, discard: () => discardQad() });

  const dirtyPages = useMemo(() => {
    const dirty = new Set<AgentSettingsPage>();
    if (instructionsDirty) dirty.add('instructions');
    if (sectionDirty.skills) dirty.add('skills');
    if (sectionDirty.mcp) dirty.add('mcp');
    if (permDirty) dirty.add('permissions');
    if (qadDirty) dirty.add('quick');
    return AGENT_SETTINGS_PAGES.map((p) => p.page).filter((p) => dirty.has(p));
  }, [sectionDirty, instructionsDirty, permDirty, qadDirty]);

  useEffect(() => {
    setDirtyPages(dirtyPages);
  }, [dirtyPages, setDirtyPages]);

  const [savingAll, setSavingAll] = useState(false);
  const saving = savingAll || instructionsSaving || permSaving || qadSaving;

  /** Saves every item; one failure doesn't stop the rest, and the toast says which saved. */
  const handleSaveAll = async () => {
    setSavingAll(true);
    const saved: string[] = [];
    const failed: string[] = [];
    for (const item of barItems) {
      try {
        await item.save();
        saved.push(item.name);
      } catch (err) {
        failed.push(item.name);
        reportChromeActionFailed('agent_settings_save', err);
      }
    }
    setSavingAll(false);
    if (failed.length > 0) {
      useToastStore.getState().addToast(
        saved.length > 0
          ? `Saved ${joinNames(saved)}. Couldn't save ${joinNames(failed)}.`
          : `Couldn't save ${joinNames(failed)}.`,
        'error',
      );
    }
  };

  const discardInstructions = () => {
    setInstructions(instructionsBase);
    setInstructionsDirty(false);
  };
  const discardPermissions = () => {
    setPermAllow(permBase.allow);
    setPermDeny(permBase.deny);
    setPermDirty(false);
  };
  const discardQad = () => {
    setQadSystemPrompt(qadBase.systemPrompt);
    setQadAllowedTools(qadBase.allowedTools);
    setQadAccess(null);
    setQadSavedModel(qadBase.savedModel);
    if (qadBase.savedModel && !isKnownModel(qadBase.savedModel)) {
      setQadDefaultModel('custom');
      setQadCustomModel(qadBase.savedModel);
    } else {
      setQadDefaultModel(qadBase.savedModel);
      setQadCustomModel('');
    }
    setQadDirty(false);
  };

  const handleDiscard = () => {
    for (const item of barItems) item.discard();
  };

  // ── Leaving with unsaved edits ─────────────────────────────────

  const pendingLeave = useAgentSettingsPages((s) => s.pendingLeave);
  const setPendingLeave = useAgentSettingsPages((s) => s.setPendingLeave);

  // Nothing here is unsaved once the view is gone.
  useEffect(() => () => setDirtyPages([]), [setDirtyPages]);
  const dirtyPageNames = dirtyPages.map((p) => AGENT_SETTINGS_PAGES.find((x) => x.page === p)?.label ?? p);

  // ── Pieces ─────────────────────────────────────────────────────

  const relativeWorktree = projectPath && worktreePath.startsWith(`${projectPath}/`)
    ? worktreePath.slice(projectPath.length + 1)
    : worktreePath;
  const permissionsSupported = capabilities?.permissions ?? false;
  const orchestratorName = orchestratorInfo?.displayName || 'this CLI';
  const stopFirst = isRunning ? 'Put the agent to sleep to change this' : undefined;

  const reloadButton = (
    <Button
      kind="quiet"
      onClick={handleRefreshAll}
      title="Reload from disk"
      aria-label="Reload from disk"
      data-testid="agent-settings-reload"
      icon={(
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 2v6h-6" />
          <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
          <path d="M3 22v-6h6" />
          <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
        </svg>
      )}
    />
  );

  const runningLine = isRunning && (
    <div data-testid="agent-settings-running" className="h-10 mb-2 flex items-center gap-2 border-b border-surface-0 text-[13px]">
      <span className="w-2 h-2 rounded-full flex-shrink-0 bg-ctp-success" aria-hidden="true" />
      <span className="text-ctp-text">Working</span>
      <span className="text-xs text-ctp-overlay1 truncate">{isManagedAgent ? 'Put the agent to sleep to change its name or CLI. Other changes apply when it restarts.' : 'Put the agent to sleep to change these settings.'}</span>
      <Button
        kind="ghost"
        onClick={handleStop}
        className="ml-auto"
        icon={<MoonIcon />}
      >
        Sleep
      </Button>
    </div>
  );

  // What the quick agent picker shows: a level picked here, else the saved one, else the app's Default access,
  // which quick agents start at when nothing is saved. A legacy save with only the flag on starts at the old
  // mode's level: this agent's, when it is on too (main read it with the same mode), else Auto as the shared
  // reading has it.
  const qadLegacyOn: AccessLevel = isLegacyFreeAgent(access) ? access : 'auto';
  const qadNotSet = qadAccess === null && qadBase.access === undefined && qadBase.freeAgentMode === undefined;
  const qadShown: AccessLevel = qadAccess ?? qadBase.access ?? (qadBase.freeAgentMode ? qadLegacyOn : qadBase.freeAgentMode === false ? 'ask' : defaultAccess);
  // The levels offered are the runtime's when one is saved; with the provider default, either runtime's.
  const accessRuntime: AccessRuntime | undefined = chatFlagEnabled && runtimeMode ? runtimeMode : undefined;

  // Runtime: on General for a plain agent, on Settings for a managed one (#2895).
  const runtimeFields = (
    <>
      <SectionHeading title="Runtime" sub={isManagedAgent && isRunning ? 'Applies when it restarts' : 'Applied on the next wake'} />
      {orchestratorOptions.length > 1 ? (
        <Field label="Runs on" htmlFor="agent-settings-orchestrator">
          <select
            id="agent-settings-orchestrator"
            value={agentOrchestrator}
            onChange={(e) => void requestCliChange(e.target.value)}
            disabled={isRunning}
            title={stopFirst}
            className={selectClass}
          >
            {orchestratorOptions.map((o) => (
              <option key={o.id} value={o.id} disabled={availability[o.id]?.available === false}>
                {o.displayName}{availability[o.id]?.available === false ? ' (unavailable)' : ''}
              </option>
            ))}
          </select>
        </Field>
      ) : (orchestratorInfo || orchestratorOptions[0]) ? (
        <Field label="Runs on">
          <span className="text-xs text-ctp-subtext1">{(orchestratorInfo || orchestratorOptions[0]).displayName}</span>
        </Field>
      ) : null}
      <Field label="Model" htmlFor="agent-settings-model">
        {agentModel === 'custom' && (
          <input
            type="text"
            aria-label="Custom model"
            value={agentCustomModel}
            onChange={(e) => setAgentCustomModel(e.target.value)}
            onBlur={handleCustomModelBlur}
            onKeyDown={(e) => { if (e.key === 'Enter') handleCustomModelBlur(); }}
            placeholder="e.g. claude-opus-4-6"
            disabled={lockedWhileRunning}
            spellCheck={false}
            className={`${inputClass} w-44`}
          />
        )}
        <select
          id="agent-settings-model"
          value={agentModel}
          onChange={(e) => handleModelChange(e.target.value)}
          disabled={lockedWhileRunning}
          title={lockedWhileRunning ? stopFirst : undefined}
          className={selectClass}
        >
          {MODEL_OPTIONS.map((opt) => (
            <option key={opt.id} value={opt.id}>{opt.label}</option>
          ))}
          <option value="custom">Custom...</option>
        </select>
        {saveError('model')}
      </Field>
      {isManagedAgent && projectPath && (
        <ManagedEffortField projectPath={projectPath} agentId={agent.id} orchestrator={agentOrchestrator} model={savedModel} />
      )}
      <Field label={contextOptions?.label ?? 'Context'} help={contextWindowHelp(contextOptions)} htmlFor="agent-settings-context">
        {/* Locked while it runs, the saved choice is enough and the CLI's catalog isn't read. */}
        {contextLocked ? (
          <span title={stopFirst} data-testid="agent-settings-context-saved">
            {contextWindow ? `${formatContextChoice(contextWindow)} on the next start` : 'CLI default'}
          </span>
        ) : (
          <ContextWindowSelect
            id="agent-settings-context"
            options={contextOptions}
            value={contextWindow}
            disabled={saves.status('contextWindow')?.pending}
            className={selectClass}
            onChange={(v) => void handleContextWindowChange(v)}
          />
        )}
        {saves.status('contextWindow') && <p role="status" className="mt-1">{saves.status('contextWindow')!.text}</p>}
        {contextWindowNotice && <p className="text-ctp-subtext0 mt-1" data-testid="agent-settings-context-notice">{contextWindowNotice}</p>}
      </Field>
      {chatFlagEnabled && (
        <Field label="View" help="Chat or Terminal for this agent. Overrides the setting for its CLI." htmlFor="agent-settings-runtime">
          <select
            id="agent-settings-runtime"
            aria-label="View"
            value={runtimeMode}
            onChange={(e) => handleRuntimeModeChange(e.target.value as AgentRuntimeMode | '')}
            disabled={isRunning || saves.status('runtimeMode')?.pending || runtimeLoadedTarget !== runtimeTarget}
            title={stopFirst}
            className={selectClass}
          >
            <option value="">CLI default</option>
            <option value="chat">Chat</option>
            <option value="terminal">Terminal</option>
          </select>
          {runtimeLoadFailed && <p role="alert" className="text-ctp-error mt-1">Couldn't load the saved view. <button type="button" onClick={() => setRuntimeLoadAttempt((n) => n + 1)}>Retry loading view</button></p>}
          {saveError('runtimeMode')}
        </Field>
      )}
      {chatFlagEnabled && projectPath && !isRemoteProjectId(agent.projectId) && (
        <HandshakeRetry projectPath={projectPath} agentId={agent.id} provider={agentOrchestrator} runtime={runtimeMode} />
      )}
      <Field
        label="Access"
        htmlFor="agent-settings-access"
        help={agentOrchestrator === 'codex-cli' && hasExecutionPolicy(executionPolicy)
          ? 'The independent policy choices below override this level’s defaults. Plan prevents changes through its read-only default; a broader sandbox can allow changes.'
          : permissionsSupported ? `${accessHelp(access)} Where it starts. The chat composer offers a saved change or Just this session.` : `Set by ${orchestratorName}.`}
        testId="agent-settings-access"
      >
        <AccessSelect
          id="agent-settings-access"
          value={access}
          onChange={(level) => void handleAccessChange(level)}
          providerId={agentOrchestrator}
          runtime={accessRuntime}
          disabled={lockedWhileRunning || !permissionsSupported || saves.status('access')?.pending}
          className={selectClass}
        />
        {isRunning && chatView && <p className="mt-1">Current session: {chatView.level ? accessLabel(chatView.level) : 'Unknown'}. Saved default: {accessLabel(access)}.</p>}
        {saves.status('access') && <p role="status" className="mt-1">{saves.status('access')!.text}</p>}
      </Field>
      <ExecutionPolicyFields value={executionPolicy} provider={agentOrchestrator} runtime={chatFlagEnabled ? accessRuntime : 'terminal'} version={chatView?.provider === agentOrchestrator ? chatView.cliVersion ?? undefined : undefined}
        disabled={lockedWhileRunning || saves.status('executionPolicy')?.pending || isRemoteProjectId(agent.projectId)} className={selectClass}
        onChange={handleExecutionPolicyChange} />
      {saveError('executionPolicy')}
    </>
  );

  const general = (
    <>
      <SectionHeading title="Identity" />
      <Field label="Name" htmlFor="agent-settings-name">
        <input
          id="agent-settings-name"
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onBlur={handleRenameConfirm}
          onKeyDown={handleRenameKeyDown}
          disabled={isRunning}
          title={isRunning ? 'Put the agent to sleep to rename it' : undefined}
          spellCheck={false}
          className={`${inputClass} w-60`}
        />
        {saveError('name')}
      </Field>
      <Field label="Color">
        <div role="radiogroup" aria-label="Color" className="flex gap-2">
          {AGENT_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              role="radio"
              aria-checked={agent.color === c.id}
              aria-label={c.label}
              onClick={() => handleColorChange(c.id)}
              disabled={isRunning}
              className={`w-[18px] h-[18px] rounded-full cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                agent.color === c.id ? 'outline outline-2 outline-offset-2 outline-ctp-text' : ''
              }`}
              style={{ backgroundColor: c.hex }}
            />
          ))}
        </div>
        {saveError('color')}
      </Field>
      <Field label="Icon" help="An image or emoji in place of the initials.">
        <div className="relative flex items-center gap-2">
          <AgentAvatar agent={agent} size="xs" iconUrl={iconDataUrl} />
          <Button onClick={handlePickIcon} disabled={isRunning || saves.status('icon')?.pending}>
            Choose image…
          </Button>
          <Button
            kind="quiet"
            ref={emojiButtonRef}
            onClick={() => setShowEmojiPicker(!showEmojiPicker)}
            disabled={isRunning || saves.status('icon')?.pending}
          >
            Emoji…
          </Button>
          {((agent.icon && iconDataUrl) || agent.emoji) && !isRunning && (
            <Button kind="quiet" onClick={agent.emoji ? handleRemoveEmoji : handleRemoveIcon} disabled={saves.status('icon')?.pending}>
              Remove
            </Button>
          )}
          {showEmojiPicker && (
            <div className="absolute top-8 right-0 z-dropdown">
              <EmojiPicker onSelect={handleEmojiSelect} onClose={() => setShowEmojiPicker(false)} />
            </div>
          )}
        </div>
        {saveError('icon')}
      </Field>

      {!isManagedAgent && runtimeFields}


      {projectPath && !isRemoteProjectId(agent.projectId) && (
        <ManagedGeneralSection
          projectPath={projectPath}
          agentId={agent.id}
          agentName={agent.name}
          setup={managedSetup}
          clubhouseFeatures={clubhouseFeatures}
          onClubhouseFeaturesChange={setClubhouseFeatures}
          isRunning={isRunning}
          legacy={isDispatcher ? null : legacyUse({ managed: managedSetup ?? undefined, persona: agentPersona })}
        />
      )}

      {!isManagedAgent && !pageMode && (
        <p className="mt-3 text-xs text-ctp-overlay1">
          Skills and MCP settings live in the agent worktree. Agents that share a root directory share them.
        </p>
      )}
    </>
  );

  const instructionsEditor = instructionsLoaded && (
    <>
      {instructionsSaveError && <div className="mb-2 text-xs text-ctp-error"><p role="alert">{instructionsSaveError}</p><Button kind="quiet" onClick={() => setInstructionsReadAttempt(value => value + 1)}>Read current instructions</Button></div>}
      {instructionsReadError && <div className="mb-2 text-xs text-ctp-error"><p role="alert">Could not read instructions: {instructionsReadError}</p><Button kind="quiet" onClick={() => setInstructionsReadAttempt(value => value + 1)}>Read instructions again</Button></div>}
      <InstructionEditor
        id="agent-settings-instructions"
        label="Instructions"
        value={instructions}
        onChange={(text) => { if (!instructionsReadError && !isRunning) { setInstructions(text); setInstructionsDirty(true); } }}
        disabled={isRunning || instructionsReadError !== null}
      />
      <div className="flex items-center gap-2 mt-2 text-xs text-ctp-overlay1 min-w-0">
        <span className="flex-shrink-0">{worktreePath && worktreePath !== projectPath ? 'Written to the selected agent folder at' : 'Written to the shared project root at'}</span>
        <span className="font-mono text-ctp-subtext1 truncate">{relativeWorktree}</span>
        <Button kind="quiet" onClick={handleOpenAgentRoot} className="ml-auto">
          Open in Finder
        </Button>
      </div>
      <p className="mt-1 text-xs text-ctp-overlay1">Agents using this folder share this instructions file.</p>
    </>
  );

  const skillsSection = (
    <SkillsSection
      agentId={agent.id}
      worktreePath={worktreePath}
      projectPath={projectPath}
      disabled={isRunning}
      refreshKey={refreshKey}
      pathLabel={skillsPathLabel}
      providerName={orchestratorName === 'this CLI' ? undefined : orchestratorName}
      scope={agent.worktreePath ? 'agent' : 'project'}
      reported={isRunning ? reportedSkills : undefined}
      hideTitle={pageMode}
      onDirtyChange={sectionCallbacks.skillsDirty}
      onCountChange={sectionCallbacks.skillsCount}
    />
  );

  const mcpSections = (
    <>
      {agentOrchestrator === 'codex-cli' ? <CodexMcpSection
        worktreePath={worktreePath} projectPath={projectPath} agentId={agent.id} disabled={isRunning}
        refreshKey={refreshKey} pathLabel={mcpPathLabel} hideTitle={pageMode}
        onDirtyChange={sectionCallbacks.mcpDirty} onRegisterSave={sectionCallbacks.mcpRegister} onCountChange={sectionCallbacks.mcpCount}
      /> : <McpJsonSection
        worktreePath={worktreePath}
        projectPath={projectPath}
        agentId={agent.id}
        disabled={isRunning}
        refreshKey={refreshKey}
        pathLabel={mcpPathLabel}
        hideTitle={pageMode}
        onDirtyChange={sectionCallbacks.mcpDirty}
        onRegisterSave={sectionCallbacks.mcpRegister}
        onCountChange={sectionCallbacks.mcpCount}
      />}
      {mcpLoaded && mcpCatalog.length > 0 && (
        <div data-testid="agent-settings-launch-wrapper">
          <SectionHeading title="Launch wrapper" />
          <p className="text-xs text-ctp-overlay1 mb-2">
            Servers the launch wrapper adds when this agent starts. Expand one to set its parameters.
          </p>
          {mcpCatalog.map((entry) => (
            <McpConfigRow
              key={entry.id}
              entry={{ ...entry, state: 'stable' as const }}
              checked={agentMcpIds.includes(entry.id)}
              configs={agentMcpConfigs[entry.id] || {}}
              disabled={isRunning}
              onToggle={() => handleToggleMcp(entry.id)}
              onConfigChange={(flag, value) => handleMcpConfigChange(entry.id, flag, value)}
            />
          ))}
          {saveError('mcpIds')}
          {saveError('mcpConfigs')}
        </div>
      )}
    </>
  );

  const permissionsEditor = conventions?.permissionRules === false ? (
    <p>Allow and deny rules are not supported by this CLI. Use its native access controls.</p>
  ) : permReadError ? <p role="alert">Permission rules are unavailable. Check the settings file and file access, then refresh before editing.</p> : permLoaded && (
    <div className="mt-1.5">
      <FieldLabel htmlFor="agent-settings-perm-allow">Allowed tools, one per line</FieldLabel>
      <textarea
        id="agent-settings-perm-allow"
        value={permAllow}
        onChange={(e) => { setPermAllow(e.target.value); setPermDirty(true); }}
        disabled={isRunning}
        placeholder={'Bash(git checkout:*)\nBash(git pull:*)\nBash(npm run:*)'}
        className={`${textareaClass} h-[104px]`}
        spellCheck={false}
      />
      <div className="h-3.5" />
      <FieldLabel htmlFor="agent-settings-perm-deny">Denied tools, one per line</FieldLabel>
      <textarea
        id="agent-settings-perm-deny"
        value={permDeny}
        onChange={(e) => { setPermDeny(e.target.value); setPermDirty(true); }}
        disabled={isRunning}
        placeholder={'WebFetch\nBash(curl *)\nRead(./.env)'}
        className={`${textareaClass} h-[82px]`}
        spellCheck={false}
      />
    </div>
  );

  const quickDefaults = qadLoaded && (
    <>
      <p className="text-xs text-ctp-overlay1 mb-3">Used for quick runs launched from the desktop with {agent.name} selected as their parent. Helpers use their helper template and orchestration settings instead. Actions have their own launch settings. Remote quick runs may use only some of these defaults.</p>
      <Field label="Model" htmlFor="agent-settings-qad-model">
        {qadDefaultModel === 'custom' && (
          <input
            type="text"
            aria-label="Custom quick agent model"
            value={qadCustomModel}
            onChange={(e) => { setQadCustomModel(e.target.value); setQadDirty(true); }}
            placeholder="e.g. claude-opus-4-6"
            disabled={isRunning}
            spellCheck={false}
            className={`${inputClass} w-44`}
          />
        )}
        <select
          id="agent-settings-qad-model"
          value={qadDefaultModel}
          onChange={(e) => { setQadDefaultModel(e.target.value); setQadDirty(true); }}
          disabled={isRunning}
          className={selectClass}
        >
          {MODEL_OPTIONS.map((opt) => (
            <option key={opt.id} value={opt.id}>{opt.label}</option>
          ))}
          <option value="custom">Custom...</option>
        </select>
      </Field>
      <Field
        label="Access"
        htmlFor="agent-settings-qad-access"
        help={!permissionsSupported ? `Set by ${orchestratorName}.`
          : qadNotSet ? `Not set, so quick agents start at the app's Default access. ${accessHelp(qadShown)}`
            : `Quick agents start at this level. ${accessHelp(qadShown)}`}
      >
        <AccessSelect
          id="agent-settings-qad-access"
          aria-label="Quick agent access"
          value={qadShown}
          onChange={(level) => { setQadAccess(level); setQadDirty(true); }}
          providerId={agentOrchestrator}
          disabled={isRunning || !permissionsSupported}
          className={selectClass}
        />
      </Field>
      <div className="h-2.5" />
      <FieldLabel htmlFor="agent-settings-qad-prompt">Extra instructions</FieldLabel>
      <textarea
        id="agent-settings-qad-prompt"
        value={qadSystemPrompt}
        onChange={(e) => { setQadSystemPrompt(e.target.value); setQadDirty(true); }}
        disabled={isRunning}
        placeholder="Extra instructions for desktop quick runs with this agent as parent"
        className={`${textareaClass} h-[88px]`}
        spellCheck={false}
      />
      <div className="h-3.5" />
      <FieldLabel htmlFor="agent-settings-qad-tools">Allowed tools, one per line</FieldLabel>
      <textarea
        id="agent-settings-qad-tools"
        value={qadAllowedTools}
        onChange={(e) => { setQadAllowedTools(e.target.value); setQadDirty(true); }}
        disabled={isRunning}
        placeholder={'Bash(npm test:*)\nEdit\nWrite'}
        className={`${textareaClass} h-[82px]`}
        spellCheck={false}
      />
    </>
  );

  // Orchestration (#2232): saved by its own controls, like the Orchestration card.
  // A managed agent has it on its Settings page, with its helper template (#2895).
  const canOrchestrate = !agent.parentAgentId && !isRemoteProjectId(agent.projectId);
  const helpersSettings = showHelpers || (isManagedAgent && canOrchestrate) ? (
    <AgentHelpersSettings
      agent={agent}
      projectPath={projectPath}
      helperDefaults={isManagedAgent && projectPath ? <ManagedHelperTemplateField projectPath={projectPath} agentId={agent.id} /> : undefined}
    />
  ) : null;
  // A managed agent's Settings (#2895): everything that isn't a part, in one place.
  const managedSettings = isManagedAgent && projectPath ? (
    <>
      {runtimeFields}
      <SectionHeading title="Sleep" />
      <ManagedIdleSleepField projectPath={projectPath} agentId={agent.id} />
      {helpersSettings}
    </>
  ) : null;

  // Clubhouse permissions (#2971): every local durable agent, managed or not. Each row saves on its own.
  const showGrants = !hiddenPages.includes('grants');
  const grantsSettings = showGrants ? <AgentGrantsSettings agent={agent} projectPath={projectPath} refreshKey={refreshKey} /> : null;
  const grantsSection = grantsSettings && (
    <div id="agent-settings-section-grants" data-testid="agent-settings-section-grants">
      <SectionHeading title="Clubhouse permissions" />
      {grantsSettings}
    </div>
  );

  // ── Page content ───────────────────────────────────────────────

  // Actions (#2954): on this machine only.
  const actionsPage = hiddenPages.includes('actions') ? null : <AgentActionsPage agentId={agent.id} agentName={agent.name} projectId={agent.projectId} />;
  const actionsSection = actionsPage && (
    <div id="agent-settings-section-actions" data-testid="agent-settings-section-actions">
      <SectionHeading title="Actions" sub={`Actions that involve ${agent.name}`} />
      {actionsPage}
    </div>
  );

  let body: React.ReactNode;
  if (pageMode) {
    const sub: Record<AgentSettingsPage, React.ReactNode> = {
      general: `How ${agent.name} looks and what it runs on`,
      instructions: <><span className="font-mono">{instructionsFileLabel}</span> in the agent worktree</>,
      skills: undefined,
      mcp: undefined,
      permissions: <span className="font-mono">{permissionsPathLabel}</span>,
      settings: <>Instructions don't grant access. These settings do.{isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when it restarts</span> : null}</>,
      grants: undefined,
      helpers: `How ${agent.name} starts, runs and deletes helper agents. The same switches are in its Orchestration card beside the chat.`,
      quick: `Defaults for desktop quick runs with ${agent.name} as parent`,
      actions: `Actions that involve ${agent.name}`,
      preview: `What ${agent.name} gets at its next start`,
    };
    const builderNote = isRunning ? <span className="ml-2 text-ctp-overlay1">· Changes apply when the next session starts</span> : null;
    if (isManagedAgent && builderAgent) {
      sub.instructions = <>In the order {agent.name} reads them{builderNote}</>;
      sub.skills = <>Copied into {agent.name}'s folder at its next start{builderNote}</>;
      sub.mcp = <>Sign-in comes from your environment{builderNote}</>;
    }
    const content: Record<AgentSettingsPage, React.ReactNode> = {
      general,
      instructions: instructionsEditor,
      skills: skillsSection,
      mcp: mcpSections,
      settings: managedSettings,
      grants: grantsSettings,
      permissions: permissionsEditor,
      helpers: helpersSettings,
      quick: quickDefaults,
      actions: actionsPage,
      preview: isManagedAgent && builderAgent ? <PreviewPane agent={builderAgent} /> : null,
    };
    if (isManagedAgent && builderTarget) {
      content.instructions = <ManagedBuilder target={builderTarget} tab="instructions" />;
      content.skills = <ManagedBuilder target={builderTarget} tab="skills" />;
      content.mcp = <ManagedBuilder target={builderTarget} tab="mcp" />;
    }
    // Every page stays mounted and only the selected one shows, so edits held
    // inside a page (an open skill editor, .mcp.json) survive a page switch.
    body = AGENT_SETTINGS_PAGES.filter(({ page: p }) => !hiddenPages.includes(p)).map(({ page: p, label }) => (
      <div key={p} data-testid={`agent-settings-page-${p}`} hidden={p !== page}>
        <PageTitle title={label} sub={sub[p]} right={p === page ? reloadButton : undefined} />
        {content[p]}
      </div>
    ));
  } else if (isManagedAgent && builderAgent && builderTarget) {
    // Classic shell, managed agent: Clubhouse writes its instructions, skills and
    // MCP files at every start, so the builder takes the place of the file editors.
    const builderNote = isRunning ? 'Changes apply when the next session starts' : undefined;
    body = (
      <>
        <div id="agent-settings-section-settings" data-testid="agent-settings-section-settings">
          {managedSettings}
        </div>
        <div id="agent-settings-section-skills" data-testid="agent-settings-section-skills">
          <SectionHeading title="Skills" sub={builderNote ?? `Copied into ${agent.name}'s folder at its next start`} />
          <ManagedBuilder target={builderTarget} tab="skills" />
        </div>
        <div id="agent-settings-section-instructions" data-testid="agent-settings-section-instructions">
          <SectionHeading title="Instructions" sub={builderNote ?? `In the order ${agent.name} reads them`} />
          <ManagedBuilder target={builderTarget} tab="instructions" />
        </div>
        <div id="agent-settings-section-mcp" data-testid="agent-settings-section-mcp">
          <SectionHeading title="MCP servers" sub={builderNote ?? 'Sign-in comes from your environment'} />
          <ManagedBuilder target={builderTarget} tab="mcp" />
        </div>
        {general}
        {grantsSection}
        <div id="agent-settings-section-preview" data-testid="agent-settings-section-preview">
          <SectionHeading title="Preview" sub={`What ${agent.name} gets at its next start`} />
          <PreviewPane agent={builderAgent} />
        </div>
        <SectionHeading title="Quick agent defaults" sub={`Defaults for desktop quick runs with ${agent.name} as parent`} />
        {quickDefaults}
        {actionsSection}
      </>
    );
  } else {
    body = (
      <>
        {general}
        {skillsSection}
        <SectionHeading title="Instructions" sub={<span className="font-mono">{instructionsFileLabel}</span>} />
        {instructionsEditor}
        {mcpSections}
        {grantsSection}
        <SectionHeading title="Allow and deny rules" sub={<span className="font-mono">{permissionsPathLabel}</span>} />
        {permissionsEditor}
        {helpersSettings}
        <SectionHeading title="Quick agent defaults" sub={`Defaults for desktop quick runs with ${agent.name} as parent`} />
        {quickDefaults}
        {actionsSection}
      </>
    );
  }


  return (
    <div data-testid="agent-settings" className="h-full flex flex-col bg-ctp-base overflow-hidden">
      {projectPath && <AgentConfigRecoveryNotice projectId={agent.projectId} projectPath={projectPath} />}
      {/* The classic shell has no breadcrumb, so it keeps a slim header to name the agent and go back. */}
      {!pageMode && (
        <div className="h-10 flex items-center gap-2.5 px-4 border-b border-surface-0 flex-shrink-0">
          <button
            type="button"
            onClick={requestCloseAgentSettings}
            className="w-7 h-7 -ml-1.5 rounded-md flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
            title="Back"
            aria-label="Back"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M19 12H5" />
              <path d="M12 19l-7-7 7-7" />
            </svg>
          </button>
          <AgentAvatar agent={agent} size="2xs" iconUrl={iconDataUrl} />
          <span className="text-[13px] font-medium text-ctp-text truncate">{agent.name}</span>
          <span className="text-xs text-ctp-overlay1">Settings</span>
          <div className="ml-auto">{reloadButton}</div>
        </div>
      )}

      <div className="@container flex-[2] min-h-0 overflow-y-auto">
        <div className={`${(!pageMode || page === 'instructions' || page === 'preview') ? 'max-w-[1200px]' : 'max-w-[720px]'} ${pageMode ? 'px-4 @min-[700px]:px-10 pt-7 pb-10' : 'px-6 pt-4 pb-10'}`}>
          {runningLine}
          {body}
          {(!pageMode || page === 'general') && <CliConfigScopesSection projectPath={projectPath} agentId={agent.id} refreshKey={refreshKey} />}
        </div>
      </div>

      {barItems.length > 0 && (
        <div
          data-testid="agent-settings-save-bar"
          className={`h-12 flex-shrink-0 flex items-center gap-2 pr-6 border-t border-surface-0 bg-ctp-mantle text-[13px] ${pageMode ? 'pl-10' : 'pl-6'}`}
        >
          <span className="w-2 h-2 rounded-full flex-shrink-0 bg-ctp-warning" aria-hidden="true" />
          <span className="text-ctp-text truncate">Unsaved changes to {joinNames(barItems.map((i) => i.name))}</span>
          <div className="ml-auto flex items-center gap-1.5">
            <Button kind="quiet" onClick={handleDiscard} disabled={saving}>
              Discard
            </Button>
            <Button kind="primary" onClick={handleSaveAll} disabled={saving || isRunning} title={stopFirst}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      )}

      {/* Shell in worktree. In the new chrome the sidebar row opens it, so its row only shows while open. */}
      <div
        data-testid="agent-settings-shell"
        className={`flex flex-col border-t border-surface-0 ${shellOpen ? 'flex-[1] min-h-0' : ''} ${pageMode && !shellOpen ? 'hidden' : ''}`}
      >
        <button
          type="button"
          onClick={() => setShellOpen(!shellOpen)}
          aria-expanded={shellOpen}
          className="h-[30px] flex-shrink-0 w-full px-4 flex items-center gap-2 text-xs text-ctp-subtext1 hover:bg-surface-0 cursor-pointer"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="text-ctp-overlay1 flex-shrink-0">
            <path d="M4 17l6-6-6-6" /><path d="M12 19h8" />
          </svg>
          <span className="flex-shrink-0">Shell in worktree</span>
          <span className="font-mono text-ctp-overlay1 truncate">{relativeWorktree}</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
            className={`ml-auto flex-shrink-0 transition-transform ${shellOpen ? '' : 'rotate-180'}`}>
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
        <div className={shellOpen ? 'flex-1 min-h-0' : 'h-0 overflow-hidden'}>
          {shellHasOpened && <UtilityTerminal agentId={agent.id} worktreePath={worktreePath} />}
        </div>
      </div>

      {cropImageDataUrl && (
        <ImageCropDialog
          imageDataUrl={cropImageDataUrl}
          maskShape="circle"
          onConfirm={handleCropConfirm}
          onCancel={handleCropCancel}
        />
      )}

      {cliChangeDialog}
      <ConfirmDestructiveAction
        open={pendingLeave !== null}
        title="Leave with unsaved changes?"
        description={`Your changes to ${joinNames(dirtyPageNames.map((n) => (n.startsWith('MCP') ? n : n.toLowerCase())))} will be lost.`}
        confirmLabel="Leave"
        onCancel={() => setPendingLeave(null)}
        onConfirm={() => {
          const next = pendingLeave;
          setPendingLeave(null);
          closeAgentSettings();
          next?.();
        }}
      />

    </div>
  );
});

/** Sections that hold their own edits. */
type SectionKey = 'mcp' | 'skills';
/** Sections whose edits the save bar saves. */
type BarSectionKey = 'mcp';
const NO_SECTION_DIRTY: Record<SectionKey, boolean> = { mcp: false, skills: false };

interface BarItem {
  key: 'instructions' | 'mcp' | 'permissions' | 'quick';
  /** How the bar and its toast name it. */
  name: string;
  save: () => Promise<void>;
  discard: () => void;
}

/** "a", "a and b", "a, b and c". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
