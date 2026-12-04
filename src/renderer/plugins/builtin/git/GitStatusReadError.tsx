import React from 'react';
import type { GitInfo } from '../../../../shared/types';

export function GitStatusReadError({ reason, onRetry }: { reason: NonNullable<GitInfo['statusError']>; onRetry: () => void }) {
  const detail = {
    timeout: 'The Git read timed out.',
    too_large: 'Git status exceeded the read limit.',
    failed: 'Git could not complete the read.',
  }[reason];
  return <div role="alert" className="p-3 text-xs text-ctp-warning">
    <p>Couldn't read git status.</p>
    <p>{detail}</p>
    <button type="button" aria-label="Retry git status" className="mt-1 underline" onClick={onRetry}>Retry</button>
  </div>;
}
