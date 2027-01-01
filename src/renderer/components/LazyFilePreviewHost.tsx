import { useEffect, type ReactNode } from 'react';
import { lazyView } from './lazy-view';
import { hasOpenModal } from './layers';
import { isTextInputTarget } from '../editing-keys';
import { useFilePreviewStore } from '../stores/filePreviewStore';

function PendingPreview({ children }: { children: ReactNode }) {
  const close = useFilePreviewStore((s) => s.close);
  const visible = useFilePreviewStore((s) => s.visible);
  useEffect(() => {
    if (!visible) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !hasOpenModal() && !isTextInputTarget(event.target)) close();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [close, visible]);
  return (
    <aside id="file-preview-panel" hidden={!visible} aria-label="File preview" className={`${visible ? 'flex' : ''} fixed right-0 bottom-0 z-raised items-center gap-3 p-3 border border-surface-1 bg-ctp-base text-xs`}>
      {children}
      <button type="button" onClick={close} className="text-ctp-link">Close</button>
    </aside>
  );
}

const FilePreviewHostContent = lazyView(
  'File preview',
  async () => (await import(/* webpackChunkName: "file-preview-host" */ './FilePreviewHost')).FilePreviewHost,
  <PendingPreview><span role="status">Loading…</span></PendingPreview>,
  (failure) => <PendingPreview>{failure}</PendingPreview>,
);

/** Loads the file preview chunk only once a file preview is opened (#4515). */
export function FilePreviewHost({ popout }: { popout?: boolean }) {
  const target = useFilePreviewStore((s) => s.target);
  return target ? <FilePreviewHostContent popout={popout} /> : null;
}

FilePreviewHost.preload = FilePreviewHostContent.preload;
