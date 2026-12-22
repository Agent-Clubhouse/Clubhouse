/**
 * What the file viewers can show, shared by the Files tab and the Canvas File
 * Viewer card so the two never disagree (#5458).
 */
import type { ChatFilePreview } from '../../../shared/chat';
import { BINARY_EXTENSIONS, IMAGE_EXTENSIONS } from '../../plugins/builtin/files/file-icons';
import { isHtmlFile } from '../../utils/html-preview';

export const MAX_TEXT_SIZE = 1_000_000; // 1 MB
export const MAX_IMAGE_SIZE = 10_000_000; // 10 MB

/** PDF, zip, audio and video: shown from main's read-only preview, not decoded as text. */
const MEDIA_EXTENSIONS = new Set([
  'pdf', 'zip',
  'mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'flac', 'opus',
  'mp4', 'm4v', 'webm', 'mov', 'ogv',
]);

export type FileKind = 'text' | 'markdown' | 'html' | 'svg' | 'image' | 'media' | 'binary';

/** What a loaded file turned out to be. `preview` is a PDF, zip, audio or video. */
export type FileType = 'text' | 'markdown' | 'html' | 'svg' | 'image' | 'preview' | 'binary' | 'too-large';

export function getExtension(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function classifyFile(path: string): FileKind {
  const ext = getExtension(path);
  if (MEDIA_EXTENSIONS.has(ext)) return 'media';
  if (BINARY_EXTENSIONS.has(ext)) return 'binary';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (ext === 'svg') return 'svg';
  if (ext === 'md' || ext === 'mdx') return 'markdown';
  return isHtmlFile(path) ? 'html' : 'text';
}

/** Files with both a rendered Preview and an editable Source. */
export function hasSourceToggle(type: FileType | FileKind | string): boolean {
  return type === 'markdown' || type === 'html' || type === 'svg';
}

/** An SVG's Preview is drawn from its text, so every new text needs a new URL. */
export function svgDataUrl(text: string): string {
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(text)))}`;
}

/** How one viewer reads a file. Each call is for the file being loaded. */
export interface FileIO {
  /** Undefined when the size can't be known; the read then decides. */
  stat: () => Promise<{ size: number } | undefined>;
  readFile: () => Promise<string>;
  readBinary: () => Promise<string>;
  /** Main's read-only preview; absent where there is none (another computer's files). */
  preview?: () => Promise<ChatFilePreview | undefined>;
}

export interface LoadedContent {
  fileType: FileType;
  content: string;
  /** A data: URL, for an image or an SVG's Preview. */
  binaryData: string;
  /** For `preview`: the PDF, zip, audio or video. */
  media?: ChatFilePreview;
}

export async function loadFileContent(path: string, io: FileIO, textLimit: number): Promise<LoadedContent> {
  const loaded = (fileType: FileType, content = '', binaryData = ''): LoadedContent => ({ fileType, content, binaryData });
  const kind = classifyFile(path);
  switch (kind) {
    case 'binary':
      return loaded('binary');
    case 'media': {
      const media = await io.preview?.();
      if (media && (media.data || media.entries || media.text !== undefined || media.kind === 'zip')) {
        return { ...loaded('preview'), media };
      }
      return loaded(media?.tooLarge ? 'too-large' : 'binary');
    }
    case 'image': {
      const stat = await io.stat();
      if (stat && stat.size > MAX_IMAGE_SIZE) return loaded('too-large');
      return loaded('image', '', await io.readBinary());
    }
    case 'svg': {
      const text = await io.readFile();
      return loaded('svg', text, svgDataUrl(text));
    }
    case 'markdown':
      return loaded('markdown', await io.readFile());
    default: {
      const stat = await io.stat();
      if (stat && stat.size > textLimit) return loaded('too-large');
      return loaded(kind, await io.readFile());
    }
  }
}
