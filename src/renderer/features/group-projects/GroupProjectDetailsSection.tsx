import { RemoteGroupProjectDeleteDialog, useRemoteGroupDelete } from '../settings/RemoteGroupProjectDeleteDialog';
import { RemoteGroupProjectScopeApply } from '../settings/RemoteGroupProjectScopeApply';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { GROUP_SAVED_ON_HOST_MESSAGE, GROUP_WRITE_UNKNOWN_MESSAGE, type GroupProject, type GroupProjectOperation } from '../../../shared/group-project-types';
import { Button } from '../../components/Button';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { DeleteGroupProjectDialog } from '../settings/DeleteGroupProjectDialog';
import { GroupProjectScopeEditor, RemoteGroupProjectScopePreview, hostLine, scopeDescription } from '../settings/GroupProjectScopeFields';
import { GroupOperationStatus, useSectionOperations } from './GroupOperationStatus';
import { SettingsBlock, SettingsSection, settingsError, settingsHelp, settingsInput, settingsLabel, settingsTextArea } from '../settings/SettingsLayout';

function editableFields(project: GroupProject) {
  return { name: project.name, description: project.description, instructions: project.instructions };
}

/** Only the computer that holds it can do these: a copy of a network group project says so, plainly, instead of offering them. */
export function hostOnlyReason(project: GroupProject, what: string): string | null {
  if (project.network?.role !== 'replica') return null;
  return `Only ${project.hostName ?? 'the computer that holds it'} can ${what}. This computer holds a copy, and a group project can't move to another computer.`;
}

/**
 * Name, description and instructions with an explicit Save, the scope and its
 * review (#3431), and Delete with its impact, token and cascade.
 */
export function GroupProjectDetailsSection({ project }: { project: GroupProject }) {
  const update = useGroupProjectStore((s) => s.update);
  const remove = useGroupProjectStore((s) => s.remove);
  const loadOperations = useGroupProjectStore((s) => s.loadOperations);
  const [deleting, setDeleting] = useState(false);
  const loadImpact = useCallback(() => window.clubhouse.groupProject.previewDelete(project.id), [project.id]);
  const confirmDelete = useCallback((token: string) => remove(project.id, token), [remove, project.id]);
  const [baseline, setBaseline] = useState(() => editableFields(project));
  const [draft, setDraft] = useState(baseline);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = useRef(false);
  const dirty = draft.name !== baseline.name || draft.description !== baseline.description
    || draft.instructions !== baseline.instructions;
  const hostOnlyScope = hostOnlyReason(project, 'change the scope');
  const openRemoteDelete = useRemoteGroupDelete();
  const remoteDelete = project.network?.role === 'replica';
  // A copy's project is on another computer, so only one held here can be named.
  const scopeProjectId = !remoteDelete && project.scope?.level === 'project' ? project.scope.projectId : undefined;
  const coveredName = useProjectStore((s) => {
    const found = s.projects.find((p) => p.id === scopeProjectId);
    return found ? found.displayName || found.name : undefined;
  });

  // A copy's change waits for its host: until the host's own values change, the form keeps what was
  // submitted. It goes back to the host's values once nothing waits and the newest change is not applied (refused, or unknown).
  const heldAt = useRef<string | null>(null);
  const projectKey = JSON.stringify(editableFields(project));
  const detailOps = useSectionOperations(project.id, ['details']);
  const latest = detailOps.reduce<GroupProjectOperation | null>((a, b) => (!a || b.since >= a.since ? b : a), null);
  // Held while a change waits, or while the newest one is applied and the host's values have not arrived yet.
  const holding = detailOps.some((o) => o.outcome.status === 'queued') || latest?.outcome.status === 'applied';

  useEffect(() => {
    if (heldAt.current !== null && (heldAt.current !== projectKey || !holding)) heldAt.current = null;
    if (!dirty && !saving && heldAt.current === null) {
      const fields = editableFields(project);
      setBaseline(fields);
      setDraft(fields);
    }
  }, [project, projectKey, dirty, saving, holding]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending.current) return;
    if (!draft.name.trim()) {
      setError('Not saved. Enter a group project name.');
      return;
    }
    const next = { ...draft, name: draft.name.trim() };
    const fields: Partial<typeof next> = {};
    if (next.name !== baseline.name) fields.name = next.name;
    if (next.description !== baseline.description) fields.description = next.description;
    if (next.instructions !== baseline.instructions) fields.instructions = next.instructions;
    pending.current = true;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await update(project.id, fields);
      if (project.network?.role === 'replica') {
        // Read its status before the form settles, so a change that only waits is not shown as saved.
        await loadOperations(project.id);
        const waiting = useGroupProjectStore.getState().operations[project.id]?.operations.some((o) => o.section === 'details' && o.outcome.status === 'queued');
        if (waiting) heldAt.current = projectKey;
      }
      setBaseline(next);
      setDraft(next);
      setSaved(true);
    } catch (err) {
      // telemetry-exempt: the failed save is shown inline and its draft is retained.
      const message = ipcErrorMessage(err);
      if (message.includes(GROUP_SAVED_ON_HOST_MESSAGE)) {
        setError(GROUP_SAVED_ON_HOST_MESSAGE);
        await loadOperations(project.id);
      } else if (message.includes(GROUP_WRITE_UNKNOWN_MESSAGE)) {
        // The host may have it: say so, and list the operation with its status and Dismiss (#5076).
        setError(`Outcome unknown. ${GROUP_WRITE_UNKNOWN_MESSAGE}`);
        await loadOperations(project.id);
      } else {
        setError(`Not saved. ${message}`);
      }
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const textField = (field: 'description' | 'instructions', label: string, rows: number) => (
    <>
      <label htmlFor={`group-project-${field}`} className={settingsLabel}>{label}</label>
      <textarea
        id={`group-project-${field}`}
        className={settingsTextArea}
        rows={rows}
        value={draft[field]}
        disabled={saving}
        onChange={(event) => { setDraft({ ...draft, [field]: event.target.value }); setSaved(false); }}
      />
    </>
  );

  return (
    <>
      <SettingsSection title="Edit group project">
        <SettingsBlock>
          <p className={`${settingsHelp} mb-3 break-words`}>{scopeDescription(project.scope, coveredName)}</p>
          <p className={`${settingsHelp} mb-3 break-words`}>{hostLine(project)}. The computer that holds a group project is chosen when it's created.</p>
          <form onSubmit={submit} className="flex flex-col items-start gap-2">
            <label htmlFor="group-project-name" className={settingsLabel}>Name</label>
            <input
              id="group-project-name"
              className={`${settingsInput} w-full min-w-0`}
              value={draft.name}
              disabled={saving}
              onChange={(event) => { setDraft({ ...draft, name: event.target.value }); setSaved(false); }}
            />
            {textField('description', 'Description', 3)}
            {textField('instructions', 'Instructions', 6)}
            <Button type="submit" kind="primary" disabled={saving || !dirty}>
              {saving ? 'Saving...' : 'Save changes'}
            </Button>
            {error && <p role="alert" className={settingsError}>{error}</p>}
            {saved && project.network?.role !== 'replica' && <p role="status" className={settingsHelp}>Saved.</p>}
            {project.network?.role === 'replica' && <GroupOperationStatus groupProjectId={project.id} sections={['details']} label="Details changes" />}
          </form>
        </SettingsBlock>
      </SettingsSection>
      {hostOnlyScope
        ? (
          <SettingsSection title="Scope">
            <SettingsBlock>
              <Button disabled aria-describedby="group-project-scope-host-only">Change scope</Button>
              <p id="group-project-scope-host-only" className={`${settingsHelp} mt-2`}>{hostOnlyScope}</p>
              {project.host?.machine && project.network?.state !== 'host-removed'
                && <><RemoteGroupProjectScopePreview key={project.id} project={project} host={project.host.machine} />
                  <RemoteGroupProjectScopeApply key={`${project.id}:${project.host.machine}`} project={project} host={project.host.machine} /></>}
            </SettingsBlock>
          </SettingsSection>
        )
        : <GroupProjectScopeEditor project={project} />}
      <SettingsSection title="Delete">
        <SettingsBlock>
          <Button kind="danger" disabled={remoteDelete && !project.host?.machine} onClick={() => remoteDelete && openRemoteDelete ? openRemoteDelete(project) : setDeleting(true)}>
            Delete group project
          </Button>
          {remoteDelete && !project.host?.machine && <p className={`${settingsHelp} mt-2`}>Can’t delete: the computer that holds it is unknown here.</p>}
          {deleting && remoteDelete && <RemoteGroupProjectDeleteDialog project={project} onClose={() => setDeleting(false)} />}
          {deleting && !remoteDelete && <DeleteGroupProjectDialog name={project.name} loadImpact={loadImpact} confirmDelete={confirmDelete} onClose={() => setDeleting(false)} />}
        </SettingsBlock>
      </SettingsSection>
    </>
  );
}
