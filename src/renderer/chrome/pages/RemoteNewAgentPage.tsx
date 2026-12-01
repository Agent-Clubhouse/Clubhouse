import { reportChromeActionFailed } from '../telemetry';
import { useEffect, useRef, useState } from 'react';
import { AGENT_COLORS, generateDurableName } from '../../../shared/name-generator';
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
  projectId: string;
  isGitRepo: boolean;
  managed?: { templates?: Array<{ id: string; name: string }> };
  orchestrators?: Array<{ id: string; displayName: string; available: boolean; models?: Array<{ id: string; label: string }> }>;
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
  const [projectId, setProjectId] = useState(request.projectId ?? projects?.[0]?.id ?? '');
  const [kind, setKind] = useState<'durable' | 'managed' | 'quick'>(request.kind);
  const [name, setName] = useState(generateDurableName);
  const [color, setColor] = useState<string>(AGENT_COLORS[0].id);
  const [task, setTask] = useState('');
  const [orchestrator, setOrchestrator] = useState('');
  const [model, setModel] = useState('');
  const [useWorktree, setUseWorktree] = useState(true);
  const [templateId, setTemplateId] = useState('');
  const [options, setOptions] = useState<CreateOptions | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  useEffect(() => {
    const parsed = parseNamespacedId(projectId);
    setOptions(null);
    setOptionsError(null);
    setTemplateId('');
    if (!parsed || parsed.satelliteId !== satelliteId) return;
    let active = true;
    setLoadingOptions(true);
    remoteRead<CreateOptions>(satelliteId, 'create-options', parsed.agentId).then((value) => {
      if (!active) return;
      if (!value || value.projectId !== parsed.agentId || !Array.isArray(value.orchestrators)) throw new Error('The host did not return this project’s creation options.');
      setOptions(value);
      setUseWorktree(value.isGitRepo === true);
    }).catch((err) => {
      if (active) setOptionsError(err instanceof Error ? err.message : String(err));
    }).finally(() => { if (active) setLoadingOptions(false); });
    return () => { active = false; };
  }, [satelliteId, projectId, readAttempt]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const computer = satellite?.alias || 'another computer';
  const close = () => useChromeStore.getState().closeNewAgent();

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (running.current || loadingOptions || optionsError || !options) return;
    running.current = true;
    setBusy(true);
    setError(null);
    const stillOpen = () => mounted.current && useChromeStore.getState().newAgent === request;
    useChromeStore.getState().setNewAgentBusy(true, {
      projectIds: Object.values(useRemoteProjectStore.getState().satelliteProjects).flat().map((p) => p.id),
      agentIds: Object.keys(useRemoteProjectStore.getState().remoteAgents),
    });
    try {
      const parsed = parseNamespacedId(projectId);
      if (!parsed || parsed.satelliteId !== satelliteId || !projects?.some((p) => p.id === projectId)) {
        throw new Error('This project is no longer available on the selected computer. Reconnect and select a project.');
      }
      const command = kind === 'quick'
        ? { type: 'agent.spawn', projectId: parsed.agentId, prompt: task.trim() }
        : { type: 'agent.create', projectId: parsed.agentId, name: name.trim(), color,
          ...(kind === 'managed' ? { managed: true, ...(templateId ? { templateId } : { blank: true }) } : { useWorktree }) };
      const created = await remoteCommand<CreatedAgent>(satelliteId, {
        ...command,
        ...(orchestrator.trim() && { orchestrator: orchestrator.trim() }),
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
    <fieldset disabled={busy || loadingOptions}>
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
          : <Row label="Setup" htmlFor="remote-new-template"><select id="remote-new-template" className={selectClass} value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
            <option value="">Blank managed setup</option>{options?.managed?.templates?.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
          </select></Row>}
      </> : <Row label="Task" htmlFor="remote-new-task" top><textarea id="remote-new-task" className={`${inputClass} h-24 w-full`} value={task} onChange={(e) => setTask(e.target.value)} required /></Row>}
      <Row label="Provider" htmlFor="remote-new-provider" help="Host default uses this computer's default provider or the selected template's provider."><select id="remote-new-provider" className={selectClass} value={orchestrator} onChange={(e) => { setOrchestrator(e.target.value); setModel(''); }}><option value="">Host default</option>{options?.orchestrators?.map((provider) => <option key={provider.id} value={provider.id} disabled={!provider.available}>{provider.displayName}{provider.available ? '' : ' (unavailable)'}</option>)}</select></Row>
      <Row label="Model" htmlFor="remote-new-model"><input id="remote-new-model" className={inputClass} value={model} onChange={(e) => setModel(e.target.value)} placeholder="Host default" /></Row>
    </fieldset>
    {error && <p role="alert" className="text-sm text-ctp-error my-3">{error}</p>}
    <div className="flex justify-end gap-2 mt-4">
      <Button kind="quiet" type="button" onClick={close} disabled={busy}>Cancel</Button>
      <Button type="submit" disabled={busy || loadingOptions || !!optionsError || !options || !projects?.some((p) => p.id === projectId) || (kind === 'quick' ? !task.trim() : !name.trim())}>{busy ? 'Creating…' : kind === 'quick' ? 'Start quick agent' : 'Create agent'}</Button>
    </div>
  </form>;
}
