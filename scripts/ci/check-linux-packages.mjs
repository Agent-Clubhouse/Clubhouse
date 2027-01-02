#!/usr/bin/env node
// Verifies built Linux .deb and .rpm packages hold the expected app files (#2549)
// and do not ship the temporary Electron binary copy used during V8 code-cache
// generation (#6896, #6899).
//
//   node scripts/ci/check-linux-packages.mjs [out/make]

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_LINUX_PACKAGE_ENTRIES = [
  '/usr/bin/clubhouse',
  '/usr/lib/clubhouse/clubhouse',
  '/usr/share/applications/clubhouse.desktop',
];

// scripts/package-v8-code-cache.js runs `${binary}-v8-code-cache` on Linux and
// removes it in a finally block; fail packaging if any copy survives.
const FORBIDDEN_CODE_CACHE_COPY = /(?:^|\/)[^/]*-v8-code-cache$/;

/**
 * Parses `rpm -qlp` output into normalized absolute package paths.
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseRpmContents(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Parses `dpkg-deb -c` output into normalized absolute package paths.
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseDpkgContents(stdout) {
  const paths = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // dpkg-deb -c format: perms owner/group size YYYY-MM-DD HH:MM ./path [-> linktarget]
    const match = line.match(/^\S+\s+\S+\s+\S+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+)$/);
    if (!match) continue;
    let entry = match[1];
    const linkIdx = entry.indexOf(' -> ');
    if (linkIdx !== -1) entry = entry.slice(0, linkIdx);
    if (entry.startsWith('./')) entry = entry.slice(1);
    else if (entry === '.') entry = '/';
    if (entry.length > 1 && entry.endsWith('/')) entry = entry.slice(0, -1);
    paths.push(entry);
  }
  return paths;
}

/**
 * Returns error strings for missing app files or stray temporary Electron code-cache copies.
 * @param {string} pkgPath
 * @param {string[]} entries
 * @returns {string[]}
 */
export function validateLinuxPackageEntries(pkgPath, entries) {
  const problems = [];
  const entrySet = new Set(entries);
  for (const required of REQUIRED_LINUX_PACKAGE_ENTRIES) {
    if (!entrySet.has(required)) {
      problems.push(`${required} is missing from ${pkgPath}`);
    }
  }
  for (const entry of entries) {
    if (FORBIDDEN_CODE_CACHE_COPY.test(entry)) {
      problems.push(`temporary Electron code-cache copy ${entry} must not be packaged in ${pkgPath}`);
    }
  }
  return problems;
}

/**
 * Recursively collects `.deb` and `.rpm` files under `root`, sorted for deterministic reporting.
 * @param {string} root
 * @returns {{ debs: string[]; rpms: string[] }}
 */
export function findLinuxPackages(root) {
  const debs = [];
  const rpms = [];
  if (!fs.existsSync(root)) return { debs, rpms };
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.deb')) debs.push(full);
        else if (entry.name.endsWith('.rpm')) rpms.push(full);
      }
    }
  };
  walk(root);
  debs.sort();
  rpms.sort();
  return { debs, rpms };
}

/**
 * Inspects every `.deb` and `.rpm` under `makeDir` and returns checked summaries plus problems.
 * @param {string} [makeDir]
 * @param {{ execFileSync?: (cmd: string, args: string[], opts: { encoding: 'utf8'; maxBuffer: number }) => string }} [opts]
 * @returns {{ checked: Array<{ pkg: string; count: number }>; problems: string[] }}
 */
export function checkLinuxPackages(makeDir = 'out/make', opts = {}) {
  const run = opts.execFileSync ?? execFileSync;
  const { debs, rpms } = findLinuxPackages(makeDir);
  const problems = [];
  if (debs.length === 0) problems.push(`No .deb package was produced under ${makeDir}`);
  if (rpms.length === 0) problems.push(`No .rpm package was produced under ${makeDir}`);

  const checked = [];
  for (const deb of debs) {
    const entries = parseDpkgContents(run('dpkg-deb', ['-c', deb], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
    checked.push({ pkg: deb, count: entries.length });
    problems.push(...validateLinuxPackageEntries(deb, entries));
  }
  for (const rpm of rpms) {
    const entries = parseRpmContents(run('rpm', ['-qlp', rpm], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
    checked.push({ pkg: rpm, count: entries.length });
    problems.push(...validateLinuxPackageEntries(rpm, entries));
  }

  return { checked, problems };
}

function main() {
  const makeDir = process.argv[2] || 'out/make';
  const { checked, problems } = checkLinuxPackages(makeDir);
  for (const item of checked) {
    console.log(`${item.count} files in ${item.pkg}`);
  }
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`::error::${problem}`);
    }
    process.exit(1);
  }
  console.log(`Verified ${checked.length} Linux package(s): required app files present and no temporary Electron code-cache copies packaged.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
