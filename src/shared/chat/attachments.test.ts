import { describe, expect, it } from 'vitest';
import {
  CHAT_ATTACHMENTS_MAX,
  CHAT_FILE_MAX_BYTES,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_SOURCE_MAX_BYTES,
  CHAT_IMAGE_MAX_DIMENSION,
  CHAT_IMAGE_MAX_PIXELS,
  CHAT_IMAGE_TYPES,
  isChatImageType,
  SAFE_STAGED_ATTACHMENT_EXTENSIONS,
  safeStagedAttachmentExtension,
} from './attachments';

describe('chat attachment limits', () => {
  it('keeps the raw byte budgets and per-message count stable', () => {
    expect(CHAT_IMAGE_MAX_BYTES).toBe(3_932_160);
    expect(CHAT_IMAGE_SOURCE_MAX_BYTES).toBe(26_214_400);
    expect(CHAT_IMAGE_MAX_DIMENSION).toBe(16_384);
    expect(CHAT_IMAGE_MAX_PIXELS).toBe(64_000_000);
    expect(CHAT_FILE_MAX_BYTES).toBe(20_971_520);
    expect(CHAT_ATTACHMENTS_MAX).toBe(10);
  });

  it('accepts exactly the four supported image MIME types', () => {
    const types = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    expect(CHAT_IMAGE_TYPES).toStrictEqual(types);
    for (const type of types) expect(isChatImageType(type), type).toBe(true);
  });

  it.each([
    'IMAGE/PNG', 'image/svg+xml', 'image/bmp', 'image/jpg', '', 'text/plain',
    'image/png ', 'image/jpeg;charset=utf-8',
  ])('rejects the non-matching MIME type "%s"', (type) => {
    expect(isChatImageType(type)).toBe(false);
  });
});

describe('staged attachment extensions', () => {
  it('preserves the closed set of recognized suffixes for storage', () => {
    const extensions = [
      'txt', 'md', 'markdown', 'json', 'jsonl', 'ndjson', 'csv', 'tsv',
      'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'log',
      'diff', 'patch', 'sql', 'graphql', 'gql', 'html', 'htm',
      'css', 'scss', 'less', 'svg', 'js', 'mjs', 'cjs', 'jsx',
      'ts', 'mts', 'cts', 'tsx', 'py', 'rb', 'go', 'rs', 'java',
      'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs',
      'php', 'lua', 'r', 'tex', 'rst', 'adoc', 'properties',
      'pdf', 'rtf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
      'odt', 'ods', 'odp', 'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'tar',
      'png', 'jpg', 'jpeg', 'gif', 'webp',
    ];
    expect(SAFE_STAGED_ATTACHMENT_EXTENSIONS).toStrictEqual(new Set(extensions));
    for (const ext of extensions) {
      expect(safeStagedAttachmentExtension('a.' + ext), ext).toBe(ext);
    }
  });

  it.each([
    'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'exe', 'dll', 'msi', 'app',
    'dmg', 'pkg', 'command', 'lnk', 'vbs', 'wsf', 'jar', 'so', 'dylib', 'bin',
  ])('excludes .%s from the allowlist even after a safe-looking suffix', (ext) => {
    expect(SAFE_STAGED_ATTACHMENT_EXTENSIONS.has(ext)).toBe(false);
    expect(safeStagedAttachmentExtension('a.txt.' + ext)).toBe('bin');
  });

  it('falls back to bin without a name hint', () => {
    expect(safeStagedAttachmentExtension()).toBe('bin');
  });

  it.each([
    ['', 'bin'],
    ['Makefile', 'bin'],
    ['.txt', 'bin'],
    ['file.', 'bin'],
    ['a.tar.gz', 'gz'],
    ['NOTES.MD', 'md'],
    ['report.pdf ', 'bin'],
    ['/tmp/archive.zip/photo.PNG', 'png'],
    ['C:\\notes\\report.PDF', 'pdf'],
    ['C:\\notes/dir\\file.Ts', 'ts'],
    ['/tmp/.txt', 'bin'],
    ['C:\\notes\\.md', 'bin'],
  ])('maps "%s" to .%s using only the basename', (name, expected) => {
    expect(safeStagedAttachmentExtension(name)).toBe(expected);
  });
});
