import type { ContextWindowOptions } from '../../../shared/context-window';
import { ContextWindowSelect, contextWindowHelp } from '../../features/agents/ContextWindowField';
import { reportChromeActionFailed } from '../telemetry';
import { useEffect, useRef, useState } from 'react';
import { AGENT_COLORS, generateDurableName } from '../../../shared/name-generator';
import { accessLabel, isAccessLevel, type AccessLevel } from '../../../shared/agent-access';
import { useUIStore } from '../../stores/uiStore';
import type { AgentStatus } from '../../../shared/types';
import { Button } from '../../components/Button';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { namespacedAgentId, parseNamespacedId, useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useToastStore } from '../../stores/toastStore';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { retainNewAgentResult, settleNewAgent, useChromeStore, type NewAgentRequest } from '../chromeStore';
import { openCreatedAgent } from '../startPage';
import { inputClass, Row, selectClass } from './newAgentUi';

interface CreateOptions {
  version?: 1; epoch?: string; quickSpawn?: { contractVersion?: number };
  defaults?: { orchestrator?: string; access?: AccessLevel };
  projectId: string;
  isGitRepo: boolean;
  managed?: { templates?: Array<{ id: string; name: string; orchestrator?: string; model?: string; contextWindow?: string | null }> };
  orchestrators?: Array<{ id: string; displayName: string; available: boolean; accessLevels?: AccessLevel[]; models?: Array<{ id: string; label: string; contextWindow?: ContextWindowOptions }> }>;
}

interface CreatedAgent {
  agentId: string;
  projectId?: string;
  name?: string;
  state?: string;
  branch?: string | null;
  worktreePath?: string | null;
}

/** The existing host creation commands, with no reads or writes to local project paths. */
export function RemoteNewAgentPage({ request, satelliteId }: { request: NewAgentRequest; satelliteId: string }) {
  const projects = useRemoteProjectStore((s) => s.satelliteProjects[satelliteId]);
  const satellite = useAnnexClientStore((s) => s.satellites.find((sat) => sat.id === satelliteId));
  const activeHostId = useUIStore(s => s.activeHostId);
  const remoteAgents = useRemoteProjectStore(s => s.remoteAgents);
  const [projectId, setProjectId] = useState(request.projectId ?? projects?.[0]?.id ?? '');
  const [kind, setKind] = useState<'durable' | 'managed' | 'quick'>(request.kind);
  const [name, setName] = useState(generateDurableName);
  const [color, setColor] = useState<string>(AGENT_COLORS[0].id);
  const [task, setTask] = useState('');
  const [orchestrator, setOrchestrator] = useState('');
  const [model, setModel] = useState('');
  const [contextWindow, setContextWindow] = useState<string | null | undefined>(undefined);
  const [parentAgentId, setParentAgentId] = useState('');
  const [access, setAccess] = useState<AccessLevel | ''>('');
  const reviewed = useRef<{ key: string; epoch?: string; parent?: string } | null>(null);
  const [useWorktree, setUseWorktree] = useState(true);
  const [templateId, setTemplateId] = useState('');
  const [options, setOptions] = useState<CreateOptions | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [optionsKey, setOptionsKey] = useState('');
  const scope = JSON.stringify([satelliteId, projectId, activeHostId, satellite?.state, satellite?.connectionGeneration, satellite?.needsPairing]);
  const selectedOptions = optionsKey === scope ? options : null;
  const quickSupported = selectedOptions?.quickSpawn?.contractVersion === 2 && selectedOptions.version === 1
    && typeof selectedOptions.epoch === 'string' && selectedOptions.epoch.length > 0 && selectedOptions.epoch.length <= 128 && !/[\s]/.test(selectedOptions.epoch) && !Array.from(selectedOptions.epoch).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
  const parent = parentAgentId ? remoteAgents[parentAgentId] : undefined;
  const parentSignature = parent ? JSON.stringify([parent.id, parent.projectId, parent.worktreePath, parent.orchestrator]) : undefined;
  const retiredChoice = !!reviewed.current && (reviewed.current.key !== scope || !quickSupported
    || reviewed.current.epoch !== selectedOptions?.epoch || reviewed.current.parent !== parentSignature);
  const parents = Object.values(remoteAgents).filter(agent => agent.kind === 'durable' && agent.projectId === projectId
    && parseNamespacedId(agent.id)?.satelliteId === satelliteId);
  const template = kind === 'managed' ? selectedOptions?.managed?.templates?.find(t => t.id === templateId) : undefined;
  const effectiveProvider = parent?.orchestrator || orchestrator || template?.orchestrator || selectedOptions?.defaults?.orchestrator;
  const effectiveModel = model || template?.model || 'default';
  const contextOptions = selectedOptions?.orchestrators?.find(p => p.id === effectiveProvider)?.models?.find(m => m.id === effectiveModel)?.contextWindow
    ?? { configurable: false as const, state: 'unavailable' as const, label: 'Context', reason: 'Context choices are unavailable for this exact host CLI/model. Reload options or use the CLI default.' };
  const desiredContext = contextWindow === undefined ? template?.contextWindow : contextWindow;
  const accessChoices: readonly AccessLevel[] = selectedOptions?.orchestrators?.find(provider => provider.id === effectiveProvider)?.accessLevels?.filter(isAccessLevel) ?? ['ask'];
  const quickUnavailable = kind === 'quick' && (retiredChoice || !!selectedOptions?.quickSpawn && !quickSupported || !!access && !accessChoices.includes(access));
  const reviewQuick = (nextParent: string, nextAccess: AccessLevel | '') => {
    if (!quickSupported) return;
    const selected = nextParent ? remoteAgents[nextParent] : undefined;
    reviewed.current = { key: scope, epoch: selectedOptions?.epoch,
      parent: selected ? JSON.stringify([selected.id, selected.projectId, selected.worktreePath, selected.orchestrator]) : undefined };
    setParentAgentId(nextParent); setAccess(nextAccess);
  };
  useEffect(() => {
    const parsed = parseNamespacedId(projectId);
    setOptions(null);
    setOptionsKey('');
    setOptionsError(null);
    setTemplateId('');
    setContextWindow(undefined);
    if (!parsed || parsed.satelliteId !== satelliteId || activeHostId !== satelliteId || satellite?.state !== 'connected' || satellite.needsPairing) { setLoadingOptions(false); return; }
    let active = true;
    setLoadingOptions(true);
    remoteRead<CreateOptions>(satelliteId, 'create-options', parsed.agentId).then((value) => {
      if (!active) return;
      if (!value || value.projectId !== parsed.agentId || !Array.isArray(value.orchestrators)) throw new Error('The host did not return this project’s creation options.');
      setOptions(value);
      setOptionsKey(scope);
      setUseWorktree(value.isGitRepo === true);
    }).catch((err) => {
      if (active) setOptionsError(err instanceof Error ? err.message : String(err));
    }).finally(() => { if (active) setLoadingOptions(false); });
    return () => { active = false; };
  }, [satelliteId, projectId, scope, readAttempt]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const computer = satellite?.alias || 'another computer';
  const close = () => useChromeStore.getState().closeNewAgent();

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const liveSatellite = useAnnexClientStore.getState().satellites.find(satellite => satellite.id === satelliteId);
    const liveScope = JSON.stringify([satelliteId, projectId, useUIStore.getState().activeHostId, liveSatellite?.state, liveSatellite?.connectionGeneration, liveSatellite?.needsPairing]);
    if (running.current || loadingOptions || optionsError || !selectedOptions) return;
    if (liveScope !== scope || useUIStore.getState().activeHostId !== satelliteId || quickUnavailable
      || kind === 'quick' && reviewed.current && !quickSupported) { setError('The selected host or quick-start choices changed. Review them again before starting.'); return; }
    running.current = true;
    setBusy(true);
    setError(null);
    const stillOpen = () => mounted.current && useChromeStore.getState().newAgent === request && useUIStore.getState().activeHostId === satelliteId;
    useChromeStore.getState().setNewAgentBusy(true, {
      projectIds: Object.values(useRemoteProjectStore.getState().satelliteProjects).flat().map((p) => p.id),
      agentIds: Object.keys(useRemoteProjectStore.getState().remoteAgents),
    });
    try {
      const parsed = parseNamespacedId(projectId);
      if (!parsed || parsed.satelliteId !== satelliteId || !projects?.some((p) => p.id === projectId)) {
        throw new Error('This project is no longer available on the selected computer. Reconnect and select a project.');
      }
      const selectedParent = parentAgentId ? useRemoteProjectStore.getState().remoteAgents[parentAgentId] : undefined;
      const parentAddress = parentAgentId ? parseNamespacedId(parentAgentId) : null;
      if (kind === 'quick' && parentAgentId && (!selectedParent || selectedParent.kind !== 'durable' || selectedParent.projectId !== projectId || parentAddress?.satelliteId !== satelliteId
        || JSON.stringify([selectedParent.id, selectedParent.projectId, selectedParent.worktreePath, selectedParent.orchestrator]) !== reviewed.current?.parent)) throw new Error('The selected parent is no longer available. Review the working directory again.');
      const command = kind === 'quick'
        ? { type: 'agent.spawn', projectId: parsed.agentId, prompt: task.trim(),
          ...(quickSupported && { contractVersion: 2, epoch: selectedOptions.epoch, ...(access && { access }), ...(parentAddress && { parentAgentId: parentAddress.agentId }) }) }
        : { type: 'agent.create', projectId: parsed.agentId, name: name.trim(), color,
          ...(kind === 'managed' ? { managed: true, ...(contextWindow !== undefined && { contextWindow }), ...(templateId ? { templateId } : { blank: true }) } : { useWorktree }) };
      const created = await remoteCommand<CreatedAgent>(satelliteId, {
        ...command,
        ...(orchestrator.trim() && !(kind === 'quick' && parentAgentId) && { orchestrator: orchestrator.trim() }),
        ...(model.trim() && { model: model.trim() }),
      });
      if (!created || typeof created.agentId !== 'string' || !created.agentId) {
        throw new Error('The host did not identify the created agent. Check its agent list before retrying.');
      }
      const agentId = namespacedAgentId(satelliteId, created.agentId);
      const status: AgentStatus = created.state === 'creating' ? 'creating' : created.state === 'starting' ? 'spawning' : kind === 'quick' ? (created.state === 'sleeping' ? 'sleeping' : 'running') : 'sleeping';
      useRemoteProjectStore.getState().upsertRemoteAgent(satelliteId, {
        id: created.agentId, projectId: parsed.agentId, name: created.name || name.trim(),
        kind: kind === 'quick' ? 'quick' : 'durable', status, color,
        ...(created.branch && { branch: created.branch }),
        ...(created.worktreePath && { worktreePath: created.worktreePath }),
      });
      if (stillOpen()) {
        retainNewAgentResult(request, agentId);
        useChromeStore.getState().closeNewAgent(agentId);
        if (!request.stayInView) openCreatedAgent(projectId, agentId);
      } else {
        settleNewAgent(request, agentId);
        useToastStore.getState().addToast(`Created ${created.name || name.trim()} on ${computer}.`, 'info');
      }
    } catch (err) {
      reportChromeActionFailed('agent_create', err);
      const message = err instanceof Error ? err.message : String(err);
      if (stillOpen()) setError(message);
      else {
        settleNewAgent(request, null);
        useToastStore.getState().addToast(`Could not create the agent on ${computer}: ${message}`, 'error');
      }
    } finally {
      running.current = false;
      if (stillOpen()) {
        setBusy(false);
        useChromeStore.getState().setNewAgentBusy(false);
      }
    }
  };

  return <form onSubmit={submit} className="p-6 max-w-2xl" data-testid="remote-new-agent-page">
    <h1 className="text-lg font-semibold text-ctp-text">New agent</h1>
    <p className="text-sm text-ctp-subtext0 mb-4">On {computer}</p>
    {!projects?.length && <p role="alert">No projects are available on this computer. Reconnect or open a project there.</p>}
    {optionsError && <div role="alert" className="text-sm text-ctp-error my-3">Could not load creation options: {optionsError} <Button type="button" onClick={() => setReadAttempt((v) => v + 1)}>Retry</Button></div>}
    {quickUnavailable && <p role="alert">The quick-start choices or host changed. <Button type="button" onClick={() => { reviewed.current = null; setParentAgentId(''); setAccess(''); setReadAttempt(attempt => attempt + 1); }}>Review quick options again</Button></p>}
    <fieldset disabled={busy || loadingOptions || !selectedOptions}>
      <Row label="Project" htmlFor="remote-new-project"><select id="remote-new-project" className={selectClass} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
        <option value="">Choose a project</option>
        {projects?.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></Row>
      <Row label="Kind" htmlFor="remote-new-kind"><select id="remote-new-kind" className={selectClass} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
        <option value="durable">Durable</option><option value="managed">Clubhouse managed</option><option value="quick">Quick</option>
      </select></Row>
      {kind !== 'quick' ? <>
        <Row label="Name" htmlFor="remote-new-name"><input id="remote-new-name" className={inputClass} value={name} onChange={(e) => setName(e.target.value)} required /></Row>
        <Row label="Color" htmlFor="remote-new-color"><select id="remote-new-color" className={selectClass} value={color} onChange={(e) => setColor(e.target.value)}>{AGENT_COLORS.map((c) => <option key={c.id} value={c.id}>{c.id}</option>)}</select></Row>
        {kind === 'durable' ? <Row label="Worktree"><label><input type="checkbox" checked={useWorktree} onChange={(e) => setUseWorktree(e.target.checked)} /> Create a worktree</label></Row>
          : <Row label="Setup" htmlFor="remote-new-template"><select id="remote-new-template" className={selectClass} value={templateId} onChange={(e) => { setTemplateId(e.target.value); setContextWindow(undefined); }}>
            <option value="">Blank managed setup</option>{options?.managed?.templates?.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
          </select></Row>}
      </> : <Row label="Task" htmlFor="remote-new-task" top><textarea id="remote-new-task" className={`${inputClass} h-24 w-full`} value={task} onChange={(e) => setTask(e.target.value)} required /></Row>}
      {kind === 'quick' && quickSupported && <>
        <Row label="Runs in" htmlFor="remote-quick-parent"><select id="remote-quick-parent" className={selectClass} value={parentAgentId} onChange={event => { reviewQuick(event.target.value, access); setModel(''); }}>
          <option value="">Project root</option>{parents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}’s worktree</option>)}
        </select></Row>
        <Row label="Access" htmlFor="remote-quick-access"><select id="remote-quick-access" className={selectClass} value={access} onChange={event => reviewQuick(parentAgentId, event.target.value as AccessLevel | '')}>
          <option value="">{parentAgentId ? 'Parent quick defaults, then host default' : 'Host default'}</option>{accessChoices.map(level => <option key={level} value={level}>{accessLabel(level)}</option>)}
        </select></Row>
        <Button type="button" kind="quiet" onClick={() => setReadAttempt(attempt => attempt + 1)}>Reload host options</Button>
      </>}
      <Row label="Provider" htmlFor="remote-new-provider" help="Host default uses this computer's default provider or the selected template's provider."><select id="remote-new-provider" className={selectClass} disabled={kind === 'quick' && !!parentAgentId} value={kind === 'quick' && parentAgentId ? parent?.orchestrator || '' : orchestrator} onChange={(e) => { setOrchestrator(e.target.value); setModel(kind === 'managed' ? 'default' : ''); setContextWindow(null); }}><option value="">Host default</option>{options?.orchestrators?.map((provider) => <option key={provider.id} value={provider.id} disabled={!provider.available}>{provider.displayName}{provider.available ? '' : ' (unavailable)'}</option>)}</select></Row>
      <Row label="Model" htmlFor="remote-new-model"><input id="remote-new-model" className={inputClass} value={model} onChange={(e) => { setModel(e.target.value); setContextWindow(null); }} placeholder="Host default" /></Row>
      {kind === 'managed' && <Row label="Context" htmlFor="remote-new-context" help={contextWindowHelp(contextOptions)}>
        <ContextWindowSelect id="remote-new-context" options={contextOptions} value={desiredContext ?? undefined} className={selectClass} onChange={setContextWindow} />
        {desiredContext && contextOptions.configurable === false && <Button type="button" kind="quiet" onClick={() => setContextWindow(null)}>Use CLI default</Button>}
        <p className="text-xs text-ctp-overlay1">Saved for the first start; provider activation is not confirmed here.</p>
      </Row>}
    </fieldset>
    {error && <p role="alert" className="text-sm text-ctp-error my-3">{error}</p>}
    <div className="flex justify-end gap-2 mt-4">
      <Button kind="quiet" type="button" onClick={close} disabled={busy}>Cancel</Button>
      <Button type="submit" disabled={busy || loadingOptions || !!optionsError || !selectedOptions || quickUnavailable || activeHostId !== satelliteId || !projects?.some((p) => p.id === projectId) || (kind === 'quick' ? !task.trim() : !name.trim())}>{busy ? 'Creating…' : kind === 'quick' ? 'Start quick agent' : 'Create agent'}</Button>
    </div>
  </form>;
}
