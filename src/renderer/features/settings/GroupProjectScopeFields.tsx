import { useEffect, useState } from 'react';
import { useRead } from '../../hooks/useRead';
import { useBusy } from '../../hooks/useSaving';
import { time } from '../group-projects/useGroupRoster';
import type { GroupProject, GroupProjectMemberView, GroupProjectNetworkRefusal, GroupProjectScope, GroupProjectScopeOptions } from '../../../shared/group-project-types';
import type { Project } from '../../../shared/types';
import { groupProjectLabel } from '../../../shared/group-project-labels';
import { sameGroupProjectScope } from '../../../shared/group-project-scope';
import { textRole } from '../../components/typography';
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
export function scopeDescription(scope: GroupProject['scope'], projectName?: string): string {
  if (!scope || (scope.reach !== 'local' && scope.reach !== 'network')
    || (scope.level !== 'app' && scope.level !== 'project')
    || (scope.level === 'project' && (typeof scope.projectId !== 'string' || !scope.projectId.trim()))) {
    return 'Scope not set. Nothing is assumed about what it covers.';
  }
  const what = scope.level === 'app' ? 'every project' : projectName ?? 'one project';
  return scope.reach === 'local'
    ? `Covers ${what} on this computer.`
    : `Covers ${what}, including on your other computers.`;
}

/** Loads whether network reach can be chosen, and why not. */
export function useScopeOptions(): GroupProjectScopeOptions | null {
  const load = useGroupProjectStore((s) => s.scopeOptions);
  // Without an answer, network stays unavailable with a generic reason.
  return useRead<GroupProjectScopeOptions | null>(true, load, null, [load],
    { network: { available: false, reason: 'Could not check whether network reach is available.' } })[0];
}

interface ScopeFieldsProps {
  idPrefix: string;
  value: GroupProjectScope;
  onChange: (scope: GroupProjectScope) => void;
  options: GroupProjectScopeOptions | null;
  /** The options could not be read. The caller says why, so this must not also claim to be checking. */
  optionsUnread?: boolean;
  disabled?: boolean;
  projectLabels?: ReadonlyMap<string, string>;
  /** Offer only these project ids (a project on another computer) instead of this computer's projects. */
  projectIds?: readonly string[];
}

/** With more projects than this, "Covers" gets a search box. */
const SEARCH_OVER = 5;

/** Project or app, and this computer or network (#3355). Network is disabled with its reason when unavailable. */
export function GroupProjectScopeFields({ idPrefix, value, onChange, options, optionsUnread = false, disabled, projectLabels, projectIds }: ScopeFieldsProps) {
  const localProjects = useProjectStore((s) => s.projects);
  const projects = projectIds ? projectIds.map((id) => ({ id, name: projectLabels?.get(id) ?? 'Its project' }) as Project) : localProjects;
  const networkAvailable = options?.network.available ?? false;
  const reasonId = `${idPrefix}-network-reason`;
  const covers = value.level === 'app' ? 'app' : `project:${value.projectId}`;
  const knownProject = value.level !== 'project' || projects.some((p) => p.id === value.projectId);

  const [search, setSearch] = useState('');
  const labelOf = (project: Project) => projectLabels?.get(project.id) ?? projectLabel(project);
  const searchable = projects.length > SEARCH_OVER;
  const query = searchable ? search.trim().toLowerCase() : '';
  const matching = (p: Project) => labelOf(p).toLowerCase().includes(query);
  const matches = projects.filter(matching).length;
  // The chosen project stays listed whatever is typed, so the select never shows another one.
  const listed = query ? projects.filter((p) => `project:${p.id}` === covers || matching(p)) : projects;
  const chosen = value.level === 'project' ? projects.find((p) => p.id === value.projectId) : undefined;
  const chosenLabel = value.level === 'app' ? 'The whole app' : chosen ? labelOf(chosen) : 'Unregistered project';

  const setCovers = (next: string) => {
    onChange(next === 'app'
      ? { level: 'app', reach: value.reach }
      : { level: 'project', projectId: next.slice('project:'.length), reach: value.reach });
  };
  const setReach = (reach: GroupProjectScope['reach']) => onChange({ ...value, reach } as GroupProjectScope);

  const networkReason = networkAvailable || optionsUnread ? null : options?.network.reason ?? 'Checking whether network reach is available...';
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
        {listed.map((project) => (
          <option key={project.id} value={`project:${project.id}`}>{labelOf(project)}</option>
        ))}
        {!knownProject && <option value={covers}>Unregistered project</option>}
      </select>
      {searchable && (
        <>
          <input
            type="search"
            aria-label="Search projects to cover"
            aria-describedby={`${idPrefix}-search-note`}
            placeholder="Filter the list of projects"
            className={`${settingsInput} w-full min-w-0`}
            value={search}
            disabled={disabled}
            onChange={(event) => setSearch(event.target.value)}
            // Enter here must not submit the form around it.
            onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault(); }}
          />
          <p id={`${idPrefix}-search-note`} className={settingsHelp}>
            {query
              ? `${matches} ${matches === 1 ? 'project matches' : 'projects match'}. Choose one in the Covers list; typing here doesn’t change what’s covered.`
              : 'Filtering only narrows the Covers list.'}
          </p>
        </>
      )}
      <fieldset className="flex flex-col gap-1" disabled={disabled}>
        <legend className={settingsLabel}>Reach</legend>
        <label className={`flex items-center gap-2 ${textRole.control}`}>
          <input type="radio" name={`${idPrefix}-reach`} checked={value.reach === 'local'} onChange={() => setReach('local')} />
          This computer
        </label>
        <label className={`flex items-center gap-2 ${textRole.control}`}>
          <input
            type="radio"
            name={`${idPrefix}-reach`}
            checked={value.reach === 'network'}
            disabled={!networkAvailable}
            aria-describedby={networkReason ? reasonId : undefined}
            onChange={() => setReach('network')}
          />
          Network
        </label>
        {networkReason && <p id={reasonId} className={settingsHelp}>{networkReason}</p>}
      </fieldset>
      <div className="w-full rounded-md border border-surface-1 bg-surface-0/40 px-3 py-1.5" data-testid="scope-selection">
        <p className={textRole.control}>Selected: <strong>{chosenLabel}</strong></p>
        <p className={settingsHelp}>{scopeMeaning(value, projects, projectLabels)}</p>
      </div>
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

/** The members a scope change moves, under the line that says so. */
function MovedMembers({ says, label, members, nameOf }: { says: string; label: string; members: GroupProjectMemberView[]; nameOf: (member: GroupProjectMemberView) => string }) {
  return (
    <>
      <p className={settingsHelp}>{says}</p>
      <ul aria-label={label} className={`list-disc pl-5 ${textRole.control}`}>
        {members.map((member) => <li key={member.address}>{nameOf(member)}</li>)}
      </ul>
    </>
  );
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
  const { busy, error, setError, run } = useBusy();
  const [applied, setApplied] = useState(false);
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

  const review = () => run(async () => {
    const preview = await previewScope(project.id, draft);
    setReturning(preview.returning);
    setLeaving(preview.leaving);
  }, (err) => `Could not review this change. ${ipcErrorMessage(err)}`);

  const apply = () => run(async () => {
    if (!leaving) return;
    try {
      await setScope(project.id, draft, leaving.map((member) => member.address));
      setLeaving(null);
      setApplied(true);
    } catch (err) {
      // Shown inline, with whether the scope changed: a failure can follow the save.
      setLeaving(null);
      throw new Error(await applyFailureText(project.id, project.scope, draft, ipcErrorMessage(err)));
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
                <MovedMembers label="Members who would leave" members={leaving} nameOf={memberLabel}
                  says={`${leaving.length === 1 ? 'This member leaves' : `These ${leaving.length} members leave`} when the scope changes:`} />
              )}
              {returning.length > 0 && (
                <MovedMembers label="Agents who can join again" members={returning} nameOf={memberLabel}
                  says={returning.length === 1 ? 'This agent, moved out by an earlier scope, can join again:' : `These ${returning.length} agents, moved out by an earlier scope, can join again:`} />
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
  const { busy, error, setError, run } = useBusy();
  const projectIds = saved.level === 'project' ? [saved.projectId] : [];
  const labels = new Map(projectIds.map((id) => [id, 'Its current project']));
  const change = (next: GroupProjectScope) => { setDraft(next); setPreview(null); setError(null); };
  const review = () => run(async () => setPreview(await remotePreviewScope(host, project.id, draft)), remoteScopeErrorText);
  return (
    <div role="region" aria-label="Scope preview on the other computer" className="mt-2 flex flex-col items-start gap-2">
      <GroupProjectScopeFields idPrefix={`remote-scope-${project.id}`} value={draft} onChange={change}
        options={{ network: { available: true } }} disabled={busy} projectLabels={labels} projectIds={projectIds} />
      <Button onClick={review} disabled={busy || sameGroupProjectScope(project.scope, draft)}>Preview on the other computer</Button>
      {preview && (
        <div role="status" className="flex flex-col items-start gap-1">
          {preview.leaving.length === 0 ? <p className={settingsHelp}>No members would leave.</p> : (
            <MovedMembers label="Members who would leave" members={preview.leaving} nameOf={(member) => member.name}
              says={preview.leaving.length === 1 ? 'This member would leave:' : `These ${preview.leaving.length} members would leave:`} />
          )}
          {preview.returning.length > 0 && (
            <MovedMembers label="Agents who can join again" members={preview.returning} nameOf={(member) => member.name}
              says={preview.returning.length === 1 ? 'This agent could join again:' : `These ${preview.returning.length} agents could join again:`} />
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
  const grouped = new Map<string, { first: GroupProjectNetworkRefusal; count: number; at: string }>();
  for (const r of refusals) {
    const key = JSON.stringify([r.op, r.author.agentId ?? r.author.label, r.reason]);
    const held = grouped.get(key);
    grouped.set(key, held ? { ...held, count: held.count + 1, at: r.at > held.at ? r.at : held.at } : { first: r, count: 1, at: r.at });
  }
  return (
    <SettingsSection title="Refused changes">
      <SettingsBlock>
        <div className="flex flex-col items-start gap-2">
          <ul aria-label="Refused changes" className={`list-disc pl-5 ${textRole.control}`}>
            {[...grouped.values()].map(({ first: r, count, at }) => (
              <li key={r.id}>
                {count > 1 ? `${count} ${r.op === 'post' ? 'posts' : 'changes'}` : r.op === 'post' ? 'A post' : 'A change'} by {r.author.label}: {r.reason}
                <span className="text-ctp-overlay1"> {count > 1 ? 'Latest' : 'At'} {time(at)}.</span>
              </li>
            ))}
          </ul>
          <p className={settingsHelp}>Refused changes are not applied or retried. Fix the cause, then make them again.</p>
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
