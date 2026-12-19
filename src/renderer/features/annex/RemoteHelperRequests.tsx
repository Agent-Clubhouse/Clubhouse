import { useRef, useState } from 'react';
import type { MobileHelperRequest, MobileReceipt } from '../../../shared/mobile-control';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { completedResult } from '../../services/remote-commands';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';

/** Human answers only. The host checks that each request is still pending and permitted. */
export function RemoteHelperRequests(props: { satelliteId: string; requesterId?: string }) {
  return <RemoteHelperAnswers key={`${props.satelliteId}:${props.requesterId ?? ''}`} {...props} />;
}

function RemoteHelperAnswers({ satelliteId, requesterId }: { satelliteId: string; requesterId?: string }) {
  const satellite = useAnnexClientStore((state) => state.satellites.find((sat) => sat.id === satelliteId));
  const requests = satellite?.snapshot?.helperRequests ?? [];
  const [answered, setAnswered] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<MobileHelperRequest | null>(null);
  const connected = satellite?.state === 'connected';
  const pending = requests.filter((request) => !answered.has(request.requestId) && (!requesterId || request.requester.agentId === requesterId));

  const decide = async (request: MobileHelperRequest, approve: boolean, force = false) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(request.requestId); setError(null);
    try {
      const receipt = await window.clubhouse.annexClient.helperAnswer(satelliteId, request.requestId, approve ? 'approve' : 'decline', force || undefined);
      completedResult(receipt as MobileReceipt);
      setAnswered((previous) => new Set([...previous, request.requestId]));
    } catch (failure) {
      // telemetry-exempt: host refusals and disconnect errors are shown inline; the request stays visible to retry.
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { inFlight.current = false; setBusy(null); }
  };
  if (!pending.length && !error) return null;
  return <section className="space-y-2 text-sm" aria-label="Helper requests" data-testid="remote-helper-requests">
    <h3 className="font-medium">Helper requests on {satellite?.alias || 'the selected computer'}</h3>
    {!connected && <p role="status">Reconnect to answer these requests. They may have changed on the host.</p>}
    {error && <p role="alert" className="text-ctp-error">{error}</p>}
    {pending.map((request) => <div key={request.requestId} className="border border-surface-1 rounded p-2 space-y-2" data-testid={`remote-helper-${request.requestId}`}>
      <p>{request.summary}</p>
      <p className="text-xs text-ctp-subtext0">Requested by {request.requester.name}</p>
      {request.start && <p className="whitespace-pre-wrap">{request.start.task}</p>}
      {request.startWarning && <p role="status">{request.startWarning.message}</p>}
      {request.dispose && <p>{request.dispose.uncommittedFiles} uncommitted files, {request.dispose.unpushedCommits} unpushed commits{request.dispose.unmergedCommits === null ? '' : `, ${request.dispose.unmergedCommits} unmerged commits`}.</p>}
      {request.dispose?.checkError && <p role="status">{request.dispose.checkError}</p>}
      <div className="flex gap-2">
        <Button disabled={!connected || !!busy || (request.kind === 'dispose' && request.dispose?.canDispose !== true)} onClick={() => {
          if (request.kind === 'dispose' && request.dispose?.workAtRisk) setConfirmation(request);
          else void decide(request, true);
        }}>{request.kind === 'start' ? 'Approve start' : 'Approve disposal'}</Button>
        <Button disabled={!connected || !!busy} onClick={() => void decide(request, false)}>Decline</Button>
      </div>
    </div>)}
    <ConfirmDestructiveAction open={!!confirmation} title={`Dispose ${confirmation?.helper.name ?? 'helper'}?`}
      description="The host reports work that could be lost. Dispose this helper anyway?" confirmLabel="Dispose anyway"
      onCancel={() => setConfirmation(null)} onConfirm={() => { const request = confirmation; setConfirmation(null); if (request) void decide(request, true, true); }} />
  </section>;
}
