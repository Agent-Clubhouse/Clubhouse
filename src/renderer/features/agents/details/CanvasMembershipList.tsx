import { textRole } from '../../../components/typography';
import type { CanvasHit } from './agent-canvases';
import { useId, type ReactNode } from 'react';

/** The same membership rows for local and host-read Details. Jump only changes this view. */
export function CanvasMembershipList({ hits, onJump, unavailable, secondary }: { hits: CanvasHit[]; onJump: (hit: CanvasHit) => void; unavailable?: (hit: CanvasHit) => string | null; secondary?: (hit: CanvasHit, index: number) => ReactNode }) {
  const descriptionId = useId();
  return <ul className="flex flex-col" aria-label="Canvas memberships">{hits.map((c, index) => {
    const reason = unavailable?.(c);
    const reasonId = `${descriptionId}-${index}-unavailable`;
    return <li key={`${c.scope}:${c.canvasId}:${c.viewId}`}>
      <button type="button" onClick={() => onJump(c)} disabled={!!reason} title={reason ?? undefined} aria-describedby={reason ? reasonId : undefined}
        aria-label={`${c.name} ${c.scope === 'app' ? 'Home' : 'Project'} ${reason ? 'Unavailable' : 'Jump'}`}
        className="w-[calc(100%-28px)] ml-[22px] h-[30px] flex items-center gap-2 pl-3 pr-2.5 rounded-md text-left hover:bg-surface-0 disabled:opacity-60"
        data-testid="details-canvas-row">
        <span className={`${textRole.label} truncate`}>{c.name}</span>
        <span className={`${textRole.help} whitespace-nowrap`}>{c.scope === 'app' ? 'Home' : 'Project'}</span>
        <span className={`ml-auto ${textRole.compact} text-ctp-accent`}>{reason ? 'Unavailable' : 'Jump'}</span>
      </button>
      {reason && <p id={reasonId} className={`pl-[33px] pr-3.5 ${textRole.help}`}>{reason}</p>}
      {secondary?.(c, index)}
    </li>;
  })}</ul>;
}
