import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  GROUP_CREATE_REQUEST_MISSING_MESSAGE,
  type AutoJoinPreview, type GroupProject, type GroupProjectCreateHost, type GroupProjectCreateOptions, type GroupProjectScope, type RemoteCreateOutcome,
} from '../../../shared/group-project-types';
import { Button } from '../../components/Button';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { SettingsBlock, SettingsSection, settingsError, settingsHelp, settingsInput, settingsLabel } from '../settings/SettingsLayout';
import { GroupProjectScopeFields, useScopeOptions } from '../settings/GroupProjectScopeFields';
import { groupProjectLabel } from '../../../shared/group-project-labels';
import { onSatelliteSnapshot } from '../../stores/annexClientStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useNetworkSidebarStore } from '../../chrome/sidebar/networkSidebarStore';
import { resolveCreatePreview } from './createPreview';
import { CoverageSummary } from './CoverageSummary';

/** Notifications within this window share one preview read. */
const PREVIEW_REFRESH_MS = 100;

export function CreateGroupProjectForm({ defaultScope = { level: 'app', reach: 'local' }, onCreated, onCancel, satelliteId = null }: {
  /** The scope the form starts on: the project view supplies its project, the hub the whole app. */
  defaultScope?: GroupProjectScope;
  onCreated?: (project: GroupProject) => void;
  onCancel?: () => void;
  /**
   * When set, routes `createHosts` and `createOnHost` through the paired desktop
   * controller IPC. `previewAutoJoin` and local `create()` (when `host === null`)
   * still run locally because no remote helpers exist for those channels yet.
   */
  satelliteId?: string | null;
}) {
  const create = useGroupProjectStore((s) => s.create);
  const createOnHost = useGroupProjectStore((s) => s.createOnHost);
  const projects = useProjectStore((s) => s.projects);
  const links = useNetworkSidebarStore((s) => s.links);
  const [autoJoin, setAutoJoin] = useState(true);
  const [includeLinkedComputers, setIncludeLinkedComputers] = useState(true);
  const [excluded, setExcluded] = useState<string[]>([]);
  const scopeOptions = useScopeOptions();
  // From the directory, a new group project covers the app on this computer unless the person picks otherwise (#3355).
  const [scope, setScope] = useState<GroupProjectScope>(defaultScope);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState(false);
  const [rawPreview, setPreview] = useState<AutoJoinPreview | null>(null);
  const satelliteProjects = useRemoteProjectStore((s) => s.satelliteProjects);
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  const resolved = useMemo(() => rawPreview
    ? resolveCreatePreview(rawPreview, projects, Object.values(satelliteProjects).flat(), remoteAgents)
    : null, [rawPreview, projects, satelliteProjects, remoteAgents]);
  const preview = resolved?.preview;
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const pending = useRef(false);
  const previewVersion = useRef(0);
  // #3547: where it's created. Null is this computer, the default.
  const [host, setHost] = useState<string | null>(null);
  const [hosts, setHosts] = useState<GroupProjectCreateHost[] | null>(null);
  const [hostsError, setHostsError] = useState<string | null>(null);
  /** The last answer from another computer; its request id is what Retry sends again. */
  const [remote, setRemote] = useState<RemoteCreateOutcome | null>(null);
  /** While waiting: the last check couldn't reach the host. The request stands and may still be approved. */
  const [pollProblem, setPollProblem] = useState<string | null>(null);
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  /** #5094: a send that may have been applied. No new request is made until it's checked or given up. */
  const [unknown, setUnknown] = useState<UnknownOutcome | null>(null);
  const unknownRef = useRef(unknown);
  unknownRef.current = unknown;
  const remoteDraft = useRef<{ host: string; hostName: string; name: string; options: GroupProjectCreateOptions } | null>(null);
  const satelliteRef = useRef(satelliteId);
  satelliteRef.current = satelliteId;
  const targetGen = useRef(0);
  const hostsGen = useRef(0);
  const activeRequestId = useRef(0);
  const network = scope.reach === 'network';

  useEffect(() => {
    targetGen.current++;
    hostsGen.current++;
    activeRequestId.current++;
    pending.current = false;
    remoteRef.current = null;
    unknownRef.current = null;
    remoteDraft.current = null;
    setCreating(false);
    setHost(null);
    setHosts(null);
    setHostsError(null);
    setRemote(null);
    setUnknown(null);
    setPollProblem(null);
    setError(null);
    setCreated(false);
  }, [satelliteId]);

  const loadHosts = useCallback(async () => {
    const gen = targetGen.current;
    const sat = satelliteId;
    const request = ++hostsGen.current;
    setHostsError(null);
    try {
      const result = sat
        ? await window.clubhouse.annexClient.gpCreateHosts(sat)
        : await window.clubhouse.groupProject.createHosts();
      if (targetGen.current !== gen || satelliteRef.current !== sat || hostsGen.current !== request) return;
      setHosts(result);
    } catch (err) {
      // telemetry-exempt: shown beside the host choice with Check again
      if (targetGen.current !== gen || satelliteRef.current !== sat || hostsGen.current !== request) return;
      setHosts(null);
      setHostsError(ipcErrorMessage(err));
    }
  }, [satelliteId]);
  useEffect(() => { if (network) void loadHosts(); }, [network, loadHosts]);

  /** A changed draft is a new request: the old id is dropped unless it is still waiting. */
  const draftChanged = () => {
    setCreated(false);
    if (remote?.status === 'waiting') return;
    setRemote(null);
    remoteDraft.current = null;
  };

  const loadPreview = useCallback(async () => {
    const version = ++previewVersion.current;
    setPreviewLoading(true);
    try {
      const result = await window.clubhouse.groupProject.previewAutoJoin(scope, { autoJoin, includeLinkedComputers });
      if (version !== previewVersion.current) return;
      setPreview(result);
      setPreviewError(null);
    } catch (err) {
      // telemetry-exempt: an incomplete preview is shown before creation.
      if (version !== previewVersion.current) return;
      setPreview(null);
      setPreviewError(ipcErrorMessage(err));
    } finally { if (version === previewVersion.current) setPreviewLoading(false); }
  }, [scope, autoJoin, includeLinkedComputers]);
  useEffect(() => {
    void loadPreview();
    // One snapshot announces itself several ways (computers, snapshot, and a
    // membership change per existing group): read the preview once per burst.
    let refresh: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (refresh) return;
      refresh = setTimeout(() => { refresh = null; void loadPreview(); }, PREVIEW_REFRESH_MS);
    };
    const offProject = window.clubhouse.project.onChanged(schedule);
    const offAgents = window.clubhouse.agent.onConfigsChanged(schedule);
    const offSnapshot = onSatelliteSnapshot(schedule);
    const offComputers = window.clubhouse.annexClient.onSatellitesChanged(schedule);
    const offMembership = window.clubhouse.groupProject.onMembershipChanged(schedule);
    return () => { if (refresh) clearTimeout(refresh); previewVersion.current++; offProject(); offAgents(); offMembership(); offSnapshot(); offComputers(); };
  }, [loadPreview, links]);

  /** Send to another computer: a new request, or `retryOf` again exactly as saved. */
  const sendRemote = useCallback(async (retryOf?: string) => {
    const draft = remoteDraft.current;
    if (!draft || pending.current) return;
    const gen = targetGen.current;
    const sat = satelliteId;
    const reqId = ++activeRequestId.current;
    const isStale = () => targetGen.current !== gen || satelliteRef.current !== sat;
    pending.current = true;
    setCreating(true);
    setError(null);
    try {
      const outcome = sat
        ? (retryOf !== undefined
            ? await window.clubhouse.annexClient.gpCreateOnHost(sat, draft.host, draft.name, draft.options, retryOf)
            : await window.clubhouse.annexClient.gpCreateOnHost(sat, draft.host, draft.name, draft.options))
        : await createOnHost(draft.host, draft.name, draft.options, retryOf);
      if (isStale()) return;
      // A failed check while approval waits changes nothing: the request may still be approved there.
      if (remoteRef.current?.status === 'waiting' && (outcome.status === 'unreachable' || outcome.status === 'busy')) {
        setPollProblem(outcome.reason);
        return;
      }
      setPollProblem(null);
      // Nor does a check that didn't reach an answer about an unknown outcome.
      const unsettled = unknownRef.current;
      if (unsettled && (outcome.status === 'unreachable' || outcome.status === 'busy' || outcome.status === 'unsupported')) {
        setUnknown({ ...unsettled, checkProblem: outcome.reason });
        return;
      }
      if (outcome.status !== 'created' && outcome.status !== 'waiting' && outcome.maybeCreated) {
        setRemote(null);
        setUnknown({ requestId: outcome.requestId, hostName: outcome.hostName || draft.hostName, reason: outcome.reason });
        return;
      }
      setUnknown(null);
      setRemote(outcome);
      if (outcome.status === 'created') {
        remoteDraft.current = null;
        setName('');
        setCreated(true);
        if (outcome.project) onCreated?.(outcome.project);
      }
    } catch (err) {
      // telemetry-exempt: shown in the form, as a failed check, an unknown outcome or "Not created."; a rejection here can follow a creation, and the draft lasts only while the form is mounted
      if (isStale()) return;
      const message = ipcErrorMessage(err);
      if (retryOf !== undefined && (message.includes(GROUP_CREATE_REQUEST_MISSING_MESSAGE) || message.includes('request_not_found'))) {
        // Asking again can never answer: stop, including the approval poll.
        setRemote(null);
        setPollProblem(null);
        setUnknown({ hostName: draft.hostName, reason: '', gone: true });
      } else if (remoteRef.current?.status === 'waiting') {
        setPollProblem(message);
      } else if (unknownRef.current) {
        setUnknown({ ...unknownRef.current, checkProblem: message });
      } else if (sat && !refusedBeforeSending(message)) {
        // The paired desktop may have passed it on, and its request id never got here.
        setUnknown({ requestId: retryOf, hostName: draft.hostName, reason: message });
      } else {
        // On this computer a new request throws only before it's sent.
        setError(`Not created. ${message}`);
      }
    } finally {
      if (activeRequestId.current === reqId) {
        pending.current = false;
        setCreating(false);
      }
    }
  }, [createOnHost, onCreated, satelliteId]);

  // While approval waits on the host, ask again now and then with the same request id.
  const waitingId = remote?.status === 'waiting' ? remote.requestId : null;
  useEffect(() => {
    if (!waitingId || !remoteDraft.current) return;
    const gen = targetGen.current;
    const sat = satelliteId;
    const timer = setInterval(() => {
      if (targetGen.current !== gen || satelliteRef.current !== sat) return;
      void sendRemote(waitingId);
    }, APPROVAL_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingId, sendRemote, satelliteId]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // A new request while the last one may still be applied could make a second group project.
    if (pending.current || unknownRef.current || remoteRef.current?.status === 'waiting') return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Not created. Enter a group project name.');
      return;
    }
    const options: GroupProjectCreateOptions = { scope, membership: {
      autoJoin: scope.level === 'project' && autoJoin,
      includeLinkedComputers: scope.level === 'project' && scope.reach === 'network' && includeLinkedComputers,
      excluded,
    } };
    if (network && host) {
      setCreated(false);
      remoteDraft.current = { host, hostName: hosts?.find((h) => h.machine === host)?.name ?? 'That computer', name: trimmed, options };
      setRemote(null);
      await sendRemote();
      return;
    }
    const gen = targetGen.current;
    const sat = satelliteId;
    const reqId = ++activeRequestId.current;
    const isStale = () => targetGen.current !== gen || satelliteRef.current !== sat;
    pending.current = true;
    setCreating(true);
    setError(null);
    setCreated(false);
    const known = new Set(useGroupProjectStore.getState().projects.map((p) => p.id));
    const startedAt = Date.now();
    try {
      const project = await create(trimmed, options);
      if (isStale()) return;
      setName('');
      setCreated(true);
      onCreated?.(project);
    } catch (err) {
      // telemetry-exempt: shown inline after re-reading the list, since the group project may exist; the draft lasts only while the form is mounted
      if (isStale()) return;
      const message = ipcErrorMessage(err);
      // Setup runs after the group project is saved, so a failure doesn't say it wasn't made.
      await useGroupProjectStore.getState().loadProjects();
      if (isStale()) return;
      const { projects: listed, loadError } = useGroupProjectStore.getState();
      if (loadError) {
        setError(`Outcome unknown. The group project list couldn't be read, so look for ${trimmed} there before creating it again. ${message}`);
      } else if (listed.some((p) => !known.has(p.id) && p.name === trimmed && Date.parse(p.createdAt) >= startedAt)) {
        setName('');
        setError(`${trimmed} was created, but setting it up didn't finish. ${message}`);
      } else {
        setError(`Not created. ${message}`);
      }
    } finally {
      if (activeRequestId.current === reqId) {
        pending.current = false;
        setCreating(false);
      }
    }
  };

  const hostName = remote?.hostName || hosts?.find((h) => h.machine === host)?.name || 'that computer';
  const waiting = remote?.status === 'waiting';
  const locked = creating || waiting || !!unknown;
  const startOver = () => { setUnknown(null); setRemote(null); setPollProblem(null); setError(null); remoteDraft.current = null; };

  return (
    <SettingsSection title="Create a group project">
      <SettingsBlock>
        <p className={`${settingsHelp} mb-3`}>
          App-wide group projects start with no members. Project groups can keep adding agents from their project, now and later. Helpers and quick agents join only when added.
        </p>
        {previewLoading && <p className={settingsHelp}>Loading agents who will join...</p>}
        {previewError && <div className="flex flex-col items-start gap-2"><p role="alert" className={settingsError}>Could not preview members: {previewError}</p><Button onClick={() => void loadPreview()}>Retry preview</Button></div>}
        {preview && <div className={`${settingsHelp} mb-3`}>
          <CoverageSummary coverage={preview.coverage} remoteHost={network && host !== null} />
          <p>{preview.wouldJoin.filter((agent) => !excluded.includes(agent.agentId)).length} {preview.wouldJoin.filter((agent) => !excluded.includes(agent.agentId)).length === 1 ? 'agent will' : 'agents will'} join now.</p>
          {preview.wouldJoin.length > 0 && <div className="flex gap-2">
            <Button disabled={locked || preview.wouldJoin.every((agent) => !excluded.includes(agent.agentId))}
              onClick={() => setExcluded((current) => current.filter((id) => !preview.wouldJoin.some((agent) => agent.agentId === id)))}>Include all</Button>
            <Button disabled={locked || preview.wouldJoin.every((agent) => excluded.includes(agent.agentId))}
              onClick={() => setExcluded((current) => [...new Set([...current, ...preview.wouldJoin.map((agent) => agent.agentId)])])}>Exclude all</Button>
          </div>}
          {preview.wouldJoin.length > 0 && <ul aria-label="Agents who will join" className="list-disc pl-5">
            {preview.wouldJoin.map((agent) => <li key={agent.agentId}><label className="flex items-center gap-2"><input type="checkbox" checked={!excluded.includes(agent.agentId)} disabled={locked}
              onChange={(event) => setExcluded((current) => event.target.checked ? current.filter((id) => id !== agent.agentId) : [...current, agent.agentId])} />
              {agent.name}{agent.projectName ? ` (${agent.projectName})` : ''}</label></li>)}
          </ul>}
          {preview.unreadableProjects.length > 0 && <div>
            <p>Some agents cannot be confirmed right now. The preview may be incomplete.</p>
            <ul aria-label="Projects with unconfirmed agents" className="list-disc pl-5">
              {preview.unreadableProjects.map((project) => <li key={project.projectId}>{project.name}: {project.reason ?? 'The agent list has not synced yet.'}</li>)}
            </ul>
          </div>}
          {preview.lastSeen.length > 0 && <div>
            <p>Previously synced agents (not counted as joining now)</p>
            <ul aria-label="Last seen agents" className="list-disc pl-5">
              {preview.lastSeen.map((agent) => <li key={agent.agentId}>{agent.name}{agent.projectName ? ` (${agent.projectName})` : ''}. Last seen on {agent.machineName}; can't confirm right now.</li>)}
            </ul>
          </div>}
        </div>}
        <form onSubmit={submit} className="flex flex-col items-start gap-2">
          <label htmlFor="new-group-project-name" className={settingsLabel}>New group project name</label>
          <input
            id="new-group-project-name"
            className={`${settingsInput} w-full min-w-0`}
            value={name}
            disabled={locked}
            onChange={(event) => { setName(event.target.value); draftChanged(); }}
          />
          <GroupProjectScopeFields
            idPrefix="new-group-project-scope"
            value={scope}
            onChange={(next) => { setPreview(null); setPreviewLoading(true); setScope(next); setExcluded([]); draftChanged(); if (next.reach !== 'network') setHost(null); }}
            options={scopeOptions}
            projectLabels={resolved?.projectLabels}
            disabled={locked}
          />
          {scope.level === 'project' && <fieldset disabled={locked} className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-xs text-ctp-text"><input type="checkbox" checked={autoJoin} onChange={(event) => setAutoJoin(event.target.checked)} />
              Start with every agent in {resolved?.projectLabels.get(scope.projectId) ?? groupProjectLabel(projects.find((p) => p.id === scope.projectId)?.displayName, projects.find((p) => p.id === scope.projectId)?.name, 'this project')}
            </label>
            <p className={settingsHelp}>Also adds agents that join the project later. Unchecked agents stay excluded.</p>
            {scope.reach === 'network' && <label className="flex items-center gap-2 text-xs text-ctp-text"><input type="checkbox" checked={includeLinkedComputers} disabled={!autoJoin} onChange={(event) => setIncludeLinkedComputers(event.target.checked)} />Include linked computers</label>}
          </fieldset>}
          {network && <HostChoice hosts={hosts} error={hostsError} value={host} disabled={locked}
            onChange={(next) => { setHost(next); draftChanged(); }} onReload={() => void loadHosts()} />}
          <div className="flex items-center gap-2">
            <Button type="submit" kind="primary" disabled={locked || previewLoading || !!previewError}>
              {creating && !waiting ? 'Creating...' : network && host ? `Create on ${hosts?.find((h) => h.machine === host)?.name ?? 'that computer'}` : 'Create group project'}
            </Button>
            {onCancel && <Button onClick={onCancel} disabled={creating}>Close</Button>}
          </div>
          {error && <p role="alert" className={settingsError}>{error}</p>}
          {remote && <RemoteStatus outcome={remote} hostName={hostName} busy={creating} pollProblem={pollProblem}
            onRetry={() => void sendRemote(remote.requestId)}
            onHere={() => { setHost(null); setRemote(null); setPollProblem(null); remoteDraft.current = null; }}
            onStartOver={() => { setRemote(null); setPollProblem(null); remoteDraft.current = null; }} />}
          {unknown && <UnknownStatus outcome={unknown} busy={creating}
            onCheck={() => void sendRemote(unknown.requestId)} onStartOver={startOver} />}
          {created&& <p role="status" className={settingsHelp}>{remote?.status === 'created' ? `Created on ${hostName}.` : 'Created.'} Open it from the list.</p>}
        </form>
      </SettingsBlock>
    </SettingsSection>
  );
}

/** How often a waiting create asks its host again. */
const APPROVAL_POLL_MS = 15_000;

/** #5094: what's known about a send that may have been applied. */
interface UnknownOutcome {
  /** What "Check again" sends. Absent when this form never learned it. */
  requestId?: string;
  hostName: string;
  reason: string;
  /** The saved request no longer exists, so it can never be checked. */
  gone?: true;
  /** The last check didn't settle it. */
  checkProblem?: string;
}

/** A paired desktop's 4xx refusal means it didn't act, unless it says the write may have happened. */
function refusedBeforeSending(message: string): boolean {
  return /^HTTP 4\d\d/.test(message) && !message.includes('group_write_outcome_unknown');
}

/** An outcome nobody here knows: check the same request, or give it up on purpose. */
function UnknownStatus({ outcome, busy, onCheck, onStartOver }: {
  outcome: UnknownOutcome;
  busy: boolean;
  onCheck: () => void;
  onStartOver: () => void;
}) {
  const { requestId, hostName, reason, gone, checkProblem } = outcome;
  const look = 'Look in the group project list before starting over.';
  return (
    <div role="alert" data-testid="create-outcome-unknown" className="flex flex-col items-start gap-1">
      <p className={settingsError}>
        {gone
          ? `Outcome unknown. This create request is no longer saved here, so it can't be checked. ${hostName} may have created it. ${look}`
          : `Outcome unknown. ${hostName} may have created it. ${reason}`}
      </p>
      {!gone && !requestId && <p className={settingsHelp}>This form can't check it. {look}</p>}
      {checkProblem && <p className={settingsError}>Couldn't check just now. {checkProblem}</p>}
      <div className="flex items-center gap-2">
        {requestId && <Button onClick={onCheck} disabled={busy}>Check again</Button>}
        <Button onClick={onStartOver} disabled={busy}>Start over</Button>
      </div>
    </div>
  );
}

/** #3547: the computer that hosts the new group project. Only online computers that support it can be chosen. */
function HostChoice({ hosts, error, value, disabled, onChange, onReload }: {
  hosts: GroupProjectCreateHost[] | null;
  error: string | null;
  value: string | null;
  disabled: boolean;
  onChange: (machine: string | null) => void;
  onReload: () => void;
}) {
  return (
    <fieldset disabled={disabled} className="flex flex-col gap-1">
      <legend className={settingsLabel}>Computer</legend>
      {!hosts && !error && <p className={settingsHelp}>Checking your computers...</p>}
      {error && <p role="alert" className={settingsError}>Could not list your computers: {error}</p>}
      {(hosts ?? [{ machine: null, name: 'This computer', state: 'online' as const }]).map((h) => (
        <label key={h.machine ?? 'this'} className="flex items-center gap-2 text-xs text-ctp-text">
          <input type="radio" name="new-group-project-host" checked={value === h.machine} disabled={h.state !== 'online'} onChange={() => onChange(h.machine)} />
          {h.name}{h.state !== 'online' && h.reason ? <span className={settingsHelp}>{h.reason}</span> : null}
        </label>
      ))}
      <p className={settingsHelp}>The computer you choose holds the group project and can't be changed later. Another computer asks a person there to approve it.</p>
      <div><Button onClick={onReload} disabled={disabled}>Check again</Button></div>
    </fieldset>
  );
}

/** What another computer answered, with what can be done next. Nothing is ever queued. */
function RemoteStatus({ outcome, hostName, busy, pollProblem, onRetry, onHere, onStartOver }: {
  outcome: RemoteCreateOutcome;
  hostName: string;
  busy: boolean;
  pollProblem: string | null;
  onRetry: () => void;
  onHere: () => void;
  onStartOver: () => void;
}) {
  switch (outcome.status) {
    case 'created':
      return null;
    case 'waiting':
      return (
        <div role="status" className="flex flex-col items-start gap-1">
          <p className={settingsHelp}>Waiting for approval on {hostName}. A person there approves it in Needs you. Nothing has been created yet.</p>
          <p className={settingsHelp}>The request ends {new Date(outcome.expiresAt).toLocaleString()} if nobody answers. Closing this form stops checking, but the request may still be approved there.</p>
          {pollProblem && <p className={settingsError}>Couldn't check just now. {pollProblem} The request still stands and may be approved; this form keeps checking.</p>}
          <Button onClick={onRetry} disabled={busy}>Check now</Button>
        </div>
      );
    case 'unreachable':
    case 'busy':
      return (
        <div role="alert" className="flex flex-col items-start gap-1">
          <p className={settingsError}>Not created. {outcome.reason}</p>
          <div className="flex items-center gap-2">
            <Button onClick={onRetry} disabled={busy}>Retry</Button>
            <Button onClick={onHere} disabled={busy}>Create on this computer instead</Button>
          </div>
        </div>
      );
    default:
      return (
        <div role="alert" className="flex flex-col items-start gap-1">
          <p className={settingsError}>{STATUS_LABELS[outcome.status]} {outcome.reason}</p>
          <div className="flex items-center gap-2">
            <Button onClick={onStartOver} disabled={busy}>Start a new request</Button>
            <Button onClick={onHere} disabled={busy}>Create on this computer instead</Button>
          </div>
        </div>
      );
  }
}

const STATUS_LABELS: Record<'refused' | 'declined' | 'expired' | 'unsupported', string> = {
  refused: 'Refused.',
  declined: 'Declined.',
  expired: 'Expired.',
  unsupported: 'Not available.',
};
