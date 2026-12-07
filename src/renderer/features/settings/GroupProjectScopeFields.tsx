import { useEffect, useRef, useState } from 'react';
import type { GroupProject, GroupProjectMemberView, GroupProjectScope, GroupProjectScopeOptions } from '../../../shared/group-project-types';
import type { Project } from '../../../shared/types';
import { groupProjectLabel } from '../../../shared/group-project-labels';
import { sameGroupProjectScope } from '../../../shared/group-project-scope';
import { Button } from '../../components/Button';
import { isCompleteGroupProject, useGroupProjectStore } from '../../stores/groupProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { SettingsBlock, SettingsSection, settingsError, settingsHelp, settingsInput, settingsLabel } from './SettingsLayout';

const projectLabel = (project: Project) => groupProjectLabel(project.displayName, project.name, 'This project');

/** What a scope covers, in the words of #3355's table. */
export function scopeMeaning(scope: GroupProjectScope, projects: readonly Project[], labels?: ReadonlyMap<string, string>): string {
  if (scope.level === 'app') {
    return scope.reach === 'local'
      ? 'Agents in every project on this computer.'
      : 'Agents in every project on every computer in your Annex Network.';
  }
  const project = projects.find((p) => p.id === scope.projectId);
  const name = labels?.get(scope.projectId) ?? (project ? projectLabel(project) : 'this project');
  return scope.reach === 'local'
    ? `Agents in ${name} on this computer.`
    : `Agents in ${name} and in projects linked to it on your other computers.`;
}

/** One line on what a group project covers; an unresolved legacy scope is said to be, never guessed. */
export function scopeDescription(scope: GroupProject['scope']): string {
  if (!scope || (scope.reach !== 'local' && scope.reach !== 'network')
    || (scope.level !== 'app' && scope.level !== 'project')
    || (scope.level === 'project' && (typeof scope.projectId !== 'string' || !scope.projectId.trim()))) {
    return 'Scope unresolved: legacy or missing scope. No scope is inferred here.';
  }
  const level = scope.level === 'app' ? 'App' : `Project (${scope.projectId})`;
  return scope.reach === 'local'
    ? `${level} / This computer: covers ${scope.level === 'app' ? 'this app' : 'that project'} on this computer.`
    : `${level} / Network: covers your other computers in your Annex Network too.`;
}

/** Loads whether network reach can be chosen, and why not. */
export function useScopeOptions(): GroupProjectScopeOptions | null {
  const load = useGroupProjectStore((s) => s.scopeOptions);
  const [options, setOptions] = useState<GroupProjectScopeOptions | null>(null);
  useEffect(() => {
    let live = true;
    load().then((value) => { if (live) setOptions(value); }, () => {
      // telemetry-exempt: without an answer, network stays unavailable with a generic reason
      if (live) setOptions({ network: { available: false, reason: 'Could not check whether network reach is available.' } });
    });
    return () => { live = false; };
  }, [load]);
  return options;
}

interface ScopeFieldsProps {
  idPrefix: string;
  value: GroupProjectScope;
  onChange: (scope: GroupProjectScope) => void;
  options: GroupProjectScopeOptions | null;
  disabled?: boolean;
  projectLabels?: ReadonlyMap<string, string>;
  /** Offer only these project ids (a project on another computer) instead of this computer's projects. */
  projectIds?: readonly string[];
}

/** Project or app, and this computer or network (#3355). Network is disabled with its reason when unavailable. */
export function GroupProjectScopeFields({ idPrefix, value, onChange, options, disabled, projectLabels, projectIds }: ScopeFieldsProps) {
  const localProjects = useProjectStore((s) => s.projects);
  const projects = projectIds ? projectIds.map((id) => ({ id, name: projectLabels?.get(id) ?? 'Its project' }) as Project) : localProjects;
  const networkAvailable = options?.network.available ?? false;
  const reasonId = `${idPrefix}-network-reason`;
  const covers = value.level === 'app' ? 'app' : `project:${value.projectId}`;
  const knownProject = value.level !== 'project' || projects.some((p) => p.id === value.projectId);

  const setCovers = (next: string) => {
    onChange(next === 'app'
      ? { level: 'app', reach: value.reach }
      : { level: 'project', projectId: next.slice('project:'.length), reach: value.reach });
  };
  const setReach = (reach: GroupProjectScope['reach']) => onChange({ ...value, reach } as GroupProjectScope);

  return (
    <div className="flex w-full min-w-0 flex-col items-start gap-2">
      <label htmlFor={`${idPrefix}-covers`} className={settingsLabel}>Covers</label>
      <select
        id={`${idPrefix}-covers`}
        className={`${settingsInput} w-full min-w-0`}
        value={covers}
        disabled={disabled}
        onChange={(event) => setCovers(event.target.value)}
      >
        <option value="app">The whole app</option>
        {projects.map((project) => (
          <option key={project.id} value={`project:${project.id}`}>{projectLabels?.get(project.id) ?? projectLabel(project)}</option>
        ))}
        {!knownProject && <option value={covers}>Unregistered project</option>}
      </select>
      <fieldset className="flex flex-col gap-1" disabled={disabled}>
        <legend className={settingsLabel}>Reach</legend>
        <label className="flex items-center gap-2 text-xs text-ctp-text">
          <input type="radio" name={`${idPrefix}-reach`} checked={value.reach === 'local'} onChange={() => setReach('local')} />
          This computer
        </label>
        <label className="flex items-center gap-2 text-xs text-ctp-text">
          <input
            type="radio"
            name={`${idPrefix}-reach`}
            checked={value.reach === 'network'}
            disabled={!networkAvailable}
            aria-describedby={networkAvailable ? undefined : reasonId}
            onChange={() => setReach('network')}
          />
          Network
        </label>
        {!networkAvailable && (
          <p id={reasonId} className={settingsHelp}>{options?.network.reason ?? 'Checking whether network reach is available...'}</p>
        )}
      </fieldset>
      <p className={settingsHelp}>{scopeMeaning(value, projects, projectLabels)}</p>
    </div>
  );
}

/**
 * What a failed apply left behind (#5118). The scope is saved before members are
 * updated, so a rejection doesn't say which happened: read the group project
 * again and compare.
 */
async function applyFailureText(id: string, before: GroupProjectScope | undefined, asked: GroupProjectScope, reason: string): Promise<string> {
  try {
    const now = await window.clubhouse.groupProject.get(id);
    if (isCompleteGroupProject(now) && now.id === id) {
      // A change that fails part way isn't announced, so show what was just read.
      useGroupProjectStore.setState((s) => ({ projects: s.projects.map((p) => (p.id === id ? now : p)) }));
      if (before ? sameGroupProjectScope(now.scope, before) : !now.scope) return `Scope not changed. ${reason}`;
      if (sameGroupProjectScope(now.scope, asked)) return `Scope changed, but updating members didn't finish. ${reason}`;
    }
  } catch {
    // telemetry-exempt: said inline, as an outcome that couldn't be confirmed.
  }
  return `Couldn't confirm whether the scope changed. ${reason}`;
}

/**
 * Change a group project's scope. A person reviews who would leave before it
 * applies; the host refuses if that list changed meanwhile.
 */
export function GroupProjectScopeEditor({ project }: { project: GroupProject }) {
  const previewScope = useGroupProjectStore((s) => s.previewScope);
  const setScope = useGroupProjectStore((s) => s.setScope);
  const options = useScopeOptions();
  const projects = useProjectStore((s) => s.projects);
  const saved: GroupProjectScope = project.scope ?? { level: 'app', reach: 'local' };
  const [draft, setDraft] = useState<GroupProjectScope>(saved);
  const [baseline, setBaseline] = useState<GroupProjectScope>(saved);
  const [leaving, setLeaving] = useState<GroupProjectMemberView[] | null>(null);
  const [returning, setReturning] = useState<GroupProjectMemberView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [applied, setApplied] = useState(false);
  const pending = useRef(false);
  const unchanged = sameGroupProjectScope(project.scope, draft);
  const memberLabel = (member: GroupProjectMemberView) => {
    const from = projects.find((p) => p.id === member.projectId);
    return `${member.name}${from ? ` (${projectLabel(from)})` : ''}`;
  };

  // A change made elsewhere (another window, an agent, the host) replaces an untouched draft.
  useEffect(() => {
    if (sameGroupProjectScope(baseline, saved)) return;
    if (sameGroupProjectScope(baseline, draft) && leaving === null && !busy) setDraft(saved);
    setBaseline(saved);
  }, [saved, baseline, draft, leaving, busy]);

  const change = (next: GroupProjectScope) => {
    setDraft(next);
    setLeaving(null);
    setError(null);
    setApplied(false);
  };

  const run = async (step: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await step();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const review = () => run(async () => {
    try {
      const preview = await previewScope(project.id, draft);
      setReturning(preview.returning);
      setLeaving(preview.leaving);
    } catch (err) {
      // telemetry-exempt: shown inline; nothing changed
      setError(`Could not review this change. ${ipcErrorMessage(err)}`);
    }
  });

  const apply = () => run(async () => {
    if (!leaving) return;
    try {
      await setScope(project.id, draft, leaving.map((member) => member.address));
      setLeaving(null);
      setApplied(true);
    } catch (err) {
      // telemetry-exempt: shown inline, with whether the scope changed; a failure can follow the save
      setLeaving(null);
      setError(await applyFailureText(project.id, project.scope, draft, ipcErrorMessage(err)));
    }
  });

  return (
    <SettingsSection title="Scope">
      <SettingsBlock>
        <div role="region" aria-label="Scope" className="flex flex-col items-start gap-2">
          {!project.scope && (
            <p className={settingsHelp}>This group project has no scope yet. Choosing one here sets it explicitly.</p>
          )}
          <GroupProjectScopeFields idPrefix={`scope-${project.id}`} value={draft} onChange={change} options={options} disabled={busy} />
          {leaving === null ? (
            <Button onClick={review} disabled={busy || unchanged}>Review change</Button>
          ) : (
            <div className="flex flex-col items-start gap-2" role="region" aria-label="Scope change review">
              {leaving.length === 0 ? (
                <p className={settingsHelp}>No members leave.</p>
              ) : (
                <>
                  <p className={settingsHelp}>
                    {leaving.length === 1 ? 'This member leaves' : `These ${leaving.length} members leave`} when the scope changes:
                  </p>
                  <ul aria-label="Members who would leave" className="list-disc pl-5 text-xs text-ctp-text">
                    {leaving.map((member) => <li key={member.address}>{memberLabel(member)}</li>)}
                  </ul>
                </>
              )}
              {returning.length > 0 && (
                <>
                  <p className={settingsHelp}>
                    {returning.length === 1 ? 'This agent, moved out by an earlier scope, can join again:' : `These ${returning.length} agents, moved out by an earlier scope, can join again:`}
                  </p>
                  <ul aria-label="Agents who can join again" className="list-disc pl-5 text-xs text-ctp-text">
                    {returning.map((member) => <li key={member.address}>{memberLabel(member)}</li>)}
                  </ul>
                </>
              )}
              <div className="flex gap-2">
                <Button kind="primary" onClick={apply} disabled={busy}>
                  {leaving.length === 0 ? 'Apply scope' : `Apply and remove ${leaving.length}`}
                </Button>
                <Button kind="ghost" onClick={() => setLeaving(null)} disabled={busy}>Cancel</Button>
              </div>
            </div>
          )}
          {error && <p role="alert" className={settingsError}>{error}</p>}
          {applied && <p role="status" className={settingsHelp}>Scope changed.</p>}
        </div>
      </SettingsBlock>
    </SettingsSection>
  );
}

function remoteScopeErrorText(err: unknown): string {
  const code = /group_scope_[a-z_]+/.exec(ipcErrorMessage(err))?.[0] ?? '';
  if (code === 'group_scope_host_unsupported') return 'The other computer needs a newer Clubhouse to preview this. Nothing was changed.';
  if (code === 'group_scope_not_host') return 'That computer holds only a copy. Nothing was changed.';
  if (code === 'group_scope_network_unavailable') return 'Network reach is not available on the other computer. Nothing was changed.';
  if (code === 'group_scope_invalid') return 'The other computer could not read this scope. Nothing was changed.';
  return 'The other computer did not answer the preview. Nothing was changed.';
}

/**
 * A copy of a network group project (#3999): preview, on the computer that holds it, who a scope change
 * would remove or let back. Read-only. Only that computer can apply it, so there is no Apply here.
 */
export function RemoteGroupProjectScopePreview({ project, host }: { project: GroupProject; host: string }) {
  const remotePreviewScope = useGroupProjectStore((s) => s.remotePreviewScope);
  const saved: GroupProjectScope = project.scope ?? { level: 'app', reach: 'local' };
  const [draft, setDraft] = useState<GroupProjectScope>(saved);
  const [preview, setPreview] = useState<{ leaving: GroupProjectMemberView[]; returning: GroupProjectMemberView[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const projectIds = saved.level === 'project' ? [saved.projectId] : [];
  const labels = new Map(projectIds.map((id) => [id, 'Its current project']));
  const change = (next: GroupProjectScope) => { setDraft(next); setPreview(null); setError(null); };
  const review = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(null);
    try { setPreview(await remotePreviewScope(host, project.id, draft)); }
    catch (err) {
      // telemetry-exempt: shown inline; a preview changes nothing on either computer
      setError(remoteScopeErrorText(err));
    } finally { pending.current = false; setBusy(false); }
  };
  const names = (members: GroupProjectMemberView[]) => members.map((member) => <li key={member.address}>{member.name}</li>);
  return (
    <div role="region" aria-label="Scope preview on the other computer" className="mt-2 flex flex-col items-start gap-2">
      <GroupProjectScopeFields idPrefix={`remote-scope-${project.id}`} value={draft} onChange={change}
        options={{ network: { available: true } }} disabled={busy} projectLabels={labels} projectIds={projectIds} />
      <Button onClick={review} disabled={busy || sameGroupProjectScope(project.scope, draft)}>Preview on the other computer</Button>
      {preview && (
        <div role="status" className="flex flex-col items-start gap-1">
          {preview.leaving.length === 0 ? <p className={settingsHelp}>No members would leave.</p> : (
            <>
              <p className={settingsHelp}>{preview.leaving.length === 1 ? 'This member would leave:' : `These ${preview.leaving.length} members would leave:`}</p>
              <ul aria-label="Members who would leave" className="list-disc pl-5 text-xs text-ctp-text">{names(preview.leaving)}</ul>
            </>
          )}
          {preview.returning.length > 0 && (
            <>
              <p className={settingsHelp}>{preview.returning.length === 1 ? 'This agent could join again:' : `These ${preview.returning.length} agents could join again:`}</p>
              <ul aria-label="Agents who can join again" className="list-disc pl-5 text-xs text-ctp-text">{names(preview.returning)}</ul>
            </>
          )}
          <p className={settingsHelp}>Nothing was changed.</p>
        </div>
      )}
      {error && <p role="alert" className={settingsError}>{error}</p>}
    </div>
  );
}

/** Where a group project is held, in a person's words (#3363): never a fingerprint. */
export function hostLine(project: GroupProject): string {
  const host = project.hostName ?? 'This computer';
  const network = project.network;
  if (!network || network.role === 'host') return `Computer: ${host}`;
  const waiting = network.waitingWrites > 0
    ? `, ${network.waitingWrites} ${network.waitingWrites === 1 ? 'change waits' : 'changes wait'} for it`
    : '';
  if (network.state === 'host-removed') return `Computer: ${host} left your network. This copy is read-only.`;
  if (network.state === 'cached') return `Computer: ${host}, offline. Showing a saved copy${waiting}.`;
  return `Computer: ${host}${waiting}`;
}

/** Changes the computer that holds the group project refused, shown to the person who made them, with a way to clear the list. */
export function GroupProjectRefusals({ project }: { project: GroupProject }) {
  const dismiss = useGroupProjectStore((s) => s.dismissRefusals);
  const [error, setError] = useState<string | null>(null);
  const refusals = project.network?.refusals ?? [];
  if (refusals.length === 0) return null;
  return (
    <SettingsSection title="Refused changes">
      <SettingsBlock>
        <div className="flex flex-col items-start gap-2">
          <ul aria-label="Refused changes" className="list-disc pl-5 text-xs text-ctp-text">
            {refusals.map((r) => (
              <li key={r.id}>
                {r.op === 'post' ? 'A post' : 'A change'} by {r.author.label}: {r.reason}
              </li>
            ))}
          </ul>
          <Button
            kind="ghost"
            onClick={() => {
              setError(null);
              dismiss(project.id).catch((err: unknown) => {
                // telemetry-exempt: shown inline; the list stays until it is cleared
                setError(`Not cleared. ${ipcErrorMessage(err)}`);
              });
            }}
          >
            Clear this list
          </Button>
          {error && <p role="alert" className={settingsError}>{error}</p>}
        </div>
      </SettingsBlock>
    </SettingsSection>
  );
}
