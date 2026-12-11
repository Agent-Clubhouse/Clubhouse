/** Normal delete-dialog integration. Main owns the held review, single submit and native Save. */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { DeletePatchArtifactRef } from '../../../shared/delete-patch-command';
import type { DeletePatchControllerBridge, DeletePatchSupport } from '../../../shared/delete-patch-controller';
import { useDeletePatchReviewTime } from './use-delete-patch-review-time';
import { Button } from '../../components/Button';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAgentStore } from '../../stores/agentStore';
import { DeletePatchControllerSession, type DeletePatchControllerPort } from './delete-patch-controller';
import { DeletePatchReviewController, type DeletePatchControllerFiles } from './DeletePatchReviewController';
const histories = new Map<string, { session: DeletePatchControllerSession; deadline: number }>();
function history(key: string, target: { projectId: string; agentId: string }, create = true) {
  const now = performance.now(); for (const [id, row] of histories) if (now >= row.deadline) histories.delete(id);
  let row = histories.get(key);
  if (!row && create) { if (histories.size >= 8) throw new Error('delete_patch_window_history_full'); row = { session: new DeletePatchControllerSession(target), deadline: now + 24 * 60 * 60_000 }; histories.set(key, row); }
  return row?.session;
}
interface Props {
  host: string; hostName: string; projectId: string; agentId: string; originalDialogId: string; worktreePath: string;
  blocked: boolean;
  activeChanged(active: boolean): void;
}
export function RemoteDeletePatchDialog(props: Props) {
  const key = JSON.stringify([props.host, props.projectId, props.agentId, props.worktreePath]);
  return <OriginalRemoteDeletePatchDialog key={key} {...props} historyKey={key} />;
}
function OriginalRemoteDeletePatchDialog({ host, hostName, projectId, agentId, originalDialogId, historyKey, activeChanged, blocked }: Props & { historyKey: string }) {
  const generation = useAnnexClientStore(state => state.satellites.find(satellite => satellite.id === host)?.connectionGeneration);
  const fingerprint = useAnnexClientStore(state => state.satellites.find(satellite => satellite.id === host)?.fingerprint);
  // Looking at an unsupported host/agent never consumes a history slot. Allocate only on a separate human choice.
  const [session, setSession] = useState(() => history(historyKey, { projectId, agentId }, false)), [full, setFull] = useState(false);
  const [support, setSupport] = useState<DeletePatchSupport>(), [open, setOpen] = useState(() => !!session?.getSnapshot().records.length);
  const [helpers, setHelpers] = useState<'keep' | 'dispose'>('keep'), [force, setForce] = useState(false);
  const binding = useMemo(() => {
    const life = { active: true, id: crypto.randomUUID() };
    // This guard names the selected dialog, not whichever project happens to be active later.
    const current = () => {
      const satellite = useAnnexClientStore.getState().satellites.find(satellite => satellite.id === host);
      return life.active && !blocked && useAgentStore.getState().deleteDialogAgent === originalDialogId && !!satellite
        && satellite.connectionGeneration === generation && satellite.fingerprint === fingerprint;
    };
    const assert = () => { if (!current()) throw new Error('delete_patch_original_view_retired'); };
    const bridge: DeletePatchControllerBridge = window.clubhouse.annexClient;
    const commands: DeletePatchControllerPort = {
      async prepare(selection, id) { assert(); const value = await bridge.deletePatchPrepare(host, selection, id); assert(); return value; },
      async submit(preview) { assert(); const value = await bridge.deletePatchSubmit(host, preview.commandId); assert(); return value; },
      async status(preview) { assert(); const value = await bridge.deletePatchStatus(host, preview.commandId); assert(); return value; },
    };
    const original = (reference: DeletePatchArtifactRef) => {
      assert(); const record = session?.getSnapshot().records.find(record => record.outcome?.artifacts.some(item => item.artifact.id === reference.id && item.artifact.bytes === reference.bytes && item.artifact.sha256 === reference.sha256 && item.artifact.expiresAt === reference.expiresAt));
      if (!record) throw new Error('delete_patch_original_reference_unavailable'); return record.preview.commandId;
    };
    const files: DeletePatchControllerFiles = {
      async read(id, offset, length) {
        assert(); const reference = session?.getSnapshot().records.flatMap(record => record.outcome?.artifacts ?? []).find(item => item.artifact.id === id)?.artifact;
        if (!reference) throw new Error('delete_patch_original_reference_unavailable'); const value = await bridge.deletePatchRead(host, original(reference), reference, offset, length); assert(); return value;
      },
      async save(reference) { const id = original(reference); const result = await bridge.deletePatchSave(host, id, reference); assert(); return result; },
    };
    return { life, current, commands, files, bridge };
  }, [host, generation, fingerprint, originalDialogId, session, blocked]);
  useEffect(() => { binding.life.active = true; return () => { binding.life.active = false; }; }, [binding]);
  useEffect(() => {
    let live = true; setSupport(undefined);
    const current = () => {
      const satellite = useAnnexClientStore.getState().satellites.find(satellite => satellite.id === host);
      return live && !blocked && useAgentStore.getState().deleteDialogAgent === originalDialogId
        && !!satellite && satellite.connectionGeneration === generation && satellite.fingerprint === fingerprint;
    };
    void window.clubhouse.annexClient.deletePatchSupport(host).then(value => { if (current()) setSupport(value); }, () => { if (current()) setSupport({ supported: false, reason: 'unavailable' }); });
    return () => { live = false; };
  }, [host, generation, fingerprint, originalDialogId, blocked]);
  useEffect(() => { activeChanged(open && !!support?.supported); return () => activeChanged(false); }, [open, support?.supported, activeChanged]);
  const openReview = () => {
    if (!support?.supported || !binding.current()) return;
    try { setSession(session ?? history(historyKey, { projectId, agentId })); setOpen(true); }
    catch {
      // telemetry-exempt: bounded local history refusal; never evict an unknown intent to admit a mutation.
      setFull(true);
    }
  };
  if (!support?.supported) return null;
  return <section aria-label={`Retained-patch deletion on ${hostName}`} className="flex flex-col gap-3 border-t border-surface-0 pt-3 text-xs text-ctp-subtext1">
    {full && <p role="status">This window has reached its retained-patch history limit. Use the original command histories or host recovery view.</p>}
    {blocked && <p role="status">Check the existing deletion outcome before preparing another intent.</p>}
    {!open ? <Button disabled={!support?.supported || full || blocked} onClick={openReview}>Save as patch</Button> : null}
    {!support ? <p role="status">Checking save-patch support on {hostName}…</p> : !support.supported ? <p role="status">{support.reason === 'update_selected_host' ? `Update ${hostName} to save as patch.` : `Save-patch support on ${hostName} is unconfirmed. No deletion was submitted.`}</p> : null}
    {open && session && <PatchIntent session={session} hostName={hostName} binding={binding} helpers={helpers} force={force} setHelpers={setHelpers} setForce={setForce} />}
  </section>;
}
function PatchIntent({ session, hostName, binding, helpers, force, setHelpers, setForce }: {
  session: DeletePatchControllerSession; hostName: string; binding: { life: { id: string }; current(): boolean; commands: DeletePatchControllerPort; files: DeletePatchControllerFiles };
  helpers: 'keep' | 'dispose'; force: boolean; setHelpers(value: 'keep' | 'dispose'): void; setForce(value: boolean): void;
}) {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot), selected = state.records.find(record => record.preview.commandId === state.selected);
  const remaining = useDeletePatchReviewTime(selected && session.reviewTime(selected.preview.commandId), !selected?.submitted);
  const locked = state.busy || !!selected && !selected.submitted && remaining > 0;
  return <>
    <p>The host must replay-check and retain both formats for every reviewed target before any removal. Limits: eight targets and 64 MiB of prepared outputs. Unsupported metadata, empty exports or changed sources are refused.</p>
    <label className="flex items-center justify-between gap-3 text-xs text-ctp-subtext0">Helpers <select className="min-w-0 rounded-md border border-surface-1 bg-surface-0 px-2 py-1 text-xs text-ctp-text disabled:opacity-50" aria-label="Patch helper choice" value={helpers} disabled={locked} onChange={event => setHelpers(event.target.value as 'keep' | 'dispose')}><option value="keep">Keep helpers</option><option value="dispose">Delete helpers and retain their work</option></select></label>
    <label className="flex items-start gap-2 text-xs text-ctp-subtext0"><input className="mt-0.5 shrink-0 accent-ctp-accent" type="checkbox" checked={force} disabled={locked} onChange={event => setForce(event.target.checked)} />Allow reviewed dirty or unpushed work after retention. Failed checks still refuse.</label>
    <DeletePatchReviewController hostLifetime={binding.life.id} hostName={hostName} session={session} commands={binding.commands} files={binding.files} choices={{ helpers, force }} current={binding.current} />
  </>;
}
