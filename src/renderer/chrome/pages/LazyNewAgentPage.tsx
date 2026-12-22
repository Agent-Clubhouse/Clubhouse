import { useEffect, type ReactNode } from 'react';
import { lazyView } from '../../components/lazy-view';
import { useChromeStore } from '../chromeStore';

/** Esc and Cancel leave the page, as they do once it has loaded. */
function FailedPage({ children }: { children: ReactNode }) {
  const close = useChromeStore((s) => s.closeNewAgent);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [close]);
  return (
    <div className="flex flex-col items-center justify-center gap-2 h-full text-xs">
      <div>{children}</div>
      <button type="button" className="px-2 py-1 rounded text-ctp-subtext0 hover:bg-surface-1 cursor-pointer" onClick={() => close()}>Cancel</button>
    </div>
  );
}

/** The New agent page, with the builder it can open, loads the first time it's shown (#4515). */
export const NewAgentPage = lazyView('New agent', async () => (await import('./NewAgentPage')).NewAgentPage, undefined, (failure) => <FailedPage>{failure}</FailedPage>);
