/**
 * Composer attachments, shared by the composer (renderer) and main.
 *
 * The renderer never sends paths or bytes with a message. It stages each
 * attachment first: dropped and picked files through the preload, which
 * resolves the path of a genuine OS-provided File itself, and pasted images
 * as bytes. Main checks the file, remembers it under an opaque id and
 * SEND_MESSAGE takes only those ids. So page code (a plugin, say) can't name
 * an arbitrary local file for an agent to read and upload.
 *
 * Main turns staged attachments into contract ContentBlocks every driver
 * takes: images as `{ type: 'image', mimeType, path }` (pasted ones saved to
 * a file first) and other files as `{ type: 'file', path }`.
 */

/** Image types every provider accepts (Claude's list is the narrowest). Main sniffs the bytes; the name doesn't count. */
export const CHAT_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** Claude rejects images over 5 MB once base64-encoded (+33%), so raw bytes stop at 3.75 MB. */
export const CHAT_IMAGE_MAX_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);
/** Source bytes accepted before fitting to the staged/wire limit. */
export const CHAT_IMAGE_SOURCE_MAX_BYTES = 25 * 1024 * 1024;
/** Encoded dimensions are checked before decoding an attachment. */
export const CHAT_IMAGE_MAX_DIMENSION = 16_384;
export const CHAT_IMAGE_MAX_PIXELS = 64_000_000;
export const CHAT_IMAGE_SOURCE_LIMIT_MESSAGE = 'Images must be 25 MB or smaller';
export const CHAT_IMAGE_ANIMATION_LIMIT_MESSAGE = 'Animated images must be 3.75 MB or smaller';
/** Other files go to the agent as paths; this keeps it to things an agent can sensibly read. */
export const CHAT_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const CHAT_ATTACHMENTS_MAX = 10;

export function isChatImageType(mimeType: string): boolean {
  return CHAT_IMAGE_TYPES.includes(mimeType);
}

/**
 * Safe non-executable extensions a host may pair with a random UUID when
 * storing a remote staged file attachment (#4668). Shell, batch, binary and
 * launcher extensions fall back to `.bin`.
 */
export const SAFE_STAGED_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'ndjson', 'csv', 'tsv',
  'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'log',
  'diff', 'patch', 'sql', 'graphql', 'gql', 'html', 'htm',
  'css', 'scss', 'less', 'svg', 'js', 'mjs', 'cjs', 'jsx',
  'ts', 'mts', 'cts', 'tsx', 'py', 'rb', 'go', 'rs', 'java',
  'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs',
  'php', 'lua', 'r', 'tex', 'rst', 'adoc', 'properties',
  'pdf', 'rtf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'odt', 'ods', 'odp',
  'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'tar',
  'png', 'jpg', 'jpeg', 'gif', 'webp',
]);

/**
 * Pick a sanitized lowercase extension from a closed allowlist for host-side
 * storage under a random UUID filename, falling back to `'bin'` (#4668).
 * Never uses the remote filename as a path and never emits executable extensions.
 */
export function safeStagedAttachmentExtension(nameHint?: string): string {
  if (nameHint) {
    const base = nameHint.split(/[\\/]/).pop() ?? '';
    const dot = base.lastIndexOf('.');
    if (dot > 0 && dot < base.length - 1) {
      const ext = base.slice(dot + 1).toLowerCase();
      if (SAFE_STAGED_ATTACHMENT_EXTENSIONS.has(ext)) return ext;
    }
  }
  return 'bin';
}

/** A file main has checked and will attach when its id is sent. */
export interface StagedChatAttachment {
  id: string;
  name: string;
  /** 'image' when the bytes are a supported image within the size cap. */
  kind: 'image' | 'file';
  /** Sniffed from the bytes, for images. */
  mimeType?: string;
  size: number;
  /** Pasted from the clipboard: there's no file of the user's to fall back to when the agent can't take images. */
  pasted: boolean;
}
