import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../test/temp-dir';
import {
  checkLinuxPackages,
  parseDpkgContents,
  parseRpmContents,
  REQUIRED_LINUX_PACKAGE_ENTRIES,
  validateLinuxPackageEntries,
} from './check-linux-packages.mjs';

const CLEAN_RPM_OUTPUT = [
  '/usr/bin/clubhouse',
  '/usr/lib/clubhouse/clubhouse',
  '/usr/lib/clubhouse/resources/app.asar',
  '/usr/share/applications/clubhouse.desktop',
].join('\n') + '\n';

const CLEAN_DEB_OUTPUT = [
  'drwxr-xr-x root/root         0 2027-01-02 18:00 ./',
  'drwxr-xr-x root/root         0 2027-01-02 18:00 ./usr/',
  'lrwxrwxrwx root/root         0 2027-01-02 18:00 ./usr/bin/clubhouse -> ../lib/clubhouse/clubhouse',
  '-rwxr-xr-x root/root 185000000 2027-01-02 18:00 ./usr/lib/clubhouse/clubhouse',
  '-rw-r--r-- root/root  12345678 2027-01-02 18:00 ./usr/lib/clubhouse/resources/app.asar',
  '-rw-r--r-- root/root       256 2027-01-02 18:00 ./usr/share/applications/clubhouse.desktop',
].join('\n') + '\n';

describe('check-linux-packages.mjs (#6899)', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-pkg-check-'));
  });

  afterEach(() => {
    removeTestTempDirSync(dir);
  });

  it('parses rpm -qlp and dpkg-deb -c listings into normalized absolute paths', () => {
    expect(parseRpmContents(CLEAN_RPM_OUTPUT)).toEqual([
      '/usr/bin/clubhouse',
      '/usr/lib/clubhouse/clubhouse',
      '/usr/lib/clubhouse/resources/app.asar',
      '/usr/share/applications/clubhouse.desktop',
    ]);
    expect(parseDpkgContents(CLEAN_DEB_OUTPUT)).toEqual([
      '/',
      '/usr',
      '/usr/bin/clubhouse',
      '/usr/lib/clubhouse/clubhouse',
      '/usr/lib/clubhouse/resources/app.asar',
      '/usr/share/applications/clubhouse.desktop',
    ]);
  });

  it('accepts clean packages and ignores legitimate JS loader names while rejecting *-v8-code-cache copies', () => {
    const clean = [
      ...REQUIRED_LINUX_PACKAGE_ENTRIES,
      '/usr/lib/clubhouse/resources/app/.webpack/main/v8-code-cache.js',
      '/usr/lib/clubhouse/resources/app/.webpack/main/v8-code-cache-loader.js',
    ];
    expect(validateLinuxPackageEntries('clubhouse.deb', clean)).toEqual([]);

    const withTempElectron = [...clean, '/usr/lib/clubhouse/electron-v8-code-cache'];
    expect(validateLinuxPackageEntries('clubhouse.deb', withTempElectron)).toEqual([
      'temporary Electron code-cache copy /usr/lib/clubhouse/electron-v8-code-cache must not be packaged in clubhouse.deb',
    ]);

    const withRenamedCopy = [...clean, '/usr/lib/clubhouse/clubhouse-v8-code-cache'];
    expect(validateLinuxPackageEntries('clubhouse.rpm', withRenamedCopy)).toEqual([
      'temporary Electron code-cache copy /usr/lib/clubhouse/clubhouse-v8-code-cache must not be packaged in clubhouse.rpm',
    ]);
  });

  it('reports missing required app files', () => {
    expect(validateLinuxPackageEntries('clubhouse.rpm', ['/usr/bin/clubhouse'])).toEqual([
      '/usr/lib/clubhouse/clubhouse is missing from clubhouse.rpm',
      '/usr/share/applications/clubhouse.desktop is missing from clubhouse.rpm',
    ]);
  });

  it('verifies both .deb and .rpm packages under makeDir and rejects missing or contaminated packages', () => {
    const debPath = path.join(dir, 'deb', 'x64', 'clubhouse_1.0.0_amd64.deb');
    const rpmPath = path.join(dir, 'rpm', 'x64', 'clubhouse-1.0.0-1.x86_64.rpm');
    fs.mkdirSync(path.dirname(debPath), { recursive: true });
    fs.mkdirSync(path.dirname(rpmPath), { recursive: true });
    fs.writeFileSync(debPath, 'deb');
    fs.writeFileSync(rpmPath, 'rpm');

    const cleanResult = checkLinuxPackages(dir, {
      execFileSync: (cmd: string) => (cmd === 'dpkg-deb' ? CLEAN_DEB_OUTPUT : CLEAN_RPM_OUTPUT),
    });
    expect(cleanResult.problems).toEqual([]);
    expect(cleanResult.checked).toHaveLength(2);

    const dirtyDeb = `${CLEAN_DEB_OUTPUT}-rwxr-xr-x root/root 185000000 2027-01-02 18:00 ./usr/lib/clubhouse/electron-v8-code-cache\n`;
    const dirtyRpm = `${CLEAN_RPM_OUTPUT}/usr/lib/clubhouse/electron-v8-code-cache\n`;
    const dirtyResult = checkLinuxPackages(dir, {
      execFileSync: (cmd: string) => (cmd === 'dpkg-deb' ? dirtyDeb : dirtyRpm),
    });
    expect(dirtyResult.problems).toHaveLength(2);
    expect(dirtyResult.problems[0]).toContain('electron-v8-code-cache');
    expect(dirtyResult.problems[1]).toContain('electron-v8-code-cache');

    fs.unlinkSync(debPath);
    const missingDeb = checkLinuxPackages(dir, {
      execFileSync: () => CLEAN_RPM_OUTPUT,
    });
    expect(missingDeb.problems).toEqual([`No .deb package was produced under ${dir}`]);
  });
});
