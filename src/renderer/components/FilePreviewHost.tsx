import { useEffect, useState } from 'react';
import type { ChatFilePreview } from '../../shared/chat';
import { isHtmlPreviewMetadataPath } from '../../shared/html-preview';
import { FileIcon, ImageIcon, XIcon } from '../features/agents/chat/icons';
import { formatSize } from '../features/agents/chat/rich/file-chip-matching';
import { PreviewBody } from '../features/agents/chat/rich/FileChips';
import { revealLabel } from '../features/agents/chat/rich/media';
import { useFilePreviewStore } from '../stores/filePreviewStore';
import { isFileScopeDenied } from '../utils/file-preview';
import { Button } from './Button';
import { FilePreviewPanel } from './FilePreviewPanel';

/** Download only the complete snapshot already supplied by the host. No further file access. */
function download(preview: ChatFilePreview) {
  const blob = new Blob([(preview.data ?? preview.text) as BlobPart], { type: 'application/octet-stream' });
  const link = document.createElement('a');
  link.download = preview.name.split(/[\\/]/).pop() || 'download';
  link.href = URL.createObjectURL(blob);
  try {
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
}

function PreviewActions({ path, preview, allowLocalFiles }: { path: string; preview: ChatFilePreview; allowLocalFiles: boolean }) {
  const [message, setMessage] = useState<string>();
  const complete = !preview.tooLarge && !preview.truncated
    && (preview.data ? preview.data.byteLength === preview.size : preview.text !== undefined);
  const copyText = complete && preview.text !== undefined;
  const act = async (action: 'copy' | 'download' | 'open' | 'reveal') => {
    setMessage(undefined);
    try {
      if (action === 'copy') {
        await navigator.clipboard.writeText(copyText ? preview.text : path);
        setMessage(copyText ? 'Text copied' : 'Path copied');
      } else if (action === 'download' && complete) {
        download(preview);
      } else if (allowLocalFiles && action === 'open') {
        await window.clubhouse.file.openInEditor(path);
      } else if (allowLocalFiles && action === 'reveal') {
        await window.clubhouse.file.showInFolder(path);
      }
    } catch (err) {
      // telemetry-exempt: keep private paths and clipboard failures in the viewer.
      setMessage(isFileScopeDenied(err) ? 'This action is unavailable outside allowed folders.' : `Couldn’t ${action} this file.`);
    }
  };
  return (
    <footer className="shrink-0 border-t border-surface-0 bg-ctp-mantle px-2 py-2">
      {message && <div role="status" className="pb-1 text-xs text-ctp-subtext0">{message}</div>}
      <div role="group" aria-label="File actions" className="flex flex-wrap items-center gap-1 [&>button]:px-2!">
        <Button kind="quiet" onClick={() => void act('copy')}>{copyText ? 'Copy text' : 'Copy path'}</Button>
        {complete && <Button kind="quiet" onClick={() => void act('download')}>Download</Button>}
        {allowLocalFiles && <>
          <Button kind="quiet" onClick={() => void act('reveal')}>{revealLabel()}</Button>
          <Button className="ml-auto" title="Open in external editor" onClick={() => void act('open')}>Open</Button>
        </>}
      </div>
    </footer>
  );
}

/** A scratch file needs no project registration, and never gets an editable API. */
export function FilePreviewHost({ popout }: { popout?: boolean }) {
  const target = useFilePreviewStore((s) => s.target);
  const close = useFilePreviewStore((s) => s.close);
  const [loaded, setLoaded] = useState<{ target: typeof target; path?: string; preview?: ChatFilePreview; error?: string } | null>(null);
  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    // A remote chat's file comes from its host (#4668); a local one from this computer.
    const read = target.agentId
      ? window.clubhouse.chat.readFilePreview(target.agentId, target.path).then((preview) => ({ path: target.path, preview }))
      : window.clubhouse.file.preview(target.path);
    read.then(
      ({ path, preview }) => { if (!cancelled) setLoaded({ target, path, preview }); },
      // telemetry-exempt: the error is shown locally, never exported.
      (err: unknown) => { if (!cancelled) setLoaded({ target, error: err instanceof Error ? err.message : 'This file is not available.' }); },
    );
    return () => { cancelled = true; };
  }, [target]);
  if (!target) return null;
  const current = loaded?.target === target ? loaded : null;
  const preview = current?.preview;
  const path = current?.path ?? target.path;
  const name = preview?.name ?? path.split(/[\\/]/).pop();
  const allowLocalFiles = !target.agentId;
  const selectedPath = [target.selectedPath, target.path].find(value => value && isHtmlPreviewMetadataPath(value));
  const Icon = preview?.kind === 'image' ? ImageIcon : FileIcon;
  return (
    <FilePreviewPanel close={close} popout={popout}>
      <header className="shrink-0 border-b border-surface-0 bg-ctp-mantle px-3 pb-2 pt-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Icon size={16} aria-hidden="true" className="shrink-0 text-ctp-subtext0" />
          <h2 className="truncate text-[13px] font-semibold" title={name}>{name}</h2>
          <span className="max-w-[55%] shrink-0 truncate rounded-md border border-surface-1 bg-surface-0 px-1.5 py-0.5 text-[11px] text-ctp-subtext1">
            {allowLocalFiles ? 'Read-only' : '(Read-only, on the other computer)'}
          </span>
          <Button kind="quiet" className="ml-auto" icon={<XIcon />} aria-label="Close" title="Close (Esc)" onClick={close} />
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-ctp-subtext0">
          <span className="truncate select-text" title={path}>{path}</span>
          {preview && <span className="ml-auto shrink-0 tabular-nums">{formatSize(preview.size)}</span>}
        </div>
      </header>
      <div className="flex flex-col flex-1 min-h-0 min-w-0 overflow-auto
        [&_.help-content_pre]:bg-ctp-mantle! [&_.help-content_pre]:border [&_.help-content_pre]:border-surface-0
        [--hljs-attribute:rgb(var(--ctp-warning))] [--hljs-string:rgb(var(--ctp-success))] [--hljs-number:rgb(var(--ctp-emphasis,var(--ctp-text)))]">
        {current?.error ? <div role="alert" className="p-4 break-words text-xs text-ctp-error">{current.error}</div>
          : preview ? <PreviewBody allowHtmlPreview={allowLocalFiles} preview={preview} target={{ ...target, path }}
            htmlTarget={selectedPath ? { path, selectedPath } : undefined}
            showOpenHint={false} allowLocalFiles={allowLocalFiles} />
            : <div role="status" className="m-auto text-xs text-ctp-subtext0">Loading…</div>}
      </div>
      {preview && <PreviewActions path={path} preview={preview} allowLocalFiles={allowLocalFiles} />}
    </FilePreviewPanel>
  );
}
