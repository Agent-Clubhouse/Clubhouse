/** Checks on the names and paths handed to git, so none can be read as an option or lead outside the repository. */
import * as path from 'path';
import { normalizeSessionConfigPath } from './clubhouse-session-config';

/** Reject branch names that could be misinterpreted as git flags or contain dangerous chars. */
export function validateBranchName(name: string): void {
  if (name.startsWith('-')) {
    throw new Error(`Invalid branch name: must not start with '-'`);
  }
  if (name.includes('\0')) {
    throw new Error('Invalid branch name: must not contain null bytes');
  }
}

/** Remote names come from the repo's own config; one starting with '-' would be read as an option. */
export function validateRemoteName(name: string): void {
  if (!name || name.startsWith('-') || name.includes('\0') || /\s/.test(name)) {
    throw new Error('Invalid remote name');
  }
}

/** The pathspec arguments for an optional POSIX subfolder prefix (e.g. 'sub' or 'a/b'), refusing an unsafe one. */
export function pathScopeArgs(pathPrefix: string | undefined): string[] {
  if (!pathPrefix) return [];
  if (pathPrefix.includes('\0') || pathPrefix.includes('\\') || pathPrefix.startsWith('/') || pathPrefix.endsWith('/')) {
    throw new Error('Invalid path prefix');
  }
  const segments = pathPrefix.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    throw new Error('Invalid path prefix');
  }
  return ['--', pathPrefix];
}

/** Whether a repo-relative git output path lies strictly inside `pathPrefix/`; every path does without one. */
export function matchesPathPrefix(filePath: string, pathPrefix: string | undefined): boolean {
  if (!pathPrefix) return true;
  const unquoted = filePath.startsWith('"') ? filePath.slice(1) : filePath;
  return unquoted.startsWith(`${pathPrefix}/`);
}

/** Reject file paths with traversal sequences or null bytes. */
export function validateFilePath(filePath: string): void {
  if (path.isAbsolute(filePath) || /^[a-zA-Z]:/.test(filePath)) {
    throw new Error('Invalid file path: must be relative');
  }
  const normalized = path.normalize(filePath);
  const posixNormalized = path.posix.normalize(filePath.replace(/\\/g, '/'));
  if (normalized.startsWith('..') || posixNormalized === '..' || posixNormalized.startsWith('../')) {
    throw new Error('Invalid file path: must not traverse above repository root');
  }
  if (filePath.includes('\0')) {
    throw new Error('Invalid file path: must not contain null bytes');
  }
}

/** Normalize a repo-relative file path to POSIX separators without leading `./`. */
export function normalizeGitRelPath(filePath: string): string {
  return normalizeSessionConfigPath(filePath);
}

/** Validate that a string looks like a hex commit hash (short or full). */
export function validateCommitHash(hash: string): void {
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) {
    throw new Error(`Invalid commit hash: must be 4-64 hex characters`);
  }
}

/** A base the caller may pass: a ref name, never an option or a path spec. */
export function validateBaseRef(ref: string): void {
  if (!ref || ref.startsWith('-') || ref.includes('\0') || ref.includes(':') || ref.includes('..')) {
    throw new Error(`Invalid base: ${ref}`);
  }
}
