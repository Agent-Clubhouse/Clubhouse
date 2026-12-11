// The typecheck build-info cache key (#5454): a hash of every input tsc can read,
// so a restore is only ever an exact match for the tree being checked.
//
//   node scripts/ci/tsc-input-key.mjs   prints `cacheable=` and `input_key=` for $GITHUB_OUTPUT
//
// #5232: build info carried across commits reported green while a cold tsc on the
// same tree failed. With this key, build info is only restored onto inputs
// identical to those of the cold run on main that saved it, so tsc has no change
// to track and must report what a cold run reports. A tree that fails cold never
// saves, so its key never has build info to restore.
//
// What goes in:
//  - each tracked file tsc could read, by path, mode and blob id, so an addition,
//    deletion, rename, mode change or edit changes the key;
//  - every untracked or ignored file tsc could read outside node_modules, by path
//    and content, wherever it is (generated files; none are expected in CI);
//  - the Validate `typecheck` job text, which holds the tsc command lines;
//  - Node, npm and TypeScript versions. node_modules follows from the lockfile,
//    which is a tracked .json file, with them and the OS in the cache key.
// Anything else (docs, styles, images, other workflow jobs) can't change what tsc
// reports, so a change only there reuses the build info.
//
// When completeness can't be shown, the tree is not cacheable and tsc runs cold
// with nothing restored or saved: a tracked symlink (tsc would read its target,
// which may be outside what is hashed), a linked package outside the repository,
// a git dependency not pinned to a commit, or tracked inputs that differ from HEAD.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Bumped by hand when the key's meaning changes. */
export const KEY_VERSION = 'tsc-input-v1';

/** Files tsc can read: sources, declarations, JS (allowJs), JSON (resolveJsonModule, tsconfigs, package.json). */
export const INPUT_FILE = /\.(?:[cm]?[jt]sx?|json)$/;

/** Git's mode for a symlink. */
const SYMLINK = '120000';

/**
 * The Validate job block for `id`, as the workflow tests read it.
 * @param {string} workflow
 * @param {string} id
 */
export function workflowJob(workflow, id) {
  const text = workflow.replace(/\r\n/g, '\n');
  const start = text.indexOf(`\n  ${id}:\n`);
  if (start < 0) throw new Error(`No ${id} job in the workflow`);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return text.slice(start, header.exec(text)?.index);
}

/** @param {{ path: string }} a @param {{ path: string }} b */
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * @param {{
 *   tracked: Array<{ mode: string; blob: string; path: string }>;
 *   untracked: Array<{ path: string; content: string | Buffer }>;
 *   typecheckJob: string;
 *   versions: { node: string; npm: string; typescript: string };
 * }} inputs
 * @returns {string}
 */
export function computeInputKey({ tracked, untracked, typecheckJob, versions }) {
  const hash = createHash('sha256');
  /** @param {...unknown} parts */
  const field = (...parts) => { for (const p of parts) { hash.update(String(p)); hash.update('\0'); } hash.update('\n'); };
  field(KEY_VERSION, versions.node, versions.npm, versions.typescript);
  field('job', typecheckJob);
  for (const f of tracked.filter((x) => INPUT_FILE.test(x.path)).sort(byPath)) field('tracked', f.mode, f.blob, f.path);
  for (const f of untracked.filter((x) => INPUT_FILE.test(x.path)).sort(byPath)) {
    field('untracked', f.path, createHash('sha256').update(f.content).digest('hex'));
  }
  return hash.digest('hex');
}

/**
 * Why these inputs can't be shown complete; empty when they can.
 * @param {{
 *   tracked: Array<{ mode: string; blob: string; path: string }>;
 *   lockfile: string | undefined;
 *   dirty: string[];
 * }} inputs
 * @returns {string[]}
 */
export function incompleteReasons({ tracked, lockfile, dirty }) {
  const reasons = [];
  const links = tracked.filter((f) => f.mode === SYMLINK).map((f) => f.path);
  if (links.length) reasons.push(`tracked symlinks: ${links.slice(0, 5).join(', ')}`);
  if (dirty.length) reasons.push(`tracked inputs differ from HEAD: ${dirty.slice(0, 5).join(', ')}`);
  if (lockfile === undefined) {
    reasons.push('no package-lock.json');
  } else {
    /** @type {Record<string, { link?: boolean; resolved?: string }>} */
    const packages = JSON.parse(lockfile).packages ?? {};
    for (const [name, entry] of Object.entries(packages)) {
      const resolved = entry.resolved ?? '';
      if (entry.link && (path.isAbsolute(resolved) || resolved.split(/[\\/]/).includes('..'))) {
        reasons.push(`${name} links outside the repository (${resolved})`);
      } else if (/^git(\+|:)/.test(resolved) && !/#[0-9a-f]{40}$/.test(resolved)) {
        reasons.push(`${name} is a git dependency not pinned to a commit (${resolved})`);
      }
    }
  }
  return reasons;
}

/**
 * The key, or the reasons the tree is not cacheable.
 * @param {Parameters<typeof computeInputKey>[0] & { lockfile: string | undefined; dirty: string[] }} inputs
 * @returns {{ cacheable: true; key: string } | { cacheable: false; reasons: string[] }}
 */
export function assessInputs(inputs) {
  const reasons = incompleteReasons(inputs);
  return reasons.length ? { cacheable: false, reasons } : { cacheable: true, key: computeInputKey(inputs) };
}

/** @param {string} root */
function readInputs(root) {
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  const tracked = git('ls-files', '-s', '-z').split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, blob] = line.slice(0, tab).split(' ');
    return { mode, blob, path: line.slice(tab + 1) };
  });
  const dirty = git('diff', '--name-only', '-z', 'HEAD').split('\0').filter((p) => p && INPUT_FILE.test(p));
  // --others without --exclude-standard lists ignored files too. node_modules follows from the lockfile.
  const untracked = git('ls-files', '--others', '-z', '--', '.', ':(exclude,glob)**/node_modules/**').split('\0')
    .filter((p) => p && INPUT_FILE.test(p))
    .map((p) => ({ path: p, content: readFileSync(path.join(root, p)) }));
  let lockfile;
  try { lockfile = readFileSync(path.join(root, 'package-lock.json'), 'utf8'); } catch { lockfile = undefined; }
  const typecheckJob = workflowJob(readFileSync(path.join(root, '.github/workflows/validate.yml'), 'utf8'), 'typecheck');
  const versions = {
    node: process.version,
    npm: execFileSync('npm', ['--version'], { cwd: root, shell: process.platform === 'win32' }).toString().trim(),
    typescript: JSON.parse(readFileSync(path.join(root, 'node_modules/typescript/package.json'), 'utf8')).version,
  };
  return { tracked, untracked, typecheckJob, versions, lockfile, dirty };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = assessInputs(readInputs(root));
  if (result.cacheable) {
    console.log('cacheable=true');
    console.log(`input_key=${result.key}`);
  } else {
    console.error(`Typecheck runs cold, nothing restored or saved: ${result.reasons.join('; ')}`);
    console.log('cacheable=false');
  }
}
