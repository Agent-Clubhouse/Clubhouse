import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { lazyView } from '../../components/lazy-view';
import { useChromeStore } from '../chromeStore';

/**
 * Esc and Cancel leave the page, as they do once it has loaded. Esc is handled
 * on the page, not the window, so closing a dialog over it doesn't close both.
 */
function FailedPage({ children }: { children: ReactNode }) {
  const close = useChromeStore((s) => s.closeNewAgent);
  const page = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { page.current?.focus(); }, []);
  return (
    <div
      ref={page}
      tabIndex={-1}
      className="flex flex-col items-center justify-center gap-2 h-full text-xs outline-none"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        close();
      }}
    >
      <div>{children}</div>
      <button type="button" className="px-2 py-1 rounded text-ctp-subtext0 hover:bg-surface-1 cursor-pointer" onClick={() => close()}>Cancel</button>
    </div>
  );
}

/** The New agent page, with the builder it can open, loads the first time it's shown (#4515). */
export const NewAgentPage = lazyView('New agent', async () => (await import('./NewAgentPage')).NewAgentPage, undefined, (failure) => <FailedPage>{failure}</FailedPage>);
