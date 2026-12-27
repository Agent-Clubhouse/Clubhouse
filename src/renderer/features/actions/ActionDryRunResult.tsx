import type { ActionDryRunReport } from '../../../shared/actions';
import { settingsHelp } from '../settings/SettingsLayout';

export function ActionDryRunResult({ busy, report }: { busy: boolean; report?: ActionDryRunReport }) {
  return <div role="status" aria-live="polite" aria-busy={busy}>
    {busy && <p className={settingsHelp}>Checking trigger and steps…</p>}
    {report && <div className="mt-4 rounded-md border border-surface-1 p-3 text-xs break-words">
      <h3 className="font-semibold text-ctp-text">Dry run results</h3>
      <p className="mt-1 text-ctp-subtext0">
        {report.trigger.wouldFire === true ? 'Would trigger. ' : report.trigger.wouldFire === false ? 'Would stay idle. ' : ''}
        {!report.enabled && 'The action is off. '}{report.trigger.detail}
      </p>
      <ol className="mt-2 list-decimal space-y-1 pl-4 text-ctp-text">
        {report.steps.map((step, index) => <li key={index}>{step.outcome === 'failed' && 'Blocked. '}{step.detail}</li>)}
      </ol>
    </div>}
  </div>;
}
