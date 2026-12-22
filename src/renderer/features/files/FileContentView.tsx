/**
 * The one place a file's content is drawn, for the Files tab, the Canvas File
 * Viewer card and the chat file preview (#5458). Each host keeps its own frame
 * and classes. The editor and main's read-only preview are passed in, since
 * each host drives them differently.
 */
import type { ReactNode } from 'react';
import type { ChatFilePreview } from '../../../shared/chat';
import type { HtmlPreviewTarget } from '../../../shared/html-preview';
import { HtmlPreview } from '../../components/HtmlPreview';
import { ZipListingPreview } from '../../components/ZipListingPreview';
import { MarkdownPreview } from '../../plugins/builtin/files/MarkdownPreview';
import { PdfPreview } from '../agents/chat/rich/PdfPreview';
import { svgDataUrl, type FileType } from './file-kind';

export type FileViewHost = 'tab' | 'card' | 'chat-preview';

export type FileView =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'binary' | 'too-large'; action?: ReactNode }
  | { kind: 'markdown'; content: string; allowLocalFiles: boolean; allowLocalImages?: boolean }
  | { kind: 'html'; content: string; identity: string; target: HtmlPreviewTarget; partial?: boolean }
  | { kind: 'image' | 'video' | 'audio'; src: string; alt?: string }
  | { kind: 'pdf'; data: Uint8Array }
  | { kind: 'zip'; preview: ChatFilePreview }
  /** A source editor, or main's read-only preview (`PreviewBody`). */
  | { kind: 'slot'; node: ReactNode };

/**
 * The rendered view of a loaded file, or null when its source belongs in the
 * host's editor (plain text, or Source mode).
 */
export function renderedFileView(
  file: { fileType: FileType | string; content: string; binaryData: string },
  mode: 'preview' | 'source',
  options: { alt: string; identity: string; target: HtmlPreviewTarget; allowLocalFiles: boolean },
): FileView | null {
  if (file.fileType === 'image') return { kind: 'image', src: file.binaryData, alt: options.alt };
  if (mode !== 'preview') return null;
  switch (file.fileType) {
    case 'svg':
      return { kind: 'image', src: file.binaryData || svgDataUrl(file.content), alt: options.alt };
    case 'markdown':
      return { kind: 'markdown', content: file.content, allowLocalFiles: options.allowLocalFiles };
    case 'html':
      return { kind: 'html', content: file.content, identity: options.identity, target: options.target };
    default:
      return null;
  }
}

const UNSHOWABLE_TEXT = { binary: 'Cannot display binary file', 'too-large': 'File too large to display' };

export function FileContentView({ host, view }: { host: FileViewHost; view: FileView }) {
  // The tab wraps what it draws in its own flex child; the others draw it bare.
  const framed = (node: ReactNode, className: string) => (host === 'tab' ? <div className={className}>{node}</div> : <>{node}</>);
  const chat = host === 'chat-preview';
  switch (view.kind) {
    case 'loading':
      return <div className="flex-1 flex items-center justify-center text-ctp-subtext0 text-xs">Loading&hellip;</div>;
    case 'error':
      return host === 'tab'
        ? <div role="alert" className="p-4 text-xs text-ctp-error">{view.message}</div>
        : <div className="flex-1 flex items-center justify-center text-ctp-error text-xs">{view.message}</div>;
    case 'binary':
    case 'too-large':
      return (
        <div className="flex flex-col items-center justify-center flex-1 text-ctp-subtext0 gap-3">
          <p className="text-xs">{UNSHOWABLE_TEXT[view.kind]}</p>
          {view.action}
        </div>
      );
    case 'markdown':
      return framed(<MarkdownPreview content={view.content} allowLocalFiles={view.allowLocalFiles} allowLocalImages={view.allowLocalImages} />, 'flex-1 min-h-0 overflow-auto');
    case 'html':
      return framed(<HtmlPreview partial={view.partial} content={view.content} identity={view.identity} target={view.target} />, 'flex-1 min-h-0 overflow-auto');
    case 'image':
      return chat
        ? <div className="flex-1 min-h-0 flex items-center justify-center bg-ctp-crust p-2"><img src={view.src} alt={view.alt ?? ''} className="max-w-full max-h-[340px] object-contain" data-testid="chat-file-preview-image" /></div>
        : <div className="flex items-center justify-center flex-1 p-4 overflow-auto"><img src={view.src} alt={view.alt ?? ''} className="max-w-full max-h-full object-contain" /></div>;
    case 'video':
      return <div className="flex-1 min-h-0 flex items-center justify-center bg-ctp-crust"><video src={view.src} controls className="max-w-full max-h-[340px]" data-testid="chat-file-preview-video" /></div>;
    case 'audio':
      return <div className="p-4"><audio src={view.src} controls className="w-full" data-testid="chat-file-preview-audio" /></div>;
    case 'pdf':
      return <PdfPreview data={view.data} />;
    case 'zip':
      return <ZipListingPreview preview={view.preview} />;
    case 'slot':
      return framed(view.node, 'flex-1 min-h-0');
  }
}
