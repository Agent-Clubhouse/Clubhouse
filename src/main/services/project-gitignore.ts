/** Clubhouse's lines in a project's .gitignore. */
import { sameExactFileIdentity } from '../util/exact-file-identity';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { pathExists } from './fs-utils';
import { CLUBHOUSE_LOCAL_PATTERNS } from './local-excludes';

const GITIGNORE_HEADER = '# Clubhouse agent manager';

// The same list is the project's local exclude (see local-excludes.ts).
const GITIGNORE_LINES = CLUBHOUSE_LOCAL_PATTERNS;

const GITIGNORE_BLOCK = [GITIGNORE_HEADER, ...GITIGNORE_LINES].join('\n');

function gitignoreAddition(content?: string): string | undefined {
  if (content === undefined) return `${GITIGNORE_BLOCK}\n`;
  const missing = GITIGNORE_LINES.filter((line) => !content.includes(line));
  if (missing.length === 0) return undefined;
  const parts: string[] = [];
  if (!content.includes(GITIGNORE_HEADER)) parts.push(GITIGNORE_HEADER);
  parts.push(...missing);
  return `\n${parts.join('\n')}\n`;
}

function ensureGuardedGitignore(projectPath: string, assertSafe: () => void): boolean {
  const gitignorePath = path.join(projectPath, '.gitignore');
  const limit = 1024 * 1024;
  const unsafe = () => new Error('The import .gitignore changed or is not a bounded, singly linked regular file. It was preserved; inspect it before updating ignore rules.');
  assertSafe();
  const before = fs.lstatSync(gitignorePath, { throwIfNoEntry: false, bigint: true });
  if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(limit))) throw unsafe();
  const flags = (before ? fs.constants.O_RDWR | fs.constants.O_APPEND : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL)
    | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  // The final guard and fd acquisition/write have no asynchronous gap.
  assertSafe();
  const fd = fs.openSync(gitignorePath, flags, 0o644);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(gitignorePath, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.size > BigInt(limit) || current.isSymbolicLink()
      || !sameExactFileIdentity(current, opened)
      || (before && !sameExactFileIdentity(before, opened))) throw unsafe();
    let content: string | undefined;
    if (before) {
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = fs.readSync(fd, buffer, length, buffer.length - length, length);
        if (!read) break;
        length += read;
      }
      if (length > limit || BigInt(length) !== opened.size) throw unsafe();
      content = buffer.subarray(0, length).toString('utf8');
      assertSafe();
      const latest = fs.lstatSync(gitignorePath, { bigint: true });
      const held = fs.fstatSync(fd, { bigint: true });
      if (!latest.isFile() || latest.isSymbolicLink() || latest.nlink !== 1n || !sameExactFileIdentity(latest, held)
        || !sameExactFileIdentity(held, opened) || held.size !== opened.size || held.mtimeNs !== opened.mtimeNs || held.ctimeNs !== opened.ctimeNs) throw unsafe();
    }
    const addition = gitignoreAddition(content);
    if (addition === undefined) return false;
    if (opened.size + BigInt(Buffer.byteLength(addition)) > BigInt(limit)) throw unsafe();
    fs.writeFileSync(fd, addition, 'utf8');
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Add Clubhouse's lines to the project's .gitignore. True when the file was written.
 * Only new-project registration calls this: it edits a tracked file, so agent creation
 * in an existing project must not (#3623); it uses `ensureLocalExcludes` instead.
 */
export async function ensureGitignore(projectPath: string, assertSafe?: () => void): Promise<boolean> {
  if (assertSafe) return ensureGuardedGitignore(projectPath, assertSafe);
  const gitignorePath = path.join(projectPath, '.gitignore');
  if (await pathExists(gitignorePath)) {
    const addition = gitignoreAddition(await fsp.readFile(gitignorePath, 'utf-8'));
    if (addition === undefined) return false;
    await fsp.appendFile(gitignorePath, addition);
  } else {
    await fsp.writeFile(gitignorePath, `${GITIGNORE_BLOCK}\n`);
  }
  return true;
}
