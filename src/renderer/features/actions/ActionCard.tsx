/**
 * An action's card (#2953): the whole action, its status line, what to fix,
 * and its recent runs. Run now, Edit, turn on or off, delete.
 */

import { useEffect, useState } from 'react';
import {
  MISSED_RUN_LABELS,
  OVERLAP_LABELS,
  describeStep,
  describeLimits,
  describeTrigger,
  type ActionRun,
  type ActionDryRunReport,
  type ActionView,
} from '../../../shared/actions';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { Modal } from '../../components/Modal';
import { Toggle } from '../../components/Toggle';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { describeRouting } from '../../../shared/helper-routing';
import { openAgent } from '../agents/helpers/orchestration-hooks';
import { settingsError, settingsHelp } from '../settings/SettingsLayout';
import { actionTitle, ownerLabel, useActionChange, useActionNames } from './useActions';
import { useActionsApi, useActionsHost } from './ActionsSurface';
import { ActionDryRunResult } from './ActionDryRunResult';
import { OutcomeDot, outcomeWords, formatWhen } from './ActionOutcome';

/** The status line: on or off, with the reason Clubhouse turned it off. */
export function statusLine(a: ActionView): string {
  if (!a.enabled) return a.offReason ?? 'Off';
  if (a.running) return 'On, running now';
  return a.nextRunAt ? `On, next run ${formatWhen(a.nextRunAt)}` : 'On';
}

function RunRow({ run }: { run: ActionRun }) {
  const host = useActionsHost();
  const { names, agents } = useActionNames();
  const projectOf = (id: string) => agents.find((a) => a.id === id)?.projectId;
  return (
    <li className="py-2 border-t border-surface-0 text-xs" data-testid="action-run">
      <div className="flex items-center gap-2">
        <OutcomeDot outcome={run.outcome} />
        <span className="text-ctp-text">{outcomeWords(run.outcome)}</span>
        <span className="text-ctp-overlay1">{formatWhen(run.startedAt)}</span>
        {run.endedAt !== undefined && run.endedAt > run.startedAt && (
          <span className="text-ctp-overlay1">took {Math.max(1, Math.round((run.endedAt - run.startedAt) / 1000))}s</span>
        )}
      </div>
      <div className="text-ctp-overlay1 mt-0.5 pl-3.5">
        {run.trigger.kind === 'manual' ? 'Run now' : run.trigger.detail ?? (run.trigger.kind === 'schedule' ? 'On schedule' : 'Triggered')}
        {run.chain.length > 0 && `, set off by ${run.chain.length === 1 ? 'another action' : `${run.chain.length} other actions`}`}
      </div>
      {run.reason && <div className="text-ctp-subtext1 mt-0.5 pl-3.5">{run.reason}</div>}
      {run.steps.length > 0 && (
        <ul className="pl-3.5 mt-0.5">
          {run.steps.map((s, i) => {
            const project = s.agentId ? (s.projectId ?? projectOf(s.agentId)) : undefined;
            return (
              <li key={i} className="text-ctp-overlay1">
                {s.detail}
                {s.routing && <div>Auto chose {s.routing.resolved.provider}. {describeRouting(s.routing)}</div>}
                {s.delivery === 'queued' && (
                  <div>The action fired. The message was queued, not confirmed delivered.</div>
                )}
                {s.delivery === 'uncertain' && (
                  <div>Delivery could not be confirmed. Do not assume it was or wasn’t received.</div>
                )}
                {!host && s.agentId && project && (
                  <>
                    {' '}
                    <button type="button" className="text-ctp-accent hover:underline cursor-pointer" onClick={() => openAgent(project, s.agentId!)}>
                      Open {names.agent(s.agentId) ?? 'agent'}
                    </button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

export function ActionCard({ action, onClose, onEdit }: { action: ActionView; onClose: () => void; onEdit: () => void }) {
  const api = useActionsApi();
  const { names } = useActionNames();
  const [runs, setRuns] = useState<ActionRun[] | null>(null);
  const { error, setError, change } = useActionChange();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dryRun, setDryRun] = useState<ActionDryRunReport>();
  const [dryRunError, setDryRunError] = useState<string>();
  const [previewing, setPreviewing] = useState(false);

  const preview = async () => {
    if (!api.dryRun) return;
    setPreviewing(true);
    setDryRun(undefined);
    setDryRunError(undefined);
    try {
      setDryRun(await api.dryRun(action.id));
    } catch (err) {
      // telemetry-exempt: read-only preview errors are displayed on the card
      setDryRunError(ipcErrorMessage(err));
    } finally {
      setPreviewing(false);
    }
  };

  useEffect(() => {
    let live = true;
    setRuns(null);
    setError(null);
    const load = () => {
      api.history(action.id).then((r) => { if (live) { setRuns(r); setError(null); } }).catch((err: unknown) => {
        // telemetry-exempt: background history read on card mount/refresh, not a user-initiated action; shown on card
        if (live) setError(ipcErrorMessage(err));
      });
    };
    load();
    const off = api.onChanged(load);
    return () => { live = false; off(); };
  }, [action.id, api]);

  const t = action.trigger;
  return (
    <Modal
      open
      onClose={onClose}
      title={actionTitle(action, names)}
      width="w-[560px] max-w-[calc(100vw-1rem)]"
      testId="action-card"
      footer={(
        <>
          <Button kind="danger" className="mr-auto" onClick={() => setConfirmDelete(true)}>Delete</Button>
          {api.dryRun && <Button kind="ghost" title="Preview what would happen. Nothing runs." disabled={previewing} onClick={() => void preview()}>Dry run</Button>}
          <Button kind="ghost" onClick={() => { void change('action_run', () => api.runNow(action.id, action)); }}>Run now</Button>
          <Button kind="primary" onClick={onEdit}>Edit</Button>
        </>
      )}
    >
      <div className="max-h-[65vh] overflow-y-auto pr-1 text-[13px]">
        <div className="flex items-center gap-3">
          <Toggle checked={action.enabled} aria-label="Action on"
            onChange={(on) => { void change('action_toggle', () => api.setEnabled(action.id, on, action)); }} />
          <span className="text-ctp-text" data-testid="action-card-status">{statusLine(action)}</span>
        </div>
        <ActionDryRunResult busy={previewing} report={dryRun?.actionId === action.id ? dryRun : undefined} />
        {dryRunError && <div role="alert" className={settingsError}>{dryRunError}</div>}
        {action.problem && (
          <div className="mt-2 text-xs text-ctp-subtext1">
            Last run couldn’t finish: {action.problem} Fix it or edit the action. It stays on and will run again.
          </div>
        )}

        <dl className="mt-4 grid grid-cols-[minmax(5rem,25%)_minmax(0,1fr)] gap-y-2 break-words text-xs">
          <dt className="text-ctp-overlay1">When</dt>
          <dd className="text-ctp-text">{describeTrigger(t, names)}</dd>
          {describeLimits(action) && (
            <>
              <dt className="text-ctp-overlay1">Limits</dt>
              <dd className="text-ctp-text">{describeLimits(action)}</dd>
            </>
          )}
          {t.kind === 'schedule' && (
            <>
              <dt className="text-ctp-overlay1">Missed times</dt>
              <dd className="text-ctp-text">{MISSED_RUN_LABELS[t.missed]}</dd>
            </>
          )}
          <dt className="text-ctp-overlay1">Steps</dt>
          <dd className="text-ctp-text">
            <ol className="list-decimal pl-4">
              {action.steps.map((s, i) => (
                <li key={i}>
                  {describeStep(s, names)}
                  {'prompt' in s && s.prompt && <div className="text-ctp-overlay1 whitespace-pre-wrap">{s.prompt}</div>}
                  {'text' in s && s.text && <div className="text-ctp-overlay1 whitespace-pre-wrap">{s.text}</div>}
                </li>
              ))}
            </ol>
          </dd>
          <dt className="text-ctp-overlay1">If still running</dt>
          <dd className="text-ctp-text">{OVERLAP_LABELS[action.overlap]}</dd>
          <dt className="text-ctp-overlay1">Owned by</dt>
          <dd className="text-ctp-text">{ownerLabel(action.owner, names)}{action.owner.kind !== 'user' && ` (runs count toward ${ownerLabel(action.owner, names)}’s usage)`}</dd>
        </dl>

        {actionTitle(action, names) !== action.name && (
          <details className={`${settingsHelp} mt-3`}><summary>Details</summary><p className="break-all mt-1">Saved name: {action.name}</p></details>
        )}
        <h3 className="text-[13px] font-semibold text-ctp-text mt-5">Recent runs</h3>
        <div className={`${settingsHelp} mb-1`}>The last 10 runs within 72 hours.</div>
        {runs === null && !error && <div className={settingsHelp}>Loading…</div>}
        {runs?.length === 0 && <div className={settingsHelp}>No runs yet.</div>}
        {runs && runs.length > 0 && <ul>{runs.map((r) => <RunRow key={r.id} run={r} />)}</ul>}
        {error && <div role="alert" className={`${settingsError} mt-3`}>{error}</div>}
      </div>
      <ConfirmDestructiveAction
        open={confirmDelete}
        title="Delete this action?"
        description={`“${actionTitle(action, names)}” will stop running. Its history goes too.`}
        confirmLabel="Delete"
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => { setConfirmDelete(false); void change('action_delete', () => api.delete(action.id, action)).then((ok) => { if (ok) onClose(); }); }}
      />
    </Modal>
  );
}
