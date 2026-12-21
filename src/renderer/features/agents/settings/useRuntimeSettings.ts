import { useEffect, useRef, useState } from 'react';
import { accessFromLegacy, isAccessLevel, isLegacyFreeAgent, type AccessLevel, type AccessRuntime } from '../../../../shared/agent-access';
import {
  normalizeDurableAgentAutoRouting,
  type DurableAgentAutoRouting,
  type DurableAgentAutoSwitchRecord,
} from '../../../../shared/agent-auto-routing';
import type { AgentRuntimeMode } from '../../../../shared/chat';
import type { ExecutionPolicy } from '../../../../shared/execution-policy';
import { isGraduatedFlagOn } from '../../../../shared/graduated-flags';
import type { Agent, DurableAgentConfig, DurableConfigUpdates } from '../../../../shared/types';
import { reportChromeActionFailed } from '../../../chrome/telemetry';
import { useContextWindowOptions } from '../../../hooks/useContextWindowOptions';
import { useToastStore } from '../../../stores/toastStore';
import { useCliChangeConfirm } from '../useCliChangeConfirm';
import { patchShownAgent } from './agentWrites';
import type { AutoRoutingReadState } from './AutoRoutingSection';
import type { AgentCli } from './useAgentCli';
import type { useAgentConfigRead } from './useAgentConfigRead';
import { SAVE_UNCONFIRMED, type useConfirmedSave } from './useConfirmedSave';

/**
 * What an agent starts with: its CLI, model, context, view, Access and
 * execution policy. Each choice saves on its own (#4352), the CLI through its
 * own confirmation.
 */
export function useRuntimeSettings({ agent, projectPath, cli, managed, refreshKey, rereadKey, readConfig, writeConfig, saves }: {
  agent: Agent;
  projectPath: string | undefined;
  cli: Pick<AgentCli, 'id' | 'models' | 'modelsLoading'>;
  /** A Clubhouse-managed agent. */
  managed: boolean;
  refreshKey: number;
  /** Moves when something else asks for the saved choices to be read again. */
  rereadKey: number;
  readConfig: ReturnType<typeof useAgentConfigRead>;
  writeConfig: (updates: DurableConfigUpdates) => Promise<unknown>;
  saves: ReturnType<typeof useConfirmedSave>;
}) {
  const isRunning = agent.status === 'running';
  // A managed agent's model, access, effort and context can change while it runs: they
  // apply at its next start, and the setup-changed bar offers Restart (D7, D18, #2790).
  // Its CLI still waits for it to stop, as for any agent.
  const locked = isRunning && !managed;

  // The persisted id is kept raw in `savedModel`; splitting it into the dropdown
  // selection + custom text box happens in the effect below. That split MUST wait
  // for useModelOptions to finish fetching — while the request is in flight the
  // hook reports a `default`-only placeholder, and classifying against it would
  // mislabel every real id (e.g. `sonnet`) as "Custom...".
  const isKnownModel = (id: string) => cli.models.some((opt) => opt.id === id);
  const [savedModel, setSavedModel] = useState(agent.model || 'default');
  const [modelChoice, setModelChoice] = useState('default');
  const [customModel, setCustomModel] = useState('');

  /** Shows a model id as the dropdown's choice, or as Custom with its text. */
  const showModel = (id: string) => {
    setModelChoice(isKnownModel(id) ? id : 'custom');
    setCustomModel(isKnownModel(id) ? '' : id);
  };

  const changeCli = async (value: string) => {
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
    patchShownAgent(agent.id, { orchestrator: value, model: undefined });
  };

  const { requestCliChange, cliChangeDialog } = useCliChangeConfirm({
    projectPath,
    agentId: agent.id,
    agentName: agent.name,
    enabled: !isRunning,
    apply: changeCli,
  });

  // The saved id follows the read-back, so what depends on it reads after the write.
  const saveModel = (value: string) => saves.save<string>('model', {
    value,
    previous: savedModel,
    queue: true,
    write: (model) => writeConfig({ model }),
    isSaved: (config, model) => (config.model || 'default') === model,
    settle: (model, { saved, current }) => {
      if (saved) patchShownAgent(agent.id, { model: model === 'default' ? undefined : model });
      if (!current) return;
      setSavedModel(model);
      showModel(model);
    },
  });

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

  // Access (#2761): the level the agent starts at. A record without one reads as Ask first until its config loads.
  const [access, setAccess] = useState<AccessLevel>(agent.access ?? 'ask');
  const [executionPolicy, setExecutionPolicy] = useState<ExecutionPolicy>({});
  const [autoRouting, setAutoRouting] = useState<DurableAgentAutoRouting | null>(null);
  const [lastAutoSwitch, setLastAutoSwitch] = useState<DurableAgentAutoSwitchRecord | null>(null);
  // Auto routing saves its whole object, so it's editable only while the latest read of this agent worked (#5085).
  // A read that worked and found none is "not configured"; a rejected read or no record is "couldn't read".
  const configTarget = JSON.stringify([projectPath, agent.id]);
  const [autoLoadedTarget, setAutoLoadedTarget] = useState('');
  const [autoFailedTarget, setAutoFailedTarget] = useState('');
  const [autoReadAttempt, setAutoReadAttempt] = useState(0);
  const autoReadSeq = useRef(0);

  /** Starts a read of Auto routing. Only the latest one's answer counts; pass null when it failed. */
  const watchAutoRouting = () => {
    const request = ++autoReadSeq.current;
    return (config: DurableAgentConfig | null | undefined) => {
      if (request !== autoReadSeq.current) return;
      if (!config) {
        setAutoFailedTarget(configTarget);
        return;
      }
      setAutoRouting(normalizeDurableAgentAutoRouting(config.autoRouting));
      setLastAutoSwitch(config.lastAutoSwitch ?? null);
      setAutoLoadedTarget(configTarget);
      setAutoFailedTarget('');
    };
  };

  // The saved next-start choice (#2660). Main can clear it on a new model or CLI, so it's read back after those.
  const [contextWindow, setContextWindow] = useState<string | undefined>();
  const [contextWindowNotice, setContextWindowNotice] = useState<string | undefined>();
  const contextOptions = useContextWindowOptions(!!projectPath && !locked, projectPath, cli.id, savedModel);
  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    const fresh = saves.watch();
    readConfig(projectPath, agent.id).then((c) => {
      if (!alive || !fresh('contextWindow')) return;
      setContextWindow(c?.contextWindow);
      setContextWindowNotice(c?.contextWindowNotice);
    }).catch(() => {
      // telemetry-exempt: a failed read leaves the current context choice and notice unchanged.
    });
    return () => { alive = false; };
  }, [projectPath, agent.id, savedModel, cli.id, refreshKey]);
  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    let seq = 0;
    const read = () => {
      const request = ++seq;
      const fresh = saves.watch();
      const readAutoRouting = watchAutoRouting();
      void readConfig(projectPath, agent.id).then(config => {
        if (!alive || request !== seq) return;
        readAutoRouting(config);
        if (!config) return;
        if (fresh('access') && isAccessLevel(config.access)) setAccess(config.access);
        if (fresh('contextWindow')) {
          setContextWindow(config.contextWindow); setContextWindowNotice(config.contextWindowNotice);
        }
      }).catch(() => {
        // telemetry-exempt: the rows retain the last confirmed values; Auto routing says it couldn't read and locks.
        if (alive && request === seq) readAutoRouting(null);
      });
    };
    const off = window.clubhouse.managed?.onChanged?.(read);
    return () => { alive = false; off?.(); };
  }, [projectPath, agent.id]);

  // Split the saved agent model into dropdown selection + custom text box.
  // Deliberately gated on `modelsLoading` and re-run when the list
  // arrives, so a known id is never transiently latched as "Custom...".
  useEffect(() => {
    if (cli.modelsLoading) return;
    showModel(savedModel);
    // Intentionally keyed on the option list identity rather than isKnownModel,
    // which is re-created every render.
  }, [savedModel, cli.modelsLoading, cli.models]);

  // The persona an unmanaged agent that couldn't switch still names (#2901):
  // General › Setup says so beside the offer to switch.
  const [persona, setPersona] = useState('');

  // Chat / CLI runtime override ('' = provider default). Only offered
  // when Chat is on.
  const [viewOffered, setViewOffered] = useState(false);
  const [view, setView] = useState<AgentRuntimeMode | ''>('');
  const [viewLoadedTarget, setViewLoadedTarget] = useState('');
  const [viewLoadFailed, setViewLoadFailed] = useState(false);
  const [viewLoadAttempt, setViewLoadAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // Same gate as main: on unless the flag is saved off.
    window.clubhouse.app.getExperimentalSettings()
      .then((s) => { if (!cancelled) setViewOffered(isGraduatedFlagOn(s, 'chat')); })
      .catch(() => { /* flag stays off */ });
    return () => { cancelled = true; };
  }, []);

  // Load the persona and view from durable config
  useEffect(() => {
    if (!projectPath) return;
    let cancelled = false;
    const fresh = saves.watch();
    setViewLoadedTarget(''); setViewLoadFailed(false);
    (async () => {
      try {
        const config = await readConfig(projectPath, agent.id);
        if (cancelled) return;
        setPersona(config?.persona ?? '');
        if (fresh('runtimeMode')) setView(config?.runtimeMode ?? '');
        setViewLoadedTarget(configTarget);
      } catch {
        // telemetry-exempt: do not offer an unknown rollback value after a failed read.
        if (!cancelled) setViewLoadFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [projectPath, agent.id, viewLoadAttempt]);

  // Load the saved model, execution policy and Access
  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    const fresh = saves.watch();
    const readAutoRouting = watchAutoRouting();
    (async () => {
      try {
        const config = await readConfig(projectPath, agent.id);
        if (!alive) return;
        readAutoRouting(config);
        // Sync agent model from disk — disk is the source of truth. Classification
        // into known-vs-custom is left to the effect that waits on the model list.
        if (fresh('model')) setSavedModel(config?.model || 'default');
        if (fresh('executionPolicy')) setExecutionPolicy({ sandbox: config?.sandbox, approvalPolicy: config?.approvalPolicy });
        if (fresh('access')) setAccess(config?.access ?? accessFromLegacy(config?.freeAgentMode, 'auto'));
      } catch {
        // telemetry-exempt: the rows keep what they show and saving still validates in main;
        // Auto routing says it couldn't read and locks.
        if (alive) readAutoRouting(null);
      }
    })();
    return () => { alive = false; };
  }, [projectPath, agent.id, refreshKey, rereadKey, autoReadAttempt]);

  const viewReady = viewLoadedTarget === configTarget;
  const chooseView = (value: AgentRuntimeMode | '') => {
    if (isRunning || !viewReady) return;
    saves.save<AgentRuntimeMode | ''>('runtimeMode', {
      value,
      previous: view,
      show: () => setView(value),
      write: (mode) => writeConfig({ runtimeMode: mode === '' ? null : mode }),
      isSaved: (config, mode) => (config.runtimeMode ?? '') === mode,
      settle: (mode, { current }) => { if (current) setView(mode); },
    });
  };

  const chooseContextWindow = (value: string | null) => saveNextStartChoice('contextWindow', value, contextWindow ?? null, (choice, saved) => {
    setContextWindow(choice ?? undefined);
    if (saved) setContextWindowNotice(undefined);
  });

  const chooseAccess = (level: AccessLevel) => saveNextStartChoice('access', level, access, (choice, saved) => {
    setAccess(choice);
    if (saved) patchShownAgent(agent.id, { access: choice, freeAgentMode: isLegacyFreeAgent(choice) || undefined });
  });

  const changeExecutionPolicy = (patch: Pick<DurableConfigUpdates, 'sandbox' | 'approvalPolicy'>) => {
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

  const chooseModel = (value: string) => {
    setModelChoice(value);
    if (value === 'custom') {
      // Don't persist yet — wait for custom input
      setCustomModel('');
    } else {
      saveModel(value);
    }
  };

  const saveCustomModel = () => {
    const trimmed = customModel.trim();
    if (trimmed) saveModel(trimmed);
  };

  const saveAutoRouting = async (next: DurableAgentAutoRouting): Promise<void> => {
    const prev = autoRouting;
    setAutoRouting(next);
    try {
      await writeConfig({ autoRouting: next });
    } catch (err) {
      setAutoRouting(prev);
      throw err;
    }
  };

  // The levels offered are the runtime's when one is saved; with the provider default, either runtime's.
  const accessRuntime: AccessRuntime | undefined = viewOffered && view ? view : undefined;

  return {
    requestCliChange,
    cliChangeDialog,
    locked,
    savedModel,
    modelChoice,
    customModel,
    chooseModel,
    editCustomModel: setCustomModel,
    saveCustomModel,
    contextOptions,
    contextWindow,
    contextWindowNotice,
    chooseContextWindow,
    viewOffered,
    view,
    viewReady,
    viewLoadFailed,
    reloadView: () => setViewLoadAttempt((n) => n + 1),
    chooseView,
    access,
    accessRuntime,
    chooseAccess,
    executionPolicy,
    changeExecutionPolicy,
    autoRouting: autoLoadedTarget === configTarget ? autoRouting : null,
    lastAutoSwitch: autoLoadedTarget === configTarget ? lastAutoSwitch : null,
    autoRoutingRead: (autoFailedTarget === configTarget ? 'failed'
      : autoLoadedTarget === configTarget ? 'ok' : 'loading') as AutoRoutingReadState,
    reloadAutoRouting: () => setAutoReadAttempt((n) => n + 1),
    saveAutoRouting,
    persona,
    modelStatus: saves.status('model'),
    contextWindowStatus: saves.status('contextWindow'),
    viewStatus: saves.status('runtimeMode'),
    accessStatus: saves.status('access'),
    executionPolicyStatus: saves.status('executionPolicy'),
  };
}

export type RuntimeSettings = ReturnType<typeof useRuntimeSettings>;
