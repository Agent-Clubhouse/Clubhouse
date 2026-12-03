import { useEffect, useRef, useState } from 'react';
import type { ManagedRestartStatus } from '../../../shared/managed-agents-types';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { remoteHumanLifetime, useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { wakeDurableAgent } from '../agents/wake-durable-agent';
import { openAgentSettingsOn } from '../agents/agentSettingsPages';
import type { RestartTarget } from './restart';

const known = (v: boolean | null) => v === true ? 'Yes' : v === false ? 'No' : 'Not confirmed';
const pending = (v: boolean | null) => v === true ? 'Waiting for a start' : v === false ? 'No recorded difference' : 'Not confirmed';
const provider = { confirmed: 'Confirmed by provider', not_in_report: 'Missing from provider report', none_assigned: 'None assigned', not_confirmed: 'Not confirmed' };
export const retryableRestart = (s: ManagedRestartStatus) => s.observation === 'current' && s.managed === true && s.running === true && s.runningMatchesDesired === false && s.receiptAvailable && s.receipt?.outcome === 'failed';
export const startableRestart = (s: ManagedRestartStatus) => s.observation === 'current' && s.managed === true && s.running === false && s.receiptAvailable && s.receipt?.outcome !== 'requested';

/** Inspection never retries. Each recovery click obtains new host evidence before using an existing action. */
export function RestartStatusDialog({ target, onClose, onRetry }: { target: RestartTarget; onClose: () => void; onRetry: (fresh: boolean) => void }) {
  const address = parseNamespacedId(target.agentId);
  const lifetime = useRemoteHumanLifetime(address?.satelliteId ?? '');
  const [value, setValue] = useState<ManagedRestartStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const sequence = useRef(0);
  const operation = useRef<object | null>(null);
  const current = () => alive.current && (!address || remoteHumanLifetime(address.satelliteId) === lifetime);
  const read = async () => {
    const seq = ++sequence.current;
    try {
      const result = await window.clubhouse.managed.restartStatus(target.projectPath, target.agentId);
      if (!current() || seq !== sequence.current) return null;
      if (!result.ok || result.value?.version !== 1) throw new Error('Unavailable');
      setValue(result.value); setError(null);
      return result.value;
    } catch {
      // telemetry-exempt: fixed content-free failure; a failed read authorizes no recovery action.
      if (current() && seq === sequence.current) { setValue(null); setError('Restart status is unavailable. No recovery action was taken. Read again or inspect the saved setup.'); }
      return null;
    }
  };
  useEffect(() => {
    alive.current = true;
    setValue(null); setError(null); setBusy(false); operation.current = null;
    void read();
    return () => { alive.current = false; sequence.current++; };
    // A caller keys the dialog by target. A changed host connection retires all old reads.
  }, [target.projectPath, target.agentId, lifetime]);
  const recover = async (kind: 'retry' | 'start') => {
    if (operation.current || !current()) return;
    const attempt = {};
    operation.current = attempt; setBusy(true);
    try {
      const fresh = await read();
      if (!fresh || !current()) return;
      if (kind === 'retry' && retryableRestart(fresh) && fresh.receipt?.fresh === value?.receipt?.fresh) { onClose(); onRetry(fresh.receipt!.fresh); return; }
      if (kind === 'start' && startableRestart(fresh)) {
        if (address) await useAnnexClientStore.getState().sendAgentWake(address.satelliteId, address.agentId);
        else {
          const project = useProjectStore.getState().projects.find(p => p.path === target.projectPath);
          const agent = useAgentStore.getState().agents[target.agentId];
          if (!project || !agent || agent.projectId !== project.id || agent.kind !== 'durable') throw new Error('Target changed');
          await wakeDurableAgent(project.id, project.path, target.agentId, 'new');
        }
        if (current()) await read();
      } else setError('The target or prior outcome changed. Read the current status before choosing another action.');
    } catch {
      // telemetry-exempt: do not expose provider/native errors or suggest an automatic retry.
      if (current()) { setError('Recovery was not confirmed. Read the status before taking another action.'); setValue(null); }
    } finally {
      if (operation.current === attempt) { operation.current = null; if (current()) setBusy(false); }
    }
  };
  return <Modal open title={`Restart status for ${target.agentName}`} onClose={onClose} width="w-[520px]" testId="managed-restart-status"
    footer={<><Button onClick={onClose}>Close</Button><Button onClick={() => { void read(); }}>Read status again</Button></>}>
    <div className="flex flex-col gap-3 text-xs text-ctp-subtext0">
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">Waiting for recovery acknowledgement. You can read status again or close this view.</p>}
      {!value && !error && <p role="status">Reading the selected host's lifecycle evidence…</p>}
      {value && <>
        {value.observation !== 'current' && <p role="status">{value.observation === 'changed' ? 'The runtime changed during this read. Its current state is not confirmed.' : 'Complete activation evidence is unavailable. Known observations below do not authorize a retry.'}</p>}
        {value.receipt?.outcome === 'requested' && <p role="status">Restart outcome is unresolved. It may be waiting or interrupted. Do not start or retry until the outcome is known.</p>}
        <table className="w-full text-left"><tbody>
          <tr><th className="font-normal py-1">Latest receipt</th><td>{!value.receiptAvailable ? 'Unavailable' : value.receipt?.outcome ?? 'None recorded'}</td></tr>
          {value.receipt && <><tr><th className="font-normal py-1">Requested (UTC)</th><td>{value.receipt.requestedAt}</td></tr><tr><th className="font-normal py-1">Finished (UTC)</th><td>{value.receipt.finishedAt ?? 'Not recorded'}</td></tr></>}
          {value.receipt && <tr><th className="font-normal py-1">Requested session</th><td>{value.receipt.fresh ? 'New conversation' : 'Resume where the current CLI permits'}</td></tr>}
          <tr><th className="font-normal py-1">Saved setup recorded</th><td>{known(value.saved)}</td></tr>
          <tr><th className="font-normal py-1">Materialized setup</th><td>{value.materialized === 'matches' ? 'Matches desired setup' : value.materialized === 'different' ? 'Differs from desired setup' : value.materialized === 'failed' ? 'Delivery failed' : 'Not confirmed'}</td></tr>
          <tr><th className="font-normal py-1">Current runtime</th><td>{value.running === true ? 'Running' : value.running === false ? 'Stopped' : 'Not confirmed'}</td></tr>
          <tr><th className="font-normal py-1">Running launch matches saved setup</th><td>{known(value.runningMatchesDesired)}</td></tr>
          <tr><th className="font-normal py-1">Provider loaded instructions</th><td>Not confirmed</td></tr>
          <tr><th className="font-normal py-1">Provider loaded skills</th><td>{provider[value.provider.skills]}</td></tr>
          <tr><th className="font-normal py-1">Provider loaded MCP tools</th><td>{provider[value.provider.mcpTools]}</td></tr>
          <tr><th className="font-normal py-1">Access change</th><td>{pending(value.waiting.access)}</td></tr>
          <tr><th className="font-normal py-1">Context change</th><td>{pending(value.waiting.context)}</td></tr>
          <tr><th className="font-normal py-1">Model change</th><td>{pending(value.waiting.model)}</td></tr>
          <tr><th className="font-normal py-1">Other setup changes</th><td>{pending(value.waiting.other)}</td></tr>
        </tbody></table>
        <p>A completed restart records lifecycle completion. File delivery and a running process do not confirm what the provider loaded. Saved changes remain saved after a failure.</p>
        {value.running === true && <p>You can close this view and keep using the current runtime. Its setup and provider evidence are shown separately.</p>}
        {value.running === true && value.runningMatchesDesired === true && <p>The recorded running launch matches the saved setup. Read provider evidence again; missing confirmation alone does not call for another restart.</p>}
        {retryableRestart(value) && <Button disabled={busy} onClick={() => { void recover('retry'); }}>{value.receipt?.fresh ? 'Retry with a new session after a fresh check' : 'Retry restart after a fresh check'}</Button>}
        {startableRestart(value) && <Button disabled={busy} onClick={() => { void recover('start'); }}>Start a new session after a fresh check</Button>}
      </>}
      <Button disabled={busy} onClick={() => { onClose(); openAgentSettingsOn(target.agentId, 'preview'); }}>Inspect saved setup</Button>
    </div>
  </Modal>;
}
