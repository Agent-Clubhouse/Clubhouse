import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';

// Presentation measurements only; call ownership and priority stay in the pills.
const useUtilityExtent = create<{ calls: Record<string, number> }>(() => ({ calls: {} }));

export function utilityBottom(composerTop: number, viewportHeight: number, callExtent = 0) {
  return Math.min(Math.max(16, viewportHeight - 16), Math.max(16, viewportHeight - composerTop + 12, callExtent ? callExtent + 8 : 0));
}

/** One positioning policy for call and feedback surfaces, below modal gates. */
export function BottomRightUtility({ children, callId }: { children: ReactNode; callId?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const callExtent = useUtilityExtent((s) => callId ? 0 : Math.max(0, ...Object.values(s.calls)));
  const [bottom, setBottom] = useState(16);
  const [viewportHeight, setViewportHeight] = useState(window.innerHeight);
  useLayoutEffect(() => {
    const measure = () => {
      const node = ref.current;
      if (!node) return;
      let top = window.innerHeight;
      const bounds = node.getBoundingClientRect();
      document.querySelectorAll<HTMLElement>('[data-testid="chat-composer"], [data-testid="wake-composer"]').forEach((composer) => {
        const rect = composer.getBoundingClientRect();
        if (rect.height && rect.right > bounds.left && rect.left < bounds.right) top = Math.min(top, rect.top);
      });
      setViewportHeight(window.innerHeight);
      const nextBottom = utilityBottom(top, window.innerHeight, callExtent);
      setBottom(nextBottom);
      if (callId) {
        // Publish distance from viewport bottom to the occupied call top,
        // including this call's own composer clearance (which may differ
        // from the narrower feedback surface's clearance).
        const height = nextBottom + Math.min(bounds.height, Math.max(0, window.innerHeight - nextBottom - 16));
        useUtilityExtent.setState((s) => s.calls[callId] === height ? s : { calls: { ...s.calls, [callId]: height } });
      }
    };
    const resize = new ResizeObserver(measure);
    resize.observe(document.body);
    if (ref.current) resize.observe(ref.current);
    document.querySelectorAll('[data-testid="chat-composer"], [data-testid="wake-composer"]').forEach((el) => resize.observe(el));
    const mutations = new MutationObserver(() => {
      document.querySelectorAll('[data-testid="chat-composer"], [data-testid="wake-composer"]').forEach((el) => resize.observe(el));
      measure();
    });
    mutations.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', measure);
    measure();
    return () => {
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener('resize', measure);
      if (callId) useUtilityExtent.setState((s) => { const next = { ...s.calls }; delete next[callId]; return { calls: next }; });
    };
  }, [callId, callExtent]);
  return <div ref={ref} data-utility={callId ? 'call' : 'feedback'} className="fixed right-4 z-raised max-w-[calc(100vw-32px)]" style={{ bottom, maxHeight: Math.max(0, viewportHeight - bottom - 16), overflowY: 'auto' }}>{children}</div>;
}
