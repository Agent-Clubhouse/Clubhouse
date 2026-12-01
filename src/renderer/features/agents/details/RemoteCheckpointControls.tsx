import { useEffect, useRef, useState } from 'react';
import type { Agent } from '../../../../shared/types';
import { isCheckpointAdmission, isCheckpointReceipt, isCheckpointTarget, isCheckpointView } from '../../../../shared/remote-checkpoint-operation';
import type { CheckpointAdmission, CheckpointChange, CheckpointReceipt, CheckpointTarget, CheckpointView } from '../../../../shared/remote-checkpoint-operation';
import { Button } from '../../../components/Button';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { parseNamespacedId } from '../../../stores/remoteProjectStore';
import { useRemoteHumanLifetime } from '../../actions/remoteHumanLifetime';
import { ReviewedOperationError, describeReceipt, describeRefusal, runReviewedOperation, type ReviewedAdmission } from '../../remote/reviewed-operation';
import { CardNote } from './DetailsCard';

export interface CheckpointPort {
  read(host: string, target: CheckpointTarget): Promise<CheckpointView>;
  review(host: string, change: CheckpointChange): Promise<CheckpointAdmission>;
  submit(host: string, target: CheckpointTarget, admission: ReviewedAdmission): Promise<CheckpointReceipt>;
  status(host: string, target: CheckpointTarget, operation: string): Promise<CheckpointReceipt>;
}
const port: CheckpointPort = {
  read: (host, target) => window.clubhouse.annexClient.checkpointRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.checkpointReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.checkpointSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.checkpointOutcome(host, target, operation),
};
interface Intent { operation: string; sessionId: string; summary: CheckpointAdmission['summary']; receipt?: CheckpointReceipt }
/** Remounting may recover the original operation with a GET, but must never submit it again. */
const intents = new Map<string, Intent>();
export const clearCheckpointIntentsForTesting = () => intents.clear();
const unresolved = (intent?: Intent) => !!intent && (!intent.receipt || intent.receipt.state === 'pending' || intent.receipt.applied === null);
type Confirmation = { token: symbol; admission: CheckpointAdmission; conflicts: string[]; accept(): void; cancel(): void };
const count = (files: number) => `${files} ${files === 1 ? 'file' : 'files'}`;

export function CheckpointControls({ host, target, generation, connected, onChanged, api = port }: {
  host: string; target: CheckpointTarget; generation: string; connected: boolean; onChanged?: () => void; api?: CheckpointPort;
}) {
  const key = JSON.stringify([host, target.projectId, target.agentId]);
  const lifetime = JSON.stringify([key, generation, connected]);
  const owner = useRef({ lifetime, token: Symbol(), active: true });
  if (owner.current.lifetime !== lifetime) { owner.current.active = false; owner.current = { lifetime, token: Symbol(), active: true }; }
  const token = owner.current.token;
  const live = (candidate: symbol) => owner.current.active && owner.current.token === candidate;
  const [read, setRead] = useState<{ token: symbol; value: CheckpointView }>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const waiting = useRef<Confirmation | undefined>(undefined);
  const readEpoch = useRef(0);
  const [, render] = useState(0);
  const view = read?.token === token ? read.value : undefined;
  const intent = intents.get(key);
  const pending = unresolved(intent);
  const result = intent?.receipt?.state === 'settled' && intent.receipt.applied === true ? intent.receipt.result : undefined;
  const activeConfirmation = confirmation?.token === token ? confirmation : undefined;

  const readState = async (candidate = token) => {
    if (!live(candidate)) return;
    const epoch = ++readEpoch.current;
    try {
      const value = await api.read(host, target);
      if (!isCheckpointView(value, target)) throw new Error('Invalid checkpoint view');
      if (live(candidate) && epoch === readEpoch.current) setRead({ token: candidate, value });
    } catch {
      // telemetry-exempt: paths and private host errors do not enter this display.
      if (live(candidate) && epoch === readEpoch.current) { setRead(undefined); setError('Checkpoint controls are unavailable for this host or agent. Reconnect or update the host, then read again.'); }
    }
  };
  useEffect(() => {
    const context = owner.current.active ? owner.current : { lifetime, token: Symbol(), active: true };
    owner.current = context;
    setRead(undefined); setBusy(false); lock.current = false; setError(undefined); setMessage(undefined); setConfirmation(undefined);
    if (connected) void readState(context.token);
    return () => {
      if (waiting.current?.token === context.token) { waiting.current.cancel(); waiting.current = undefined; }
      context.active = false;
    };
  }, [lifetime]);

  const rememberReceipt = (operation: string, receipt: CheckpointReceipt) => {
    const original = intents.get(key);
    if (original?.operation === operation) intents.set(key, { ...original, receipt });
    render((value) => value + 1);
  };
  const apply = async (action: 'revert' | 'undo', force = false) => {
    if (lock.current || !connected || !view || unresolved(intents.get(key)) || !live(token)) return;
    if (action === 'revert' ? !view.canRevert : !view.canUndo) return;
    const candidate = token;
    const priorConflicts = force ? [...(intents.get(key)?.receipt?.result?.conflicts ?? [])] : [];
    lock.current = true; setBusy(true); setError(undefined); setMessage(undefined);
    let canceled = false;
    try {
      const { admission, receipt } = await runReviewedOperation({
        review: async () => {
          const change: CheckpointChange = { target, revision: view.revision, action, ...(force && { force: true }) };
          const admission = await api.review(host, change);
          if (!isCheckpointAdmission(admission, change) || admission.summary.turnId !== view.turn?.turnId) throw new Error('Invalid checkpoint review');
          if (!live(candidate)) throw new ReviewedOperationError(false);
          // Undo is one click locally. Revert and force retain the local confirmation, using the host's exact review.
          if (action === 'revert') await new Promise<void>((resolve, reject) => {
            const next: Confirmation = { token: candidate, admission, conflicts: priorConflicts,
              accept: () => { waiting.current = undefined; setConfirmation(undefined); resolve(); },
              cancel: () => { canceled = true; waiting.current = undefined; setConfirmation(undefined); reject(new ReviewedOperationError(false)); },
            };
            waiting.current = next; setConfirmation(next);
          });
          return admission;
        },
        submit: async (admission) => {
          const receipt = await api.submit(host, target, admission);
          if (!isCheckpointReceipt(receipt, target, admission.operation)) throw new Error('Unconfirmed checkpoint result');
          return receipt;
        },
        status: async (operation) => {
          const receipt = await api.status(host, target, operation);
          if (!isCheckpointReceipt(receipt, target, operation)) throw new Error('Unconfirmed checkpoint result');
          return receipt;
        },
        current: () => live(candidate),
        admitted: (admission) => {
          if (unresolved(intents.get(key))) throw new ReviewedOperationError(false);
          intents.set(key, { operation: admission.operation, sessionId: view.turn!.sessionId, summary: admission.summary });
        },
      });
      if (!live(candidate)) return;
      rememberReceipt(admission.operation, receipt);
      setMessage(describeReceipt(receipt, 'checkpoint'));
      if (receipt.state === 'settled' && receipt.applied !== null) {
        await readState(candidate);
        if (receipt.applied === true && live(candidate)) onChanged?.();
      }
    } catch (reason) {
      if (!live(candidate)) return;
      if (canceled) setMessage('Checkpoint change canceled. Nothing was submitted.');
      else if (reason instanceof ReviewedOperationError && reason.posted) {
        setError('The host did not confirm the checkpoint change. Check its original outcome; it will not be submitted again.');
        render((value) => value + 1);
      } else setError(`${describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, 'checkpoint')} Nothing was submitted.`);
    } finally { if (live(candidate)) { lock.current = false; setBusy(false); } }
  };
  const checkOriginal = async () => {
    const original = intents.get(key);
    if (!original || lock.current || !connected || !live(token)) return;
    const candidate = token;
    lock.current = true; setBusy(true); setError(undefined);
    try {
      const receipt = await api.status(host, target, original.operation);
      if (!isCheckpointReceipt(receipt, target, original.operation)) throw new Error('Unconfirmed checkpoint result');
      if (!live(candidate)) return;
      rememberReceipt(original.operation, receipt);
      setMessage(describeReceipt(receipt, 'checkpoint'));
      if (receipt.state === 'settled' && receipt.applied !== null) {
        await readState(candidate);
        if (receipt.applied === true && live(candidate)) onChanged?.();
      }
    } catch {
      if (live(candidate)) setError('The original checkpoint outcome is unavailable. Nothing was submitted again.');
    } finally { if (live(candidate)) { lock.current = false; setBusy(false); } }
  };
  const locked = busy || !connected || pending;
  const sameTurn = view?.turn?.turnId === intent?.summary.turnId && view?.turn?.sessionId === intent?.sessionId;
  return <div className="text-xs" data-testid="remote-checkpoint-controls">
    <div className="flex flex-wrap gap-2 pl-[33px] pr-3.5 py-1">
      <Button kind="quiet" disabled={locked || !view?.canRevert} onClick={() => { void apply('revert'); }}>Revert last turn…</Button>
      {view?.canUndo && <Button kind="quiet" disabled={locked} onClick={() => { void apply('undo'); }}>Undo revert</Button>}
      <Button kind="quiet" disabled={busy || !connected} onClick={() => { setError(undefined); void readState(); }}>Read checkpoint state</Button>
      {pending && <Button kind="quiet" disabled={busy || !connected} onClick={() => { void checkOriginal(); }}>Check original checkpoint outcome</Button>}
    </div>
    {!connected && <CardNote>Host offline. Checkpoint actions are unavailable.</CardNote>}
    {view && !view.canRevert && !view.canUndo && <CardNote>No checkpoint action is available for this host turn.</CardNote>}
    {activeConfirmation && <div className="pl-[33px] pr-3.5 py-2 flex flex-col gap-2 text-ctp-subtext0" data-testid="remote-checkpoint-confirm">
      <p>{activeConfirmation.admission.summary.force
        ? `Overwrite the ${activeConfirmation.conflicts.length} previously conflicting ${activeConfirmation.conflicts.length === 1 ? 'file' : 'files'} as part of this force revert? Current versions are backed up first; Undo revert brings them back.`
        : `Restore ${count(activeConfirmation.admission.summary.files)} to before the last turn? Current versions are backed up first, so you can undo.`}</p>
      {activeConfirmation.admission.summary.force && <>
        <p>Previously conflicting: {activeConfirmation.conflicts.join(', ')}.</p>
        <p>The host review covers {count(activeConfirmation.admission.summary.files)} in this checkpoint. Force can overwrite current edits across that reviewed scope.</p>
      </>}
      <p>Reviewed turn: {activeConfirmation.admission.summary.turnId}.</p>
      {activeConfirmation.admission.summary.shared && <p className="text-ctp-warning">Another agent was working in this folder during this turn. Its edits to these files are reverted too.</p>}
      <span className="flex gap-2"><Button kind="danger-solid" onClick={activeConfirmation.accept}>{activeConfirmation.admission.summary.force ? 'Overwrite' : 'Revert'}</Button><Button kind="ghost" onClick={activeConfirmation.cancel}>Cancel</Button></span>
    </div>}
    {result && <div className="pl-[33px] pr-3.5 py-1 flex flex-col gap-1 text-ctp-subtext0" data-testid="remote-checkpoint-result">
      <p>Original reviewed turn: {intent?.summary.turnId}.</p>
      <p>{intent?.summary.action === 'undo' ? 'Undid the revert: restored' : 'Reverted'} {count(result.reverted.length)} on the host.</p>
      {!!result.reverted.length && <p>Restored: {result.reverted.join(', ')}.</p>}
      {!!result.conflicts.length && <p>Changed since the {intent?.summary.action === 'undo' ? 'revert' : 'turn'} and left alone: {result.conflicts.join(', ')}. {intent?.summary.action === 'revert' && sameTurn && <button type="button" disabled={locked || !view?.canRevert} className="underline text-ctp-warning" onClick={() => { void apply('revert', true); }}>Overwrite those too…</button>}</p>}
      {!!result.skipped.length && <p>Could not be backed up and left alone: {result.skipped.join(', ')}.</p>}
    </div>}
    {error && <CardNote><span role="alert">{error}</span></CardNote>}
    {message && <CardNote><span role="status">{message}</span></CardNote>}
  </div>;
}

export function RemoteCheckpointControls({ agent, onChanged }: { agent: Agent; onChanged?: () => void }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId);
  const satellite = useAnnexClientStore((state) => state.satellites.find((host) => host.id === address?.satelliteId || host.fingerprint === address?.satelliteId));
  const humanLifetime = useRemoteHumanLifetime(satellite?.fingerprint ?? address?.satelliteId ?? '');
  const generation = JSON.stringify([humanLifetime, satellite?.id, satellite?.state, satellite?.connectionGeneration, satellite?.needsPairing]);
  if (!address || !project || project.satelliteId !== address.satelliteId || !isCheckpointTarget({ projectId: project.agentId, agentId: address.agentId })) return <CardNote>The selected agent and project do not identify the same host. Checkpoint actions are unavailable.</CardNote>;
  return <CheckpointControls host={address.satelliteId} target={{ projectId: project.agentId, agentId: address.agentId }} generation={generation}
    connected={satellite?.state === 'connected' && !satellite.needsPairing} onChanged={onChanged} />;
}
