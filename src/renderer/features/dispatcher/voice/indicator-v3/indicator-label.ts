import type { IndicatorState } from '../indicator/indicator-state';

const LABELS: Record<IndicatorState, string> = {
  connecting: 'Voice call: connecting',
  idle: 'Voice call: waiting',
  think: 'Voice call: thinking',
  listen: 'Voice call: listening',
  speak: 'Voice call: speaking',
};

/**
 * What the indicator says, from the state, mute and attention only (never
 * levels), so the live region speaks only when one of those changes.
 */
export function indicatorLabel(state: IndicatorState, muted: boolean, approvalPending = false): string {
  const base = !muted ? LABELS[state] : state === 'listen' ? 'Voice call: microphone muted' : `${LABELS[state]}, microphone muted`;
  return approvalPending ? `${base}. Something needs you in Clubhouse.` : base;
}
