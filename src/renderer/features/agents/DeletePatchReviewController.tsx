import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { DeletePatchArtifactRef, DeletePatchSelection } from '../../../shared/delete-patch-command';
import type { LocalDeletePatchSaveResult } from '../../../shared/delete-patch-recovery';
import { DeletePatchControllerSession, type DeletePatchControllerPort } from './delete-patch-controller';
import { useDeletePatchReviewTime } from './use-delete-patch-review-time';
import { DeleteAgentsReview } from './DeleteAgentsReview';
import { Button } from '../../components/Button';
import { RetainedDeletePatches, type RetainedDeletePatchPort } from './RetainedDeletePatches';
export interface DeletePatchControllerFiles {
  read: RetainedDeletePatchPort['read'];
  /** Dedicated main-frame adapter re-fetches host-resolved bytes and owns the local native Save dialog. No renderer path/bytes are trusted. */
  save(reference: DeletePatchArtifactRef): Promise<LocalDeletePatchSaveResult>;
}
interface Props {
  hostLifetime: string; hostName: string; session: DeletePatchControllerSession; commands: DeletePatchControllerPort;
  files: DeletePatchControllerFiles; choices: Pick<DeletePatchSelection, 'helpers' | 'force'>;
  current(): boolean;
}
/** Normal-dialog child. The integration supplies original-window IPC and a pinned selected-host lifetime. */
export function DeletePatchReviewController(props: Props) { return <MountedDeletePatchReview key={props.hostLifetime} {...props} />; }
function MountedDeletePatchReview({ hostName, hostLifetime, session, commands, files, choices, current }: Props) {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot), selected = state.records.find(record => record.preview.commandId === state.selected);
  const [view, setView] = useState<ReturnType<DeletePatchControllerSession['attach']>>(), [notice, setNotice] = useState('');
  const [fileIntent, setFileIntent] = useState<string>();
  const remaining = useDeletePatchReviewTime(selected && session.reviewTime(selected.preview.commandId), !selected?.submitted);
  const mounted = useRef<ReturnType<DeletePatchControllerSession['attach']>>(undefined);
  useEffect(() => {
    const handle = session.attach(commands, current); mounted.current = handle; setView(handle);
    return () => { handle.detach(); if (mounted.current === handle) mounted.current = undefined; };
  }, [session, commands, current]);
  const action = async (run: () => Promise<void>) => {
    const original = mounted.current; setNotice('');
    try { await run(); }
    catch { if (original && mounted.current === original) setNotice('The original host review is unavailable or requires an outcome check. No command was retried.'); }
  };
  const expired = !!selected && remaining <= 0;
  const mustCheck = !!selected?.submitted && selected.outcome?.state === 'unknown' && (!selected.reconciled || selected.outcome.reason === 'delete_patch_disposition_pending');
  const fileRecord = state.records.find(record => record.preview.commandId === fileIntent) ?? selected;
  return <section aria-label={`Save as patch on ${hostName}`} className="flex flex-col gap-3 text-xs text-ctp-subtext1">
    <h3 className="text-sm font-semibold text-ctp-text">Save as patch on {hostName}</h3>
    <p>The host retains both recovery formats before deletion. Choose Save separately on this computer. Cancelling or failing Save does not undo a deletion or remove the host copy.</p>
    <Button disabled={!view || state.busy || mustCheck || !!selected && !selected.submitted && !expired}
      onClick={() => view && void action(() => view.review(choices))}>{selected ? 'Prepare a separate new review' : 'Prepare host review'}</Button>
    {mustCheck && <p>Check the original outcome before preparing another intent. A fresh review never resubmits the old command.</p>}
    {selected && <>
      {!selected.submitted && remaining > 0 && <p>Up to {Math.ceil(remaining / 1000)} seconds remain from the host response. The timestamp below is reported by {hostName}; this computer’s wall clock does not extend the review.</p>}
      <DeleteAgentsReview review={selected.preview.deleteReview} preparedPatch={{ expiresAt: selected.preview.expiresAt }} />
      {expired && !selected.submitted && <p role="status">This host review expired. Prepare a separate new review.</p>}
      <Button kind="danger-solid" disabled={!view || state.busy || selected.submitted || expired} onClick={() => view && void action(view.submit)}>Submit reviewed deletion</Button>
      {selected.submitted && <>
        <p role="status">Deletion outcome: {selected.outcome?.state ?? 'unknown'}. This does not mean a recovery file was saved on this computer.</p>
        {selected.outcome?.reason === 'delete_patch_disposition_pending' && <p>The host is still processing this original command. Check its outcome; do not submit another deletion.</p>}
        <Button disabled={!view || state.busy} onClick={() => view && void action(() => view.check())}>Check original outcome</Button>
        {selected.outcome?.lifecycle?.stops.map(stop => <p key={stop.agentId}>Last stop observation: {stop.kind} {stop.agentId}: {stop.state}{stop.stopError ? ' (stop reply failed)' : ''}.</p>)}
        {selected.outcome?.targets?.map(target => <p key={`${target.target.projectId}:${target.target.agentId}`}>
          Last host observation for {target.target.agentId}: worktree removal {target.removal}; membership {target.membership}.
          {target.branch && <> Branch {target.branch.status}{target.branch.reason ? `: ${target.branch.reason}` : ''}.</>}
        </p>)}
      </>}
    </>}
    {(state.notice || notice) && <p role="status">{state.notice || notice}</p>}
    <details className="rounded-md border border-surface-0 p-2"><summary className="cursor-pointer text-xs font-medium text-ctp-subtext0">Original command history</summary><ol className="mt-2 flex flex-col gap-2">{state.records.map((record, index) => <li key={record.preview.commandId} className="flex flex-wrap items-center gap-2 border-t border-surface-0 pt-2">
      Review {index + 1}: {record.submitted ? record.outcome?.state ?? 'unknown' : 'not submitted'}.
      {record.submitted && <Button kind="quiet" disabled={!view || state.busy} onClick={() => view && void action(() => view.check(record.preview.commandId))}>Check review {index + 1}</Button>}
      {!!record.outcome?.artifacts.length && <Button kind="quiet" onClick={() => setFileIntent(record.preview.commandId)}>View files for review {index + 1}</Button>}
    </li>)}</ol></details>
    {fileRecord?.outcome?.artifacts.length ? <CommandFiles key={fileRecord.preview.commandId} session={session} commandId={fileRecord.preview.commandId} files={files} hostLifetime={hostLifetime} /> : null}
  </section>;
}
function CommandFiles({ session, commandId, files, hostLifetime }: Pick<Props, 'session' | 'files' | 'hostLifetime'> & { commandId: string }) {
  const port = useMemo<RetainedDeletePatchPort>(() => ({
    list: async () => structuredClone((session.getSnapshot().records.find(record => record.preview.commandId === commandId)?.outcome?.artifacts ?? []).map(item => ({ artifact: item.artifact, output: { format: item.format, target: item.target } }))),
    read: files.read.bind(files), save: (_bytes, _name, reference) => files.save(reference),
  }), [session, commandId, files]);
  return <RetainedDeletePatches hostLifetime={`${hostLifetime}:${commandId}`} port={port} referencesOnly />;
}
