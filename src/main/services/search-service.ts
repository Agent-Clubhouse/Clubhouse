import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import { promisify } from 'util';
import * as path from 'path';
const picomatch = require('picomatch') as (
  patterns: string[],
  options?: { basename?: boolean }
) => (input: string) => boolean;
import type { FileSearchOptions, FileSearchResult, FileSearchFileResult, FileSearchMatch } from '../../shared/types';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_RESULTS = 1_000;
const MAX_LINE_CONTENT_LENGTH = 500;
const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.DS_Store', '.webpack', 'dist', '.next', '__pycache__',
]);

/**
 * Try to locate the ripgrep binary asynchronously. Returns the path or null if not found.
 */
async function findRipgrep(): Promise<string | null> {
  const candidates = [
    '/usr/local/bin/rg',
    '/opt/homebrew/bin/rg',
    '/usr/bin/rg',
  ];

  // Also try resolving 'rg' via `which`
  try {
    const { stdout } = await execFileAsync('which', ['rg'], {
      timeout: 3000,
      encoding: 'utf-8',
    });
    const resolved = stdout.trim();
    if (resolved && !candidates.includes(resolved)) {
      candidates.unshift(resolved);
    }
  } catch {
    // telemetry-exempt: which may be missing; the fixed candidates are still tried
    // which not available or rg not found
  }

  for (const candidate of candidates) {
    try {
      await execFileAsync(candidate, ['--version'], { timeout: 3000 });
      return candidate;
    } catch {
      // telemetry-exempt: this candidate is missing; the next is tried and null means no ripgrep
      // not found, try next
    }
  }
  return null;
}

/** Looked up by the first search, not at launch: it starts two processes. */
let _rgPathPromise: Promise<string | null> | null = null;

function getRipgrepPath(): Promise<string | null> {
  return (_rgPathPromise ??= findRipgrep());
}

/** Reset module state between tests. */
export function _resetForTesting(): void {
  _rgPathPromise = null;
}

/**
 * Search files in a directory using ripgrep for performance.
 */
export async function searchFiles(
  rootPath: string,
  query: string,
  options?: FileSearchOptions,
  /** Told which engine ran, for telemetry (spec §4.9). */
  onEngine?: (engine: 'rg' | 'node') => void,
): Promise<FileSearchResult> {
  if (!query) {
    return { results: [], totalMatches: 0, truncated: false };
  }

  const rgPath = await getRipgrepPath();
  if (rgPath) {
    onEngine?.('rg');
    return searchWithRipgrep(rgPath, rootPath, query, options);
  }
  onEngine?.('node');
  return searchWithNodeFs(rootPath, query, options);
}

/**
 * Build ripgrep arguments from search options. No context lines are asked for:
 * only the matching lines are read from its output.
 */
function buildRgArgs(query: string, rootPath: string, options?: FileSearchOptions): string[] {
  return [
    '--json',                        // JSON output for structured parsing
    '--max-count', '100',            // max matches per file
    '--no-messages',                 // suppress file access error messages
    options?.caseSensitive ? '--case-sensitive' : '--ignore-case',
    ...(options?.wholeWord ? ['--word-regexp'] : []),
    ...(options?.regex ? [] : ['--fixed-strings']),
    ...(options?.includeGlobs ?? []).flatMap((glob) => ['--glob', glob]),
    ...(options?.excludeGlobs ?? []).flatMap((glob) => ['--glob', `!${glob}`]),
    // Always exclude common dirs
    ...[...IGNORED_DIRS].flatMap((dir) => ['--glob', `!**/${dir}`, '--glob', `!**/${dir}/**`]),
    '--', query, rootPath,
  ];
}

interface RgJsonText { text?: string; bytes?: string }

/** The fields read from a line of ripgrep's `--json` output. */
interface RgJsonMatch {
  type: string;
  data: {
    path?: { text: string };
    lines?: RgJsonText;
    line_number?: number;
    submatches: Array<{ start: number; end: number }>;
  };
}

async function searchWithRipgrep(
  rgPath: string,
  rootPath: string,
  query: string,
  options?: FileSearchOptions,
): Promise<FileSearchResult> {
  const maxResults = options?.maxResults ?? DEFAULT_MAX_RESULTS;
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(rgPath, buildRgArgs(query, rootPath, options), { maxBuffer: 10 * 1024 * 1024, timeout: 30_000 }));
  } catch (error) {
    // telemetry-exempt: ripgrep exits with code 1 when no matches found; a search that failed is thrown on.
    const { code, stdout: printed } = error as { code?: unknown; stdout?: string };
    if (code === 1) return { results: [], totalMatches: 0, truncated: false };
    const cutShort = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    if (!printed || (code !== 2 && !cutShort)) throw error;
    const found = parseRipgrepOutput(printed, rootPath, maxResults);
    // More output than the buffer holds: what arrived is still results, with its last line cut off.
    if (cutShort && found.totalMatches > 0) return { ...found, truncated: true };
    // One unreadable file makes ripgrep exit with code 2, after printing every match it found.
    // It prints just as much when the searched folder itself can't be read, and that is a failure.
    if (!cutShort && (found.totalMatches > 0 || await canList(rootPath))) return found;
    throw error;
  }
  return parseRipgrepOutput(stdout, rootPath, maxResults);
}

function canList(folder: string): Promise<boolean> {
  return fs.readdir(folder).then(() => true, () => false);
}

/** A matched line, and how to turn ripgrep's byte offsets in it into string positions. Ask in ascending order: each starts from the last. */
function readRgLine(line: RgJsonText | undefined): { text: string; at: (byte: number) => number } {
  // Bytes, in base64, are what ripgrep prints for a line that isn't UTF-8.
  const bytes = Buffer.from(line?.text ?? line?.bytes ?? '', line?.text === undefined ? 'base64' : 'utf8');
  const text = line?.text ?? bytes.toString('utf8');
  let lastByte = 0;
  let lastAt = 0;
  return { text, at: (byte) => {
    if (bytes.length === text.length) return byte;
    const here = lastAt + bytes.toString('utf8', lastByte, byte).length;
    // An empty match can fall inside a character. Only start again from a whole one, or the rest of the line drifts.
    if ((bytes[byte] & 0xC0) !== 0x80) { lastAt = here; lastByte = byte; }
    return here;
  } };
}

function parseRipgrepOutput(
  stdout: string,
  rootPath: string,
  maxResults: number,
): FileSearchResult {
  const fileMap = new Map<string, FileSearchMatch[]>();
  let totalMatches = 0;
  let truncated = false;

  for (const line of stdout.split('\n').filter(Boolean)) {
    if (truncated) break;

    let parsed: RgJsonMatch;
    try {
      parsed = JSON.parse(line);
    } catch {
      // telemetry-exempt: a non-JSON ripgrep line is skipped
      continue;
    }
    const filePath = parsed.data?.path?.text;
    if (parsed.type !== 'match' || !filePath) continue;

    const { lines, line_number: lineNumber = 0, submatches } = parsed.data;
    const { text, at } = readRgLine(lines);
    const lineContent = truncateLineContent(text.replace(/\n$/, ''));
    const relPath = relativeTo(rootPath, filePath);
    const matches = fileMap.get(relPath) ?? [];

    for (const { start, end } of submatches) {
      if (totalMatches >= maxResults) {
        truncated = true;
        break;
      }
      const from = at(start);
      matches.push({ line: lineNumber, column: from + 1, length: at(end) - from, lineContent });
      fileMap.set(relPath, matches);
      totalMatches++;
    }
  }

  return { results: [...fileMap].map(([filePath, matches]) => ({ filePath, matches })), totalMatches, truncated };
}

function relativeTo(rootPath: string, filePath: string): string {
  return filePath.startsWith(rootPath) ? filePath.slice(rootPath.length + 1) : filePath;
}

// ── Node.js fallback implementation ────────────────────────────────────

async function searchWithNodeFs(
  rootPath: string,
  query: string,
  options?: FileSearchOptions,
): Promise<FileSearchResult> {
  const maxResults = options?.maxResults ?? DEFAULT_MAX_RESULTS;

  let pattern: RegExp;
  try {
    const src = options?.regex ? query : escapeRegex(query);
    pattern = new RegExp(options?.wholeWord ? `\\b${src}\\b` : src, options?.caseSensitive ? 'g' : 'gi');
  } catch {
    // telemetry-exempt: an invalid user regex returns no results
    return { results: [], totalMatches: 0, truncated: false };
  }

  const files = await collectFiles(rootPath, options?.includeGlobs, options?.excludeGlobs);
  const results: FileSearchFileResult[] = [];
  let totalMatches = 0;
  let truncated = false;

  for (const filePath of files) {
    if (truncated) break;

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const lines = content.split('\n');
      const matches: FileSearchMatch[] = [];

      for (let i = 0; i < lines.length; i++) {
        if (truncated) break;

        const line = lines[i];
        let match: RegExpExecArray | null;
        pattern.lastIndex = 0;

        while ((match = pattern.exec(line)) !== null) {
          if (totalMatches >= maxResults) {
            truncated = true;
            break;
          }
          matches.push({
            line: i + 1,
            column: match.index + 1,
            length: match[0].length,
            lineContent: truncateLineContent(line),
          });
          totalMatches++;

          // Prevent infinite loop on zero-length matches
          if (match[0].length === 0) {
            pattern.lastIndex++;
          }
        }
      }

      if (matches.length > 0) results.push({ filePath: relativeTo(rootPath, filePath), matches });
    } catch {
      // telemetry-exempt: an unreadable file is skipped from the results
      // Skip unreadable files
    }
  }

  return { results, totalMatches, truncated };
}

function truncateLineContent(line: string): string {
  if (line.length <= MAX_LINE_CONTENT_LENGTH) return line;
  return line.slice(0, MAX_LINE_CONTENT_LENGTH) + '…';
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'svg',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'zip', 'gz', 'tar', 'bz2', 'xz', '7z', 'rar',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'exe', 'dll', 'so', 'dylib', 'bin',
  'mp3', 'mp4', 'avi', 'mov', 'mkv', 'flac', 'wav', 'ogg', 'webm',
  'pyc', 'class', 'o', 'obj',
  'sqlite', 'db',
]);

async function collectFiles(
  rootDir: string,
  includeGlobs?: string[],
  excludeGlobs?: string[],
): Promise<string[]> {
  const includeMatcher = includeGlobs?.length
    ? picomatch(includeGlobs, { basename: true })
    : null;
  const excludeMatcher = excludeGlobs?.length
    ? picomatch(excludeGlobs, { basename: true })
    : null;

  const collected: string[] = [];
  const maxFiles = 50_000;

  async function walk(dir: string): Promise<void> {
    if (collected.length >= maxFiles) return;

    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (collected.length >= maxFiles) break;
        if (IGNORED_DIRS.has(entry.name)) continue;

        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).slice(1).toLowerCase();
          if (BINARY_EXTENSIONS.has(ext)) continue;

          const relPath = fullPath.slice(rootDir.length + 1);

          // Apply include filter: if set, file must match
          if (includeMatcher && !includeMatcher(relPath)) continue;
          // Apply exclude filter: if set, file must not match
          if (excludeMatcher && excludeMatcher(relPath)) continue;

          collected.push(fullPath);
        }
      }
    } catch {
      // telemetry-exempt: an unreadable directory is skipped from the results
      // Skip unreadable directories
    }
  }

  await walk(rootDir);
  return collected;
}
