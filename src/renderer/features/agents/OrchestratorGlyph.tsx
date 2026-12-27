import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { glyphText, textRole } from '../../components/typography';
import { Tooltip } from '../../components/Tooltip';
import { getOrchestratorLabel } from './orchestrator-colors';
import { providerDescriptor } from '../../../shared/providers/descriptors';

/** A neutral 14px provider tile shared by the sidebar and agent views. */
export function OrchestratorGlyph({ orchestrator, details = [], focusable = true, showTooltip = true, variant = 'default', testId }: {
  orchestrator: string;
  details?: string[];
  /** Tree rows own keyboard focus and expose provider details in their hover card. */
  focusable?: boolean;
  showTooltip?: boolean;
  /** Row tiles must remain distinct from the selected row's surface-0 background. */
  variant?: 'default' | 'row';
  testId?: string;
}) {
  const all = useOrchestratorStore((s) => s.allOrchestrators);
  const name = getOrchestratorLabel(orchestrator, all);
  const letter = providerDescriptor(orchestrator)?.glyph ?? (name.charAt(0).toUpperCase() || '?');
  const glyph = (
    <span
      role="img"
      tabIndex={focusable ? 0 : undefined}
      aria-label={[name, ...details].join(', ')}
      data-testid={testId}
      className={`flex-shrink-0 w-3.5 h-3.5 rounded grid place-items-center ${variant === 'row' ? 'bg-surface-1' : 'bg-surface-0'} ${glyphText.provider} leading-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-ctp-accent`}
    >
      {letter}
    </span>
  );
  if (!showTooltip) return glyph;
  return (
    <Tooltip content={
      <span className="flex flex-col gap-0.5 wrap-anywhere">
        <span className={`${textRole.emphasis} text-ctp-text`}>{name}</span>
        {details.map((line) => <span key={line}>{line}</span>)}
      </span>
    }>
      {glyph}
    </Tooltip>
  );
}
