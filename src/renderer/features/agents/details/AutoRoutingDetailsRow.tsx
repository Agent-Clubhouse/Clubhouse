import { useBusy } from '../../../hooks/useSaving';
import {
  formatAutoSwitchSummary,
  normalizeDurableAgentAutoRouting,
} from '../../../../shared/agent-auto-routing';
import { providerDescriptor } from '../../../../shared/providers/descriptors';
import type { DurableAgentConfig, DurableConfigUpdates } from '../../../../shared/types';
import { textRole } from '../../../components/typography';
import { Toggle } from '../../../components/Toggle';
import { Button } from '../../../components/Button';
import { CardRow } from './DetailsCard';

function providerLabel(id: string): string {
  return providerDescriptor(id)?.displayName ?? id;
}

/**
 * Plain Agent Details row showing Auto routing status, last switch reason,
 * and the same Pause switching option as Agent Settings and a Pin action (#4766 PR 2).
 */
export function AutoRoutingDetailsRow({
  config,
  onUpdate,
}: {
  config: DurableAgentConfig | null | undefined;
  onUpdate?: (updates: DurableConfigUpdates) => Promise<void>;
}) {
  const { busy, error, run } = useBusy();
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
    await run(() => onUpdate(patch), () => 'Couldn’t save that change. Try again.');
  };

  return (
    <CardRow label="Auto routing" labelWidth="wide" testId="details-auto-routing">
      <span className="flex flex-col gap-1">
        <span>{statusLine}</span>
        {error && <span className={textRole.error} role="alert">{error}</span>}
        {lastSwitch && (
          <span className={textRole.caption} data-testid="details-auto-routing-reason">
            {formatAutoSwitchSummary(lastSwitch)}
          </span>
        )}
        {auto?.enabled && onUpdate && (
          <span className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <label className="flex items-center gap-1.5">
              <Toggle
                aria-label="Pause switching"
                checked={paused}
                disabled={busy}
                onChange={(next) => void apply({ autoRouting: { ...auto, paused: next } })}
                data-testid="details-auto-routing-pause"
              />
              Pause switching
            </label>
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
