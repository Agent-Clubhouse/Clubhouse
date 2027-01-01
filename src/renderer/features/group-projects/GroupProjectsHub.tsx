import { useEffect, useMemo, useRef, useState } from 'react';
import type { GroupProject } from '../../../shared/group-project-types';
import { Button } from '../../components/Button';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { useLive } from '../managed/managedApi';
import { SettingsPage, settingsError, settingsHelp, settingsInput } from '../settings/SettingsLayout';
import { CreateGroupProjectForm } from './CreateGroupProjectForm';
import { buildDirectory, isReplica, NEEDS_REVIEW_HEADING, projectLabel, shortRowState, type CoverageById, type DirectoryProject } from './groupProjectsDirectory';
import { useGroupCoverage } from './useGroupCoverage';
import type { GroupProjectsView } from './groupProjectsNavStore';

/** A copy lists only this computer's members, so its count says so; the Members page lists every computer. */
function MemberCount({ id, copy }: { id: string; copy: boolean }) {
  const { value: count, error } = useLive(
    async () => (await window.clubhouse.groupProject.listMembers(id)).members.length, [id], true,
    (load) => window.clubhouse.groupProject.onMembershipChanged((changed) => { if (changed === id) load(); }),
  );
  return (
    <span id={`group-project-members-${id}`} className="whitespace-nowrap">
      {error ? 'Count unavailable' : count === null ? 'Loading...' : `${count} ${count === 1 ? 'member' : 'members'}${copy ? ' here' : ''}`}
    </span>
  );
}

function GroupRow({ project, coverage, onOpen }: {
  project: GroupProject;
  coverage: CoverageById;
  onOpen: (id: string) => void;
}) {
  const state = shortRowState(project, coverage.get(project.id));
  const describedBy = `${state ? `group-project-state-${project.id} ` : ''}group-project-members-${project.id}`;
  return (
    <li>
      <button
        type="button"
        aria-label={project.name}
        aria-describedby={describedBy}
        data-testid={`group-project-row-${project.id}`}
        onClick={() => onOpen(project.id)}
        className="flex h-8 w-full min-w-0 items-center justify-between gap-3 rounded-md px-2.5 text-left text-xs focus-ring hover:bg-surface-0 text-ctp-text"
      >
        <span className="min-w-0 flex-1 truncate font-medium">{project.name}</span>
        <span className="flex flex-shrink-0 items-center gap-3 text-ctp-overlay1 whitespace-nowrap">
          {state && <span id={`group-project-state-${project.id}`}>{state}</span>}
          <MemberCount id={project.id} copy={isReplica(project)} />
        </span>
      </button>
    </li>
  );
}

/**
 * The Group Projects hub (#3544): every group known on this computer, as a
 * searchable list sectioned by project and app-wide, in the main pane and in
 * Settings alike. A row opens that group through `onOpenGroup`; each surface
 * decides where that goes. The view is every group, one project's view, or
 * legacy groups needing scope review; it filters and never changes a group's
 * scope or members.
 */
export function GroupProjectsHub({ view, onViewChange, query, onQueryChange, onOpenGroup }: {
  view: GroupProjectsView;
  onViewChange: (view: GroupProjectsView) => void;
  query: string;
  onQueryChange: (query: string) => void;
  onOpenGroup: (id: string) => void;
}) {
  const groups = useGroupProjectStore((s) => s.projects);
  const loaded = useGroupProjectStore((s) => s.loaded);
  const loadError = useGroupProjectStore((s) => s.loadError);
  const loadProjects = useGroupProjectStore((s) => s.loadProjects);
  const localProjects = useProjectStore((s) => s.projects);
  const [retrying, setRetrying] = useState(false);
  const retryPending = useRef(false);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!loaded) void loadProjects();
  }, [loaded, loadProjects]);

  const retry = async () => {
    if (retryPending.current) return;
    retryPending.current = true;
    setRetrying(true);
    try {
      await loadProjects();
    } finally {
      retryPending.current = false;
      setRetrying(false);
    }
  };

  const projects: DirectoryProject[] = useMemo(
    () => localProjects.map((p) => ({ id: p.id, name: p.name, displayName: p.displayName })),
    [localProjects],
  );
  const lensProject = view.kind === 'project' ? projects.find((p) => p.id === view.projectId) : undefined;
  const lensName = view.kind === 'project' ? (lensProject ? projectLabel(lensProject) : 'This project') : null;
  const { coverage, failed: coverageFailed } = useGroupCoverage(groups);
  const directory = useMemo(() => buildDirectory(groups, projects, view, query, coverage), [groups, projects, view, query, coverage]);
  const searching = query.trim().length > 0;
  const projectEmpty = view.kind === 'project' && !searching && !directory.sections.some((s) => s.key === `project:${view.projectId}`);
  const all: GroupProjectsView = { kind: 'all' };

  const reviewSection = view.kind === 'all' ? directory.sections.find((s) => s.key === 'review') : undefined;
  const visibleSections = reviewSection ? directory.sections.filter((s) => s.key !== 'review') : directory.sections;
  const legacyCount = reviewSection?.groups.length ?? 0;
  const legacyLabel = searching
    ? (legacyCount === 1 ? '1 matching group project needs a scope' : `${legacyCount} matching group projects need a scope`)
    : (legacyCount === 1 ? '1 group project needs a scope' : `${legacyCount} group projects need a scope`);

  const title = view.kind === 'review'
    ? NEEDS_REVIEW_HEADING
    : lensName ? `${lensName} and app-wide` : 'Group Projects';
  const description = view.kind === 'review'
    ? 'Older group projects with no scope. Members are kept; no scope is assumed.'
    : lensName
      ? 'Group projects that cover this project, plus app-wide ones. This only filters the list.'
      : 'Yours, plus copies from other computers. A group project covers the projects whose agents can join it.';
  const actions = (
    <>
      {view.kind !== 'all' && <Button onClick={() => onViewChange(all)}>All group projects</Button>}
      {/* Not while the inventory is unknown: a duplicate could be created blind. */}
      <Button kind="primary" onClick={() => setCreating(true)} disabled={creating || !loaded || !!loadError || retrying}>New group project</Button>
    </>
  );

  let body;
  if (!loaded || retrying) {
    body = <p role="status" className={`${settingsHelp} mt-4`}>Loading group projects...</p>;
  } else if (loadError) {
    body = (
      <div className="flex flex-col items-start gap-2 mt-4">
        <p role="alert" className={settingsError}>
          Couldn’t load group projects. {loadError}
        </p>
        <Button onClick={retry}>Retry loading</Button>
      </div>
    );
  } else if (groups.length === 0) {
    body = (
      <div className="mt-4 flex flex-col items-start gap-2" data-testid="group-projects-first-run">
        <p className="text-[13px] text-ctp-text">No group projects yet.</p>
        <p className={settingsHelp}>A shared board where agents coordinate. Create one for a project or the whole app.</p>
        {!creating && <Button kind="primary" onClick={() => setCreating(true)}>Create group project</Button>}
      </div>
    );
  } else {
    body = (
      <div className="mt-4 flex flex-col gap-1">
        <div className="flex items-center gap-3 mb-2">
          <input
            type="search"
            aria-label="Search group projects"
            placeholder="Search group projects"
            className={`${settingsInput} flex-1 min-w-0`}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
          />
          {searching && <Button onClick={() => onQueryChange('')}>Clear search</Button>}
        </div>
        <p role="status" className={settingsHelp}>
          {directory.shown} {directory.shown === 1 ? 'group project' : 'group projects'}
          {directory.hiddenByView > 0 && (
            <>. {directory.hiddenByView} other {directory.hiddenByView === 1 ? 'group project is' : 'group projects are'} not shown. </>
          )}
          {directory.hiddenByView > 0 && !projectEmpty && (
            <button type="button" className="underline cursor-pointer focus-ring rounded" onClick={() => onViewChange(all)}>Show all groups</button>
          )}
        </p>
        {coverageFailed && <p role="status" className={settingsHelp}>Couldn’t check which projects are covered. Copies from other computers show as not verified.</p>}
        {projectEmpty && (
          <div className="mt-2 flex flex-wrap items-center gap-3" data-testid="group-projects-filter-empty">
            <p className="text-[13px] text-ctp-text">No group projects just for {lensName}.</p>
            <Button onClick={() => onViewChange(all)}>Show all groups</Button>
          </div>
        )}
        {view.kind === 'review' && directory.shown === 0 && !searching && (
          <p className="text-[13px] text-ctp-text mt-2">No group projects need a scope.</p>
        )}
        {directory.shown === 0 && searching && <p className={`${settingsHelp} mt-2`}>No matches.</p>}
        {visibleSections.map((section) => (
          <section key={section.key} className="mt-4" aria-label={section.heading}>
            <h3 className="text-[13px] font-semibold text-ctp-text px-2.5">{section.heading}</h3>
            {section.note && <p className={`${settingsHelp} px-2.5`}>{section.note}</p>}
            <ul aria-label={`${section.heading} group projects`} className="flex flex-col gap-0.5 mt-1">
              {section.groups.map((group) => (
                <GroupRow key={group.id} project={group} coverage={coverage} onOpen={onOpenGroup} />
              ))}
            </ul>
          </section>
        ))}
        {reviewSection && (
          <div
            className="mt-4 flex h-9 items-center justify-between gap-3 border-t border-surface-0 px-2.5 pt-2"
            data-testid="group-projects-legacy-row"
          >
            <span id="group-projects-legacy-summary" className="min-w-0 truncate text-xs text-ctp-subtext1">{legacyLabel}</span>
            <Button aria-describedby="group-projects-legacy-summary" onClick={() => onViewChange({ kind: 'review' })}>Review</Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <SettingsPage title={title} description={description} actions={actions} testId="group-projects-hub">
      {creating && (
        <CreateGroupProjectForm
          defaultScope={view.kind === 'project' ? { level: 'project', projectId: view.projectId, reach: 'local' } : undefined}
          onCreated={(created) => { setCreating(false); onOpenGroup(created.id); }}
          onCancel={() => setCreating(false)}
        />
      )}
      {body}
    </SettingsPage>
  );
}
