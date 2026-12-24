import React from 'react';
import { Button } from '../../../components/Button';
import { Tooltip } from '../../../components/Tooltip';

/** A 28px icon button in a card's header, with a tooltip and an accessible name. `d` is its 24px-grid stroke path. */
export function CardToolbarButton({ label, d, onClick }: { label: string; d: string; onClick: () => void }) {
  return (
    <Tooltip content={label}>
      <Button
        kind="quiet"
        aria-label={label}
        onClick={onClick}
        icon={(
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={d} />
          </svg>
        )}
      />
    </Tooltip>
  );
}
