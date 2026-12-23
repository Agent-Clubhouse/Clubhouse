import { useCallback, useEffect, useRef, useState } from 'react';

/** How long the slide-out stays after the pointer leaves, so it can move from the rail into it. */
const LEAVE_DELAY_MS = 150;

/** Whether a collapsed side panel's slide-out shows: while the pointer is on its rail or on the slide-out itself. */
export function useRailHover() {
  const [hovered, setHovered] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onEnter = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setHovered(true);
  }, []);

  const onLeave = useCallback(() => {
    timerRef.current = setTimeout(() => setHovered(false), LEAVE_DELAY_MS);
  }, []);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  return { hovered, setHovered, onEnter, onLeave };
}
