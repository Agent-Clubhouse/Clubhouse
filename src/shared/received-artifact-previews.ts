/** Contract-first types only: these constants do not advertise or enable a route. */
import { MOBILE_CONTENT_MAX_BYTES } from './annex-binary-limits';
import { CHAT_FILE_PREVIEW_TEXT_MAX_BYTES, CHAT_MEDIA_MAX_PIXELS } from './chat/media';
import type { ArtifactDetectedType } from './handoff-artifacts';
import type { HandoffArtifactOffer } from './handoff-artifacts';
import type { ChatFilePreview } from './chat/media';

export const RECEIVED_ARTIFACT_PREVIEW_ROUTES = {
  list: '/api/v1/mobile/artifacts',
  content: '/api/v1/mobile/artifacts/{id}/content',
} as const;
export const RECEIVED_ARTIFACT_PREVIEW_LIMITS = {
  stagingBytes: 64 * 1024 * 1024,
  binaryBytes: MOBILE_CONTENT_MAX_BYTES,
  textBytes: CHAT_FILE_PREVIEW_TEXT_MAX_BYTES,
  imagePixels: CHAT_MEDIA_MAX_PIXELS,
} as const;
/** Directory metadata is inspected; compressed entries are never inflated or extracted. */
export const ZIP_LISTING_CAPS = {
  maxEntries: 1000,
  maxDirectoryEntries: 10_000,
  maxNameBytes: 1024,
  maxCentralDirectoryBytes: 4 * 1024 * 1024,
  maxTotalUncompressedBytes: 1024 * 1024 * 1024,
  maxCompressionRatio: 1000,
} as const;
export interface ZipPreviewEntry {
  /** Literal display text, including traversal/absolute names; never a host path selector. */
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  isDirectory: boolean;
}
export interface ZipListingPreview {
  kind: 'zip'; name: string; size: number; mimeType: 'application/zip';
  entries: ZipPreviewEntry[];
  /** Verified total count, including valid records omitted from entries. */
  entryCount: number;
  truncated: boolean;
  caps: typeof ZIP_LISTING_CAPS;
}
export type ZipPreviewRefusalReason = 'malformed' | 'bounds_exceeded' | 'zip64_unsupported' | 'encrypted' | 'unsupported_encoding';
export type PreviewUnavailableReason = 'not_staged' | 'preview_staging_limit' | 'binary_preview_limit' | 'html_preview_unavailable';
export interface ReceivedArtifactDescriptor {
  id: string; name: string; size: number; reportedType: ArtifactDetectedType;
  state: 'offered' | 'transferring' | 'verified'; expiresAt: number;
  previewAvailable: boolean;
  previewUnavailableReason?: PreviewUnavailableReason;
}
export interface ReceivedArtifactsView { version: 1; artifacts: ReceivedArtifactDescriptor[] }
export interface ReceivedArtifactPreviewMetadata {
  reportedType: ArtifactDetectedType;
  /** Omitted until staged bytes were actually inspected. */
  typeMismatch?: boolean;
  previewUnavailableReason?: PreviewUnavailableReason;
}
export interface ReceivedArtifactFilePreview {
  kind: 'text' | 'image' | 'pdf' | 'other'; name: string; size: number;
  mimeType?: string; text?: string; base64?: string; truncated?: boolean; tooLarge?: boolean;
}
export type ReceivedArtifactPreview = (ReceivedArtifactFilePreview | ZipListingPreview) & ReceivedArtifactPreviewMetadata;
export type NativeReceivedArtifactPreview = ChatFilePreview & ReceivedArtifactPreviewMetadata;
export type ArtifactPreviewValue = { kind: 'preview'; offer: HandoffArtifactOffer; preview: NativeReceivedArtifactPreview }
  | { kind: 'unavailable'; offer: HandoffArtifactOffer; error: 'zip_preview_unavailable'; reason: ZipPreviewRefusalReason };
export interface ReceivedArtifactPreviewCapability {
  version: 1; enabled: boolean;
  listPath: typeof RECEIVED_ARTIFACT_PREVIEW_ROUTES.list;
  contentPath: typeof RECEIVED_ARTIFACT_PREVIEW_ROUTES.content;
  previewStagingMaxBytes: typeof RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes;
}
export type ReceivedArtifactPreviewError =
  | { error: 'zip_preview_unavailable'; reason: ZipPreviewRefusalReason }
  | { error: 'invalid_query' | 'client_certificate_required' | 'authorization_revoked' | 'artifact_unavailable' | 'artifact_not_ready' | 'preview_busy' | 'content_unavailable' };
