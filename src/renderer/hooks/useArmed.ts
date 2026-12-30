import { useEffect, useState } from 'react';

/**
 * False for a moment after `active` turns true. A final confirm button stays disabled that long, so the second
 * click of a double-click on the button before it can't confirm.
 */
export function useArmed(active: boolean, delayMs = 800): boolean {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setArmed(true), delayMs);
    return () => {
      clearTimeout(timer);
      setArmed(false);
    };
  }, [active, delayMs]);
  return active && armed;
}
