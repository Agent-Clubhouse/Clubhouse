import type { PreviewUnavailableReason } from '../../../../../shared/received-artifact-previews';
import type { HtmlPreviewTarget } from '../../../../../shared/html-preview';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { readThen } from '../../../../hooks/useRead';
import { createPortal } from 'react-dom';
import type { ChatFilePreview } from '../../../../../shared/chat';
import { LAYER_PORTAL_ATTR } from '../../../../components/layers';
import { Button } from '../../../../components/Button';
import { useAgentStore } from '../../../../stores/agentStore';
import { isRemoteAgentId, isRemoteProjectId } from '../../../../stores/remoteProjectStore';
import { FileContentView } from '../../../files/FileContentView';
import { isHtmlFile } from '../../../../utils/html-preview';
import { languageFromPath, ReadOnlyMonacoEditor } from '../../../../plugins/builtin/canvas/ReadOnlyMonacoEditor';
import { rendererLog } from '../../../../plugins/renderer-logger';
import { openActiveAgentPanelFile } from '../../../../chrome/agentPanelChatBridge';
import {
  COL_ATTR, FILE_ATTR, LINE_ATTR, PATH_ATTR, FileChipContext, FilePreviewContext, formatSize, useFileChips,
} from './file-chip-matching';
import { dataUrlOf, revealLabel } from './media';

// ── Preview ───────────────────────────────────────────────────────────────

interface Target { path: string; line?: number; col?: number; kind: string; anchor: DOMRect; anchorEl: Element }

/** Minimum anchor shift (px) that counts as the transcript actually scrolling away. */
const ANCHOR_SCROLL_CLOSE_PX = 8;

function isScrollableAncestor(scrollTarget: EventTarget | null, anchorEl: Element): boolean {
  if (!scrollTarget) return false;
  if (scrollTarget === window || scrollTarget === document) return true;
  return scrollTarget instanceof Node && scrollTarget.contains(anchorEl);
}

function hasLayoutRect(rect: DOMRect): boolean {
  return rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0;
}

function anchorMovedPx(initial: DOMRect, anchorEl: Element): number | null {
  if (!anchorEl.isConnected) return Infinity;
  const current = anchorEl.getBoundingClientRect();
  if (!hasLayoutRect(initial) && !hasLayoutRect(current)) return null;
  return Math.max(Math.abs(current.top - initial.top), Math.abs(current.left - initial.left));
}

function scrollTargetKind(scrollTarget: EventTarget | null): 'window' | 'document' | 'stream' | 'code' | 'ancestor' {
  if (scrollTarget === window) return 'window';
  if (scrollTarget === document) return 'document';
  if (scrollTarget instanceof Element) {
    if (scrollTarget.getAttribute('data-testid') === 'chat-stream') return 'stream';
    if (scrollTarget.tagName === 'PRE') return 'code';
  }
  return 'ancestor';
}

/** `:line` or `:line:col`, as the chip wrote it. */
function locationSuffix(target: Target): string {
  if (target.line === undefined) return '';
  return target.col !== undefined ? `:${target.line}:${target.col}` : `:${target.line}`;
}

const POPOVER_W = 560;
const POPOVER_H = 420;

interface PreviewBodyProps {
  preview: ChatFilePreview & { previewUnavailableReason?: PreviewUnavailableReason };
  target: Pick<Target, 'path' | 'line' | 'col'>;
  showOpenHint?: boolean;
  allowLocalFiles?: boolean;
  allowHtmlPreview?: boolean;
  identity?: string;
  htmlTarget?: HtmlPreviewTarget;
}

export function PreviewBody(props: PreviewBodyProps) {
  const agentId = useFileChips();
  return <PreviewBodyContent key={`${agentId ?? ''}:${props.identity ?? props.target.path}`} {...props} />;
}

function PreviewBodyContent({ preview, target, showOpenHint = true, allowLocalFiles = false, allowHtmlPreview = false, identity, htmlTarget }: PreviewBodyProps) {
  const agentId = useFileChips();
  const [mode, setMode] = useState<'preview' | 'source'>(target.line !== undefined ? 'source' : 'preview');
  const [src, setSrc] = useState<string | null>(null);
  /** The preview whose bytes wouldn't encode: that one shows a fixed message, not Loading. */
  const [encodeFailedFor, setEncodeFailedFor] = useState<typeof preview | null>(null);
  useEffect(() => {
    // A PDF's bytes go to pdf.js, not a data: URL.
    if (!preview.data || !preview.mimeType || preview.kind === 'pdf' || preview.kind === 'other') return;
    let cancelled = false;
    // A failure also drops what an earlier load drew, so it isn't left up as if it were current.
    // telemetry-exempt: a preview that won't encode shows a fixed message; the error and the bytes go nowhere.
    void dataUrlOf({ mimeType: preview.mimeType, data: preview.data }).then((v) => { if (!cancelled) setSrc(v); }, () => { if (!cancelled) { setSrc(null); setEncodeFailedFor(preview); } });
    return () => { cancelled = true; };
  }, [preview]);
  if (preview.kind === 'zip') return <FileContentView host="chat-preview" view={{ kind: 'zip', preview }} />;
  if (preview.kind === 'text' && preview.text !== undefined) {
    if (!preview.text && !preview.truncated && !target.line) {
      return <div role="status" className="m-auto p-4 text-xs text-ctp-subtext0">This file is empty.</div>;
    }
    const markdown = preview.mimeType ? preview.mimeType === 'text/markdown' : languageFromPath(target.path) === 'markdown';
    const html = allowHtmlPreview && preview.previewUnavailableReason !== 'html_preview_unavailable' && isHtmlFile(target.path);
    const rendered = markdown || html;
    const lines = preview.text.split('\n').length;
    // Past the end of what's shown: the editor stops at its last line, and this says why.
    const past = (!rendered || mode === 'source') && target.line !== undefined && target.line > lines;
    const note = past && preview.truncated
      ? `Line ${target.line} is past the first ${formatSize(preview.text.length)} shown here.${showOpenHint ? ' Open it in Files to go there.' : ''}`
      : past ? `Line ${target.line} is past the end of this file, which has ${lines} lines.`
        : preview.truncated ? `Showing the first ${formatSize(preview.text.length)}.${showOpenHint ? ' Open it in Files to see the rest.' : ''}` : null;
    return (
      <div className="flex flex-col min-h-0 min-w-0 flex-1">
        {rendered && <div className="flex shrink-0 px-3 py-1.5 border-b border-surface-0 bg-ctp-mantle">
          <div className="inline-flex items-center gap-0.5 rounded-lg border border-surface-0 bg-ctp-base p-0.5" role="group" aria-label={html ? 'HTML view' : 'Markdown view'}>
            {(['preview', 'source'] as const).map((value) => <Button
              key={value}
              kind={mode === value ? 'ghost' : 'quiet'}
              className={`focus-ring h-6 ${mode === value ? 'bg-surface-0 text-ctp-text' : ''}`}
              aria-pressed={mode === value}
              onClick={() => setMode(value)}
            >{value === 'preview' ? 'Preview' : 'Source'}</Button>)}
          </div>
        </div>}
        <div className="flex-1 min-h-0 overflow-hidden" data-testid="chat-file-preview-text">
          <FileContentView host="chat-preview" view={html && mode === 'preview'
            ? { kind: 'html', partial: !!preview.truncated, content: preview.text, identity: identity ?? target.path, target: htmlTarget ?? { path: target.path, agentId: agentId ?? undefined } }
            : markdown && mode === 'preview'
              ? { kind: 'markdown', content: preview.text, allowLocalFiles, allowLocalImages: false }
              : { kind: 'slot', node: <ReadOnlyMonacoEditor value={preview.text} filePath={target.path} {...(target.line !== undefined && { reveal: { line: target.line, ...(target.col !== undefined && { column: target.col }) } })} /> }} />
        </div>
        {note && <div className="shrink-0 px-3 py-1 text-[11.5px] text-ctp-subtext0 border-t border-surface-0" data-testid="chat-file-preview-note">{note}</div>}
      </div>
    );
  }
  if (src && (preview.kind === 'image' || preview.kind === 'video' || preview.kind === 'audio')) {
    return <FileContentView host="chat-preview" view={{ kind: preview.kind, src, alt: preview.name }} />;
  }
  if (preview.kind === 'pdf' && preview.data) return <FileContentView host="chat-preview" view={{ kind: 'pdf', data: preview.data }} />;
  if (preview.data && encodeFailedFor === preview) {
    return <div className="p-4 text-[12.5px] text-ctp-subtext0" data-testid="chat-file-preview-unavailable">This file can&apos;t be previewed here.</div>;
  }
  if (preview.data && preview.kind !== 'other') return <div className="p-4 text-[12.5px] text-ctp-overlay1">Loading…</div>;
  return (
    <div className="p-4 text-[12.5px] text-ctp-subtext0" data-testid="chat-file-preview-none">
      {preview.tooLarge ? 'This file is too large to preview here.' : 'No preview for this kind of file.'}
    </div>
  );
}

function FilePreviewPopover({ agentId, target, onClose }: { agentId: string; target: Target; onClose: () => void }) {
  const projectId = useAgentStore((s) => s.agents[agentId]?.projectId);
  const remote = isRemoteAgentId(agentId);
  const allowLocalFiles = !remote && !!projectId && !isRemoteProjectId(projectId);
  const el = useRef<HTMLDivElement>(null);
  // Focus moves into the preview and back to the chip when it closes.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    el.current?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const [preview, setPreview] = useState<ChatFilePreview | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  // A failed read is shown in the popover.
  useEffect(() => readThen(() => window.clubhouse.chat.readFilePreview(agentId, target.path), setPreview, () => setPreview(null)), [agentId, target.path]);
  useEffect(() => {
    const openedAt = performance.now();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    const onDown = (e: MouseEvent) => { if (el.current && !el.current.contains(e.target as Node)) onClose(); };
    // It's placed by the chip: dismiss only when a scrollable ancestor of the chip
    // moves it away (ignoring unrelated scrollers, queued 0-delta scrolls from open,
    // and sub-threshold settle shifts).
    const onScroll = (e: Event) => {
      if (!el.current || (e.target instanceof Node && el.current.contains(e.target))) return;
      if (target.anchorEl.isConnected && !isScrollableAncestor(e.target, target.anchorEl)) return;
      const moved = anchorMovedPx(target.anchor, target.anchorEl);
      if (moved !== null && moved < ANCHOR_SCROLL_CLOSE_PX) return;
      rendererLog('app:chat', 'debug', 'File preview dismissed by scroll', {
        meta: {
          targetKind: scrollTargetKind(e.target),
          movedPx: moved === null ? -1 : Number.isFinite(moved) ? Math.round(moved) : -2,
          elapsedMs: Math.round(performance.now() - openedAt),
        },
      });
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [onClose, target.anchor, target.anchorEl]);
  const act = async (action: 'open' | 'reveal') => {
    try {
      const result = await window.clubhouse.chat.fileAction(agentId, target.path, action);
      if (action === 'open' && result) {
        if (openActiveAgentPanelFile(target.path, target.line, target.col, agentId)) { onClose(); return; }
        // Loaded on use: the bridge pulls in most of the app's stores.
        const { handleProtocolAction } = await import('../../../../app-event-bridge');
        // The location stays here: main only resolves which project holds the file.
        handleProtocolAction((result.kind === 'open-file' || result.kind === 'open-file-not-found') && target.line !== undefined
          ? { ...result, line: target.line, ...(target.col !== undefined && { column: target.col }) }
          : result);
        onClose();
      }
    } catch {
      // telemetry-exempt: shown in the popover.
      setError(action === 'open' ? "Couldn't open the file" : "Couldn't show the file");
    }
  };
  const width = Math.min(POPOVER_W, window.innerWidth - 24);
  const left = Math.max(12, Math.min(target.anchor.left, window.innerWidth - width - 12));
  const below = target.anchor.bottom + 6 + POPOVER_H <= window.innerHeight;
  const top = below ? target.anchor.bottom + 6 : Math.max(12, target.anchor.top - 6 - POPOVER_H);
  const name = preview?.name ?? target.path.split(/[\\/]/).pop() ?? target.path;
  return createPortal(
    <div
      ref={el}
      role="dialog"
      tabIndex={-1}
      aria-label={`Preview of ${name}`}
      data-testid="chat-file-preview"
      data-file-preview=""
      {...{ [LAYER_PORTAL_ATTR]: '' }}
      style={{ left, top, width, height: POPOVER_H }}
      className="fixed z-dropdown flex flex-col rounded-lg border border-surface-1 bg-ctp-mantle shadow-lg overflow-hidden outline-none"
    >
      <div className="flex items-center gap-2 h-9 px-3 border-b border-surface-0 text-[12.5px] min-w-0">
        <span className="font-medium text-ctp-text flex-shrink-0">{name}</span>
        <span className="font-mono text-xs text-ctp-overlay1 truncate min-w-0" title={target.path}>{target.path}{locationSuffix(target)}</span>
        {preview && <span className="ml-auto text-[11.5px] text-ctp-overlay0 flex-shrink-0">{formatSize(preview.size)}</span>}
      </div>
      {preview === undefined && <div className="p-4 text-[12.5px] text-ctp-overlay1 flex-1">Loading…</div>}
      {preview === null && <div className="p-4 text-[12.5px] text-ctp-subtext0 flex-1">This file is no longer available.</div>}
      {/* A remote chat's file is read on its host (#4668): no HTML preview, which loads the file here, and no Open or Reveal, which act on this computer. */}
      {preview && <PreviewBody preview={preview} target={target} allowLocalFiles={allowLocalFiles} allowHtmlPreview={!remote} />}
      <div className="flex items-center gap-2 px-3 py-2 border-t border-surface-0">
        {error && <span className="mr-auto text-[12px] text-ctp-error" role="alert">{error}</span>}
        <span className="ml-auto" />
        {remote ? <span className="text-[11.5px] text-ctp-overlay1">On the other computer (read-only)</span> : <>
          <Button kind="ghost" onClick={() => void act('open')}>Open in Files</Button>
          <Button kind="ghost" onClick={() => void act('reveal')}>{revealLabel()}</Button>
        </>}
      </div>
    </div>,
    document.body,
  );
}

function chipOf(target: EventTarget | null): Element | null {
  const chip = target instanceof Element ? target.closest(`[${FILE_ATTR}]`) : null;
  // A chip inside a link is the link's: it doesn't open a preview as well.
  return chip && !chip.closest('a') ? chip : null;
}

/**
 * File chips for a transcript: provides the agent to the text pass and opens
 * a chip's preview on click or Enter. Without `agentId` (rich content off) it
 * renders its children and nothing else.
 */
export function FileChipProvider({ agentId, children }: { agentId: string | null; children: ReactNode }) {
  const [target, setTarget] = useState<Target | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const openPath = useCallback((path: string, kind: string, anchor: Element) => {
    setTarget({ path, kind, anchor: anchor.getBoundingClientRect(), anchorEl: anchor });
  }, []);
  if (!agentId) return <>{children}</>;
  const open = (chip: Element) => {
    const path = chip.getAttribute(PATH_ATTR);
    if (!path) return;
    const line = Number(chip.getAttribute(LINE_ATTR));
    const col = Number(chip.getAttribute(COL_ATTR));
    setTarget({
      path,
      kind: chip.getAttribute(FILE_ATTR) ?? 'other',
      anchor: chip.getBoundingClientRect(),
      anchorEl: chip,
      ...(line >= 1 && { line, ...(col >= 1 && { col }) }),
    });
  };
  return (
    <FileChipContext.Provider value={agentId}>
    <FilePreviewContext.Provider value={openPath}>
      <div
        className="contents"
        onClick={(e) => { const chip = chipOf(e.target); if (chip) { e.preventDefault(); open(chip); } }}
        onKeyDown={(e) => { const chip = chipOf(e.target); if (chip && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(chip); } }}
      >
        {children}
      </div>
      {target && <FilePreviewPopover agentId={agentId} target={target} onClose={close} />}
    </FilePreviewContext.Provider>
    </FileChipContext.Provider>
  );
}
