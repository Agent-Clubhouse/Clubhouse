import { useState } from 'react';
import {
  formatAutoSwitchSummary,
  normalizeDurableAgentAutoRouting,
} from '../../../../shared/agent-auto-routing';
import { providerDescriptor } from '../../../../shared/providers/descriptors';
import type { DurableAgentConfig, DurableConfigUpdates } from '../../../../shared/types';
import { Button } from '../../../components/Button';
import { CardRow } from './DetailsCard';

function providerLabel(id: string): string {
  return providerDescriptor(id)?.displayName ?? id;
}

/**
 * Plain Agent Details row showing Auto routing status, last switch reason,
 * and live Pause/Resume + Pin controls (#4766 PR 2).
 */
export function AutoRoutingDetailsRow({
  config,
  onUpdate,
}: {
  config: DurableAgentConfig | null | undefined;
  onUpdate?: (updates: DurableConfigUpdates) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const auto = normalizeDurableAgentAutoRouting(config?.autoRouting);
  const lastSwitch = config?.lastAutoSwitch;

  if (!auto?.enabled && !lastSwitch) return null;

  const paused = auto?.paused === true;
  const orderText = auto?.providerOrder?.length
    ? auto.providerOrder.map(providerLabel).join(' → ')
    : null;
  const statusLine = auto?.enabled
    ? [paused ? 'Paused' : 'On', orderText].filter(Boolean).join(' · ')
    : 'Off';

  const apply = async (patch: DurableConfigUpdates) => {
    if (!onUpdate) return;
    setBusy(true);
    setError(false);
    try {
      await onUpdate(patch);
    } catch {
      // telemetry-exempt: shown inline in the row.
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <CardRow label="Auto routing" labelWidth="wide" testId="details-auto-routing">
      <span className="flex flex-col gap-1">
        <span>{statusLine}</span>
        {error && <span className="text-xs text-ctp-error" role="alert">Couldn’t save that change. Try again.</span>}
        {lastSwitch && (
          <span className="text-xs text-ctp-subtext0" data-testid="details-auto-routing-reason">
            {formatAutoSwitchSummary(lastSwitch)}
          </span>
        )}
        {auto?.enabled && onUpdate && (
          <span className="flex items-center gap-1.5 pt-0.5">
            <Button
              kind="ghost"
              disabled={busy}
              onClick={() => void apply({ autoRouting: { ...auto, paused: !paused } })}
              data-testid="details-auto-routing-pause"
            >
              {paused ? 'Resume' : 'Pause'}
            </Button>
            <Button
              kind="ghost"
              disabled={busy}
              onClick={() => void apply({ autoRouting: { ...auto, enabled: false, paused: false } })}
              data-testid="details-auto-routing-pin"
            >
              Pin
            </Button>
          </span>
        )}
      </span>
    </CardRow>
  );
}
