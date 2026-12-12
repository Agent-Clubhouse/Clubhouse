import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';

// Presentation measurements only; call ownership and priority stay in the pills.
const useUtilityHeight = create<{ calls: Record<string, number> }>(() => ({ calls: {} }));

export function utilityBottom(composerTop: number, viewportHeight: number, callHeight = 0) {
  return Math.max(16, viewportHeight - composerTop + 12) + (callHeight ? callHeight + 8 : 0);
}

/** One positioning policy for call and feedback surfaces, below modal gates. */
export function BottomRightUtility({ children, callId }: { children: ReactNode; callId?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const callHeight = useUtilityHeight((s) => callId ? 0 : Math.max(0, ...Object.values(s.calls)));
  const [bottom, setBottom] = useState(16);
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
      setBottom(utilityBottom(top, window.innerHeight, callHeight));
      if (callId) {
        const height = bounds.height;
        useUtilityHeight.setState((s) => s.calls[callId] === height ? s : { calls: { ...s.calls, [callId]: height } });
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
      if (callId) useUtilityHeight.setState((s) => { const next = { ...s.calls }; delete next[callId]; return { calls: next }; });
    };
  }, [callId, callHeight]);
  return <div ref={ref} data-utility={callId ? 'call' : 'feedback'} className="fixed right-4 z-raised max-w-[calc(100vw-32px)]" style={{ bottom, maxHeight: `calc(100vh - ${bottom + 16}px)`, overflowY: 'auto' }}>{children}</div>;
}
