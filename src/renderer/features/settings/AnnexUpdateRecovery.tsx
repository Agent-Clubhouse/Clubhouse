import { useRef, useState } from 'react';
import type { UpdateRecovery, UpdateRecoveryAction } from '../../../shared/annex-update-recovery';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';

/** An incompatible snapshot never mounts the ordinary remote controls. */
export function AnnexUpdateRecovery({ fingerprint, name }: { fingerprint: string; name: string }) {
  const [state, setState] = useState<UpdateRecovery | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const act = async (action?: UpdateRecoveryAction) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError(null);
    try { setState(await window.clubhouse.annexClient.updateRecovery(fingerprint, action)); }
    catch (error) { /* telemetry-exempt: the host's answer is shown in the alert below */ setState(null); setError(error instanceof Error ? error.message : 'The host did not confirm the update action.'); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const approval = state?.approval;
  return <div className={`mt-2 space-y-2 ${textRole.compact}`} data-testid="annex-update-recovery">
    <Button disabled={busy} onClick={() => void act()}>View update recovery on {name}</Button>
    {error && <p role="alert">{error}</p>}
    {state && <>
      <p>{state.machine.name}: Clubhouse {state.update.currentVersion}. Supported Annex snapshots {state.snapshotVersions.min}–{state.snapshotVersions.max}.</p>
      <p>{state.update.reason || `Update: ${state.update.state}`}{state.update.availableVersion ? ` (${state.update.availableVersion})` : ''}</p>
      <Button disabled={busy} onClick={() => void act({ kind: 'check' })}>Check for update</Button>
      {state.update.state === 'ready' && !approval && !['pending_approval', 'waiting_for_idle', 'restarting'].includes(state.update.request?.state ?? '') && <Button disabled={busy} onClick={() => void act({ kind: 'request' })}>Request update on {state.machine.name}</Button>}
      {approval && <div className="space-y-2">
        <p>Install Clubhouse {approval.version} on {state.machine.name}. Restart now interrupts working agents and stops any that do not become idle; stopped agents will not resume. Restart when idle waits up to 30 minutes without interrupting agents.</p>
        <p>Working agents: {approval.workingAgents.map((a) => a.name).join(', ') || 'None'}{(approval.workingAgentCount ?? 0) > approval.workingAgents.length ? ` (and ${approval.workingAgentCount! - approval.workingAgents.length} more)` : ''}. Agent sessions resume, not interrupted turns.</p>
        {approval.answers.includes('allow_once') && <>
          <Button disabled={busy} onClick={() => void act({ kind: 'answer', requestId: approval.requestId, choice: 'allow_once', updateMode: 'now' })}>Restart now</Button>
          <Button disabled={busy} onClick={() => void act({ kind: 'answer', requestId: approval.requestId, choice: 'allow_once', updateMode: 'when_idle' })}>Restart when idle</Button>
        </>}
        {approval.answers.includes('decline') && <Button disabled={busy} onClick={() => void act({ kind: 'answer', requestId: approval.requestId, choice: 'decline' })}>Cancel update</Button>}
      </div>}
      {state.update.request && !approval && <p>Host update request: {state.update.request.state}. {state.update.request.error}</p>}
    </>}
  </div>;
}
