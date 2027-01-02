import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { GroupProject } from '../../../shared/group-project-types';
import type { GroupDeleteAdmission, GroupDeleteReceipt } from '../../../shared/remote-group-delete';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';

const STAGE_LABELS = { tombstone: 'Deletion recorded', canvases: 'Saved Canvas references', guidance: 'Connection guidance', roles: 'Lead and admin grants', bindings: 'Member connections', actions: 'Owned actions', stores: 'Group project and board' };
const DeleteContext = createContext<((project: GroupProject) => void) | null>(null);
export const useRemoteGroupDelete = () => useContext(DeleteContext);
/** Keep original-owner outcome lookup mounted when deletion removes the workspace's project. */
export function RemoteGroupDeleteProvider({ children }: { children: ReactNode }) {
  const [project, setProject] = useState<GroupProject | null>(null);
  const openDelete = useCallback((value: GroupProject) => setProject(structuredClone(value)), []);
  const closeDelete = useCallback(() => setProject(null), []);
  return <DeleteContext.Provider value={openDelete}>
    {children}
    {project && <RemoteGroupProjectDeleteDialog project={project} onClose={closeDelete} />}
  </DeleteContext.Provider>;
}
export function RemoteGroupProjectDeleteDialog(props: { project: GroupProject; onClose: () => void }) {
  return <DeleteFor key={`${props.project.host?.machine}:${props.project.id}`} {...props} />;
}
function DeleteFor({ project, onClose }: { project: GroupProject; onClose: () => void }) {
  const host = project.host?.machine ?? '', target = { groupProjectId: project.id };
  const [review, setReview] = useState<GroupDeleteAdmission | null>(null), [receipt, setReceipt] = useState<GroupDeleteReceipt | null>(null);
  const [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(true), [attempt, setAttempt] = useState(0);
  const generation = useRef(0), submitted = useRef(false), pending = useRef(false), lookup = useRef<GroupDeleteAdmission | null>(null);
  useEffect(() => {
    const epoch = ++generation.current;
    setReview(null); setError(null); setBusy(true);
    const load = async () => {
      try {
        const view = await window.clubhouse.groupProject.remoteDeleteRead(host, { groupProjectId: project.id });
        if (generation.current !== epoch) return;
        const admission = await window.clubhouse.groupProject.remoteDeleteReview(host, { target: view.target, revision: view.revision, readProof: view.readProof });
        if (generation.current === epoch) setReview(admission);
      } catch { /* telemetry-exempt: the dialog shows the failure and keeps deletion disabled. */ if (generation.current === epoch) setError('Could not check deletion impact on the host. Refresh the impact before deleting.'); }
      finally { if (generation.current === epoch) setBusy(false); }
    };
    void load();
    return () => { generation.current++; };
  }, [host, project.id, attempt]);
  async function run(status: boolean) {
    if (pending.current || !review || (!status && submitted.current)) return;
    pending.current = true; setBusy(true); setError(null);
    const epoch = generation.current;
    try {
      let result: GroupDeleteReceipt;
      if (status) {
        if (!lookup.current) return;
        result = await window.clubhouse.groupProject.remoteDeleteOutcome(host, target, lookup.current.operation);
      } else {
        submitted.current = true; lookup.current = review;
        result = await window.clubhouse.groupProject.remoteDeleteSubmit(host, target, review);
      }
      if (generation.current === epoch) setReceipt(result);
    } catch { /* telemetry-exempt: the dialog retains unknown outcome and GET-only recovery. */ if (generation.current === epoch) setError('Deletion outcome unknown. Check the original operation’s outcome. This deletion will not be submitted again.'); }
    finally { if (generation.current === epoch) { pending.current = false; setBusy(false); } }
  }
  const list = (label: string, values: string[]) => <div><dt className={textRole.emphasis}>{label} ({values.length})</dt><dd className="break-words">{values.length ? values.join(', ') : 'None'}</dd></div>;
  const impact = review?.summary.impact;
  return <Modal open onClose={onClose} busy={busy && submitted.current} title={`Delete ${project.name}?`} width="w-[520px] max-w-[calc(100vw-2rem)]" footer={<>
    <Button onClick={onClose} disabled={busy && submitted.current}>{submitted.current ? 'Done' : 'Cancel'}</Button>
    {!submitted.current && <Button kind="danger" onClick={() => void run(false)} disabled={!review || busy}>Delete permanently</Button>}
    {submitted.current && (!receipt || receipt.applied === null) && <Button onClick={() => void run(true)} disabled={busy}>Check outcome</Button>}
  </>}>
    <div className={`flex max-h-[60vh] flex-col gap-3 overflow-y-auto ${textRole.caption}`}>
      <p>This permanently deletes the group project and its board. There is no undo.</p>
      <p>On {project.hostName ?? 'the computer that holds it'}.</p>
      {!impact && !error && <p role="status">Checking what will be deleted…</p>}
      {impact && <dl className="flex flex-col gap-2">
        {list('Members', impact.members)}{list('Exclusions', impact.exclusions)}{list('Canvases', impact.canvases)}{list('Owned Actions', impact.actions)}{list('Grants', impact.grants)}
        <div><dt className={textRole.emphasis}>Board</dt><dd>{impact.messages} messages in {impact.topics} topics</dd></div>{list('Other computers', impact.machines)}
      </dl>}
      {impact?.incompleteWindows && <p>Some open canvases did not respond and may not be counted.</p>}
      {receipt && <div role="status">
        <p>{receipt.state === 'pending' ? 'Deletion pending.' : receipt.applied === true ? 'Group project deleted.' : receipt.applied === false ? 'Nothing deleted. The original review was refused.' : 'Deletion partially completed or outcome unknown.'}</p>
        {receipt.result && <>
          <ul aria-label="Deletion stages">{receipt.result.stages.map(s => <li key={s.stage}>{STAGE_LABELS[s.stage]}: {s.state === 'completed' ? 'completed' : s.state === 'not_started' ? 'not started by this operation' : 'outcome unknown'}.</li>)}</ul>
          <ul aria-label="Member outcomes">{receipt.result.members.map(m => <li key={m.address}>{review?.summary.members.find(row => row.address === m.address)?.name ?? m.address}: {m.binding === 'observed_unbound' ? 'host binding removed' : m.binding === 'no_applicable_binding_on_host' ? 'no applicable binding on this host' : 'binding outcome unknown'}.</li>)}</ul>
        </>}
      </div>}
      {error && <div role="alert">{error} {!submitted.current && <Button onClick={() => setAttempt(n => n + 1)} disabled={busy}>Refresh impact</Button>}</div>}
    </div>
  </Modal>;
}
