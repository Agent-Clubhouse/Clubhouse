/** Reads only an authorized immutable stage; no paths, transfer, Save or renderer actions. */
import { CHAT_MEDIA_MAX_BYTES, CHAT_FILE_PREVIEW_PDF_MAX_BYTES, mediaDimensions, sniffMediaType } from '../../shared/chat/media';
import { RECEIVED_ARTIFACT_PREVIEW_LIMITS as LIMITS, type NativeReceivedArtifactPreview } from '../../shared/received-artifact-previews';
import type { ArtifactDetectedType } from '../../shared/handoff-artifacts';
import { isZipHeader, readZipListing, ZipPreviewBusyError } from './zip-preview';

export interface ArtifactPreviewSource {
  name: string; size: number; reportedType: ArtifactDetectedType;
  read(offset: number, length: number): Promise<Uint8Array>;
  current(): void;
}
export class ArtifactPreviewNotReadyError extends Error {
  constructor() { super('artifact_not_ready'); }
}
const htmlName = (name: string) => /\.(?:html?|xhtml|xht|svg)$/i.test(name);
const expectedNameKind = (name: string) => /\.(?:png|jpe?g|gif|webp)$/i.test(name) ? 'image'
  : /\.zip$/i.test(name) ? 'zip' : /\.pdf$/i.test(name) ? 'pdf' : /\.(?:txt|md|markdown|html?|xhtml|xht|svg|json|csv)$/i.test(name) ? 'text' : undefined;
const textMime = (name: string, text: string): string => {
  // Inspect the entire already-bounded shown text, including markup after a Markdown heading or code fence.
  if (htmlName(name) || /<(?:!--|[!?][a-z]|\/?[a-z][a-z0-9:-]*(?:[\s/>]|$))/i.test(text)) return 'text/html';
  return /\.(?:md|markdown)$/i.test(name) ? 'text/markdown' : 'text/plain';
};
let active = 0;
export const unstagedPreviewMetadata = (source: Pick<ArtifactPreviewSource, 'name' | 'size' | 'reportedType'>): NativeReceivedArtifactPreview => ({
  kind: 'other', name: source.name, size: source.size, reportedType: source.reportedType, tooLarge: true, previewUnavailableReason: 'preview_staging_limit',
});
export async function readArtifactPreviewContent(source: ArtifactPreviewSource, mode: 'desktop' | 'phone'): Promise<NativeReceivedArtifactPreview> {
  source.current();
  if (!Number.isSafeInteger(source.size) || source.size < 0) throw new Error('content_unavailable');
  if (source.size > LIMITS.stagingBytes) return unstagedPreviewMetadata(source);
  if (active >= 2) throw new ZipPreviewBusyError();
  active++;
  try {
    const read = async (offset: number, length: number) => {
      source.current();
      if (!Number.isSafeInteger(source.size) || source.size < 0 || !Number.isSafeInteger(offset) || offset < 0
        || !Number.isSafeInteger(length) || length < 0 || offset + length > source.size) throw new Error('content_unavailable');
      if (!length) return new Uint8Array();
      const value = await source.read(offset, length); source.current();
      if (value.length !== length) throw new Error('content_unavailable'); return value;
    };
    const head = await read(0, Math.min(source.size, 4096));
    const sniffedImage = sniffMediaType(head), sourceOnly = htmlName(source.name) || sniffedImage === 'image/svg+xml';
    const image = sourceOnly ? undefined : sniffedImage;
    const pdf = !sourceOnly && head.length >= 5 && new TextDecoder().decode(head.subarray(0, 5)) === '%PDF-';
    const zip = !sourceOnly && isZipHeader(head), kind = image ? 'image' : pdf ? 'pdf' : zip ? 'zip' : head.includes(0) ? 'other' : 'text';
    const expected = expectedNameKind(source.name);
    const metadata = (actualKind = kind) => ({ name: source.name, size: source.size, reportedType: source.reportedType,
      typeMismatch: !!expected && expected !== actualKind || source.reportedType === 'text' && actualKind !== 'text' || source.reportedType === 'zip' && actualKind !== 'zip' });
    if (kind === 'zip') return { ...await readZipListing({ name: source.name, size: source.size, current: source.current, read }), ...metadata() };
    if (kind === 'image' || kind === 'pdf') {
      const cap = mode === 'phone' ? LIMITS.binaryBytes : kind === 'image' ? CHAT_MEDIA_MAX_BYTES : CHAT_FILE_PREVIEW_PDF_MAX_BYTES;
      const mimeType = image ?? 'application/pdf';
      if (source.size <= cap) {
        const data = await read(0, source.size), dimensions = image ? mediaDimensions(data, image) : undefined;
        if (!(dimensions && dimensions.width * dimensions.height > LIMITS.imagePixels)) {
          source.current(); return { kind, ...metadata(), mimeType, data };
        }
      }
      return { kind, ...metadata(), mimeType, tooLarge: true, previewUnavailableReason: 'binary_preview_limit' };
    }
    if (kind === 'text') {
      const data = await read(0, Math.min(source.size, LIMITS.textBytes)), truncated = source.size > data.length;
      let text: string | undefined;
      try { if (!data.includes(0)) text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data, { stream: truncated }); }
      catch { /* telemetry-exempt: undecodable private bytes become metadata, never an error message. */ }
      if (text !== undefined) {
        const mimeType = textMime(source.name, text); source.current();
        return { kind: 'text', ...metadata(), text, mimeType, truncated,
          ...(mimeType === 'text/html' && { previewUnavailableReason: 'html_preview_unavailable' as const }) };
      }
    }
    source.current(); return { kind: 'other', ...metadata('other') };
  } finally { active--; }
}
