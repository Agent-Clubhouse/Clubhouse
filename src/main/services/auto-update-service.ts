import { UPDATE_RETRY_COUNT as RETRY_COUNT, UPDATE_RETRY_BASE_MS as RETRY_BASE_DELAY_MS, UPDATE_RETRY_CAP_MS } from './backoff-constants';
import { APP_UPDATE_CHECK_INTERVAL_MS as CHECK_INTERVAL_MS } from './update-check-intervals';
import { backoff, every } from './timing';
import { app, BrowserWindow, shell } from 'electron';
import * as https from 'https';
import * as http from 'http';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import { spawn, execFile, execFileSync } from 'child_process';
import { IPC } from '../../shared/ipc-channels';
import { UpdateSettings, UpdateStatus, UpdateState, UpdateManifest, UpdateArtifact, PendingReleaseNotes, VersionHistoryEntry } from '../../shared/types';
import { AppUpdateError, APP_UPDATE_FAILURE_MESSAGES } from '../../shared/app-update';
import { getSettings, saveSettings, updateSettings } from './update-settings';
import { appLog, flush as flushLogs, flushSync as flushLogsSync } from './log-service';
import { pathExists } from './fs-utils';
import { flushBeforeExit } from '../telemetry/facade';
import { recordApplyVerification, recordUpdateApply, recordUpdateCheck, recordUpdateDownload } from '../telemetry/update-telemetry';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// Manifest paths moved to v2/ to decouple from legacy clients (≤v0.34.0) whose
// Windows update scripts are broken.  The old updates/*.json paths will be pinned
// with a static "reinstall" message (see #458).
const UPDATE_URL = 'https://stclubhousereleases.blob.core.windows.net/releases/updates/v2/latest.json';
const PREVIEW_UPDATE_URL = 'https://stclubhousereleases.blob.core.windows.net/releases/updates/v2/preview.json';
const HISTORY_URL = 'https://stclubhousereleases.blob.core.windows.net/releases/updates/v2/history.json';
const SQUIRREL_BASE_URL = 'https://stclubhousereleases.blob.core.windows.net/releases/squirrel';
const MAX_HISTORY_VERSIONS = 5;
const MAX_HISTORY_MONTHS = 3;

// ---------------------------------------------------------------------------
// Retry helpers
// ---------------------------------------------------------------------------

const TRANSIENT_ERROR_CODES = [
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
];

type UpdaterFsOp =
  | 'cached-installer-access'
  | 'stale-installer-unlink'
  | 'retry-installer-unlink'
  | 'pending-update-info-write'
  | 'pending-update-info-unlink'
  | 'pending-update-rejection-write'
  | 'pending-update-rejection-unlink'
  | 'apply-attempt-write'
  | 'apply-attempt-unlink'
  | 'pending-release-notes-write'
  | 'pending-release-notes-unlink';

const KNOWN_FS_ERRNO_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'EAGAIN',
  'EBADF',
  'EBUSY',
  'EDQUOT',
  'EEXIST',
  'EFAULT',
  'EFBIG',
  'EINVAL',
  'EIO',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'ENAMETOOLONG',
  'ENFILE',
  'ENODEV',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'ENOSYS',
  'ENOTDIR',
  'ENOTEMPTY',
  'ENOTSUP',
  'ENXIO',
  'EPERM',
  'EPIPE',
  'EROFS',
  'ESTALE',
  'ETIMEDOUT',
  'EXDEV',
]);

function rawFsErrorCode(err: unknown): string | null {
  if (!(err instanceof Error) || !('code' in err)) return null;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : null;
}

function safeFsErrorCode(err: unknown): string {
  const code = rawFsErrorCode(err);
  return code !== null && KNOWN_FS_ERRNO_CODES.has(code) ? code : 'unknown';
}

function isMissingFileError(err: unknown, includeNotDir = false): boolean {
  const code = rawFsErrorCode(err);
  return code === 'ENOENT' || (includeNotDir && code === 'ENOTDIR');
}

export function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (TRANSIENT_ERROR_CODES.some((code) => msg.includes(code))) return true;
  if (/timed?\s*out/i.test(msg)) return true;
  return false;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { retries?: number; baseDelayMs?: number; label?: string } = {},
): Promise<T> {
  const { retries = RETRY_COUNT, baseDelayMs = RETRY_BASE_DELAY_MS, label = 'request' } = opts;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < retries && isTransientError(err)) {
        // Preserve the public override's legacy non-finite/negative behavior.
        const delay = baseDelayMs >= 0 && Number.isFinite(baseDelayMs * Math.pow(2, attempt))
          ? backoff(baseDelayMs, UPDATE_RETRY_CAP_MS)(attempt)
          : baseDelayMs * Math.pow(2, attempt);
        appLog('update:retry', 'info', `${label} attempt ${attempt + 1}/${retries + 1} failed, retrying in ${Math.round(delay / 1000)}s`, {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Settings persistence
// ---------------------------------------------------------------------------

export { getSettings, saveSettings, updateSettings };

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let status: UpdateStatus = {
  state: 'idle',
  availableVersion: null,
  releaseNotes: null,
  releaseMessage: null,
  downloadProgress: 0,
  error: null,
  downloadPath: null,
  artifactUrl: null,
  applyAttempted: false,
};

let checkTimer: ReturnType<typeof every> | null = null;
const statusListeners = new Set<() => void>();
let linuxSelfUpdateSupported: boolean | undefined;
// Which Squirrel feed holds the version the last check picked. A preview-channel
// user can be offered a stable build, which the preview feed may not carry.
let squirrelFeedIsPreview: boolean | null = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function detectLinuxPackageFormat(): 'deb' | 'rpm' | 'unknown' {
  if (process.platform !== 'linux') return 'unknown';

  const packageNames = ['Clubhouse', 'clubhouse'];
  for (const packageName of packageNames) {
    try {
      const dpkgStatus = execFileSync('dpkg-query', ['-W', '-f=${Status}', packageName], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (typeof dpkgStatus === 'string' && dpkgStatus.includes('install ok installed')) {
        return 'deb';
      }
    } catch {
      // Not installed via Debian package manager.
    }

    try {
      const rpmStatus = execFileSync('rpm', ['-q', packageName], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (typeof rpmStatus === 'string' && rpmStatus.trim().toLowerCase().startsWith(packageName.toLowerCase())) {
        return 'rpm';
      }
    } catch {
      // Not installed via RPM package manager.
    }
  }

  return 'unknown';
}

export function platformKey(): string {
  const base = `${process.platform}-${process.arch}`;
  if (process.platform !== 'linux') return base;

  const packageFormat = detectLinuxPackageFormat();
  if (packageFormat === 'rpm') return `${base}-rpm`;
  return base;
}

/**
 * Append telemetry query params (version, os, arch) to a URL.
 * Azure Blob Storage ignores unknown params but Log Analytics captures
 * the full request URI, enabling stale-client monitoring.
 */
export function appendTelemetryParams(url: string): string {
  const separator = url.includes('?') ? '&' : '?';
  const version = app.getVersion();
  return `${url}${separator}v=${encodeURIComponent(version)}&os=${encodeURIComponent(process.platform)}&arch=${encodeURIComponent(process.arch)}`;
}

/**
 * Build the Squirrel releases URL for the current platform and channel.
 * Convention: {SQUIRREL_BASE_URL}/{channel}/{platform-arch}/
 * e.g. https://.../squirrel/stable/win32-x64/
 */
export function getSquirrelReleasesUrl(previewChannel: boolean): string {
  const channel = previewChannel ? 'preview' : 'stable';
  const base = `${SQUIRREL_BASE_URL}/${channel}/${platformKey()}`;
  return appendTelemetryParams(base);
}

/** Path to Squirrel's Update.exe — one directory above the app exe. */
export function getSquirrelUpdateExePath(): string {
  return path.resolve(path.dirname(process.execPath), '..', 'Update.exe');
}

/**
 * Parsed version info. A version can be:
 * - Stable: "1.2.3" → { parts: [1,2,3], prerelease: false, prereleaseNum: 0 }
 * - Legacy RC: "1.2.3rc" → { parts: [1,2,3], prerelease: true, prereleaseNum: 0 }
 * - Beta: "1.2.3-beta.2" → { parts: [1,2,3], prerelease: true, prereleaseNum: 2 }
 */
export interface ParsedVersion {
  parts: number[];
  prerelease: boolean;
  prereleaseNum: number;
}

/**
 * Parse a version string, separating the numeric parts from an optional
 * pre-release suffix.
 *
 * Supported formats:
 * - "1.2.3"         → stable
 * - "1.2.3rc"       → legacy RC (prerelease, no number)
 * - "1.2.3-beta.1"  → beta prerelease with number
 */
export function parseVersion(v: string): ParsedVersion {
  // Match "-beta.N" suffix
  const betaMatch = v.match(/^(.+)-beta\.(\d+)$/);
  if (betaMatch) {
    return {
      parts: betaMatch[1].split('.').map(Number),
      prerelease: true,
      prereleaseNum: parseInt(betaMatch[2], 10),
    };
  }

  // Legacy "rc" suffix
  const rc = v.endsWith('rc');
  const base = rc ? v.slice(0, -2) : v;
  return {
    parts: base.split('.').map(Number),
    prerelease: rc,
    prereleaseNum: 0,
  };
}

/**
 * Semver comparison that understands pre-release suffixes (`rc`, `-beta.N`).
 * Returns true if a > b.
 *
 * Rules:
 * - Numeric parts are compared left-to-right (major.minor.patch).
 * - When the numeric parts are equal, stable > prerelease.
 * - When both are prereleases with equal base, higher beta number wins.
 *   (e.g., 0.34.0-beta.2 > 0.34.0-beta.1 > 0.34.0rc)
 */
export function isNewerVersion(a: string, b: string): boolean {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    const na = va.parts[i] || 0;
    const nb = vb.parts[i] || 0;
    if (na > nb) return true;
    if (na < nb) return false;
  }
  // Base versions are equal — stable beats prerelease
  if (!va.prerelease && vb.prerelease) return true;
  if (va.prerelease && !vb.prerelease) return false;
  // Both are prereleases — higher beta number wins
  if (va.prerelease && vb.prerelease) {
    return va.prereleaseNum > vb.prereleaseNum;
  }
  return false;
}

/**
 * Escape a string for safe use inside single-quoted bash strings.
 * Replaces each single quote with the sequence: end quote, escaped quote, start quote.
 */
export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * Shared bash fragments for the macOS update scripts. They expect APP,
 * NEW_APP, BACKUP and SCRIPT to be set.
 *
 * Any failure restores the previous bundle (when it was moved aside), keeps
 * the extract dir and download for diagnosis/retry, and exits non-zero.
 */
const MAC_FAIL_FN = [
  'fail() {',
  '  echo "clubhouse-update: $1" >&2',
  '  rm -f "$SCRIPT"',
  '  exit 1',
  '}',
];

const MAC_VERIFY_AND_REPLACE = [
  // Refuse a partially extracted bundle before touching the installed app
  'if [ ! -f "$NEW_APP/Contents/Info.plist" ]; then fail "update bundle is missing Contents/Info.plist"; fi',
  'HAS_EXEC=',
  'for f in "$NEW_APP"/Contents/MacOS/*; do',
  '  if [ -f "$f" ] && [ -x "$f" ]; then HAS_EXEC=1; break; fi',
  'done',
  'if [ -z "$HAS_EXEC" ]; then fail "update bundle has no executable in Contents/MacOS"; fi',
  // Move the old bundle aside (never delete it up front) so a failed move can be undone
  'if [ -e "$APP" ]; then',
  '  rm -rf "$BACKUP" || fail "could not clear stale backup $BACKUP"',
  '  mv "$APP" "$BACKUP" || fail "could not move old bundle aside"',
  'fi',
  'if ! mv "$NEW_APP" "$APP"; then',
  '  rm -rf "$APP"',
  '  if [ -e "$BACKUP" ]; then mv "$BACKUP" "$APP" || fail "could not restore old bundle from $BACKUP"; fi',
  '  fail "could not move new bundle into place"',
  'fi',
  'rm -rf "$BACKUP"',
];

function macScriptVars(appBundlePath: string, tmpExtract: string, downloadPath: string, scriptPath: string): string[] {
  return [
    `APP=${shellEscape(appBundlePath)}`,
    'BACKUP="$APP.update-backup"',
    `EXTRACT=${shellEscape(tmpExtract)}`,
    `DOWNLOAD=${shellEscape(downloadPath)}`,
    `SCRIPT=${shellEscape(scriptPath)}`,
  ];
}

/**
 * Build a macOS shell script that waits for the app to exit, replaces the
 * old .app bundle with the extracted update, relaunches it, and cleans up.
 */
export function buildMacUpdateScript(
  appBundlePath: string,
  newAppPath: string,
  tmpExtract: string,
  downloadPath: string,
  scriptPath: string,
): string {
  return [
    '#!/bin/bash',
    'sleep 1',
    ...macScriptVars(appBundlePath, tmpExtract, downloadPath, scriptPath),
    `NEW_APP=${shellEscape(newAppPath)}`,
    ...MAC_FAIL_FN,
    ...MAC_VERIFY_AND_REPLACE,
    // A failed relaunch is not an update failure — the new bundle is in place
    'open "$APP"',
    'rm -rf "$EXTRACT"',
    'rm -f "$DOWNLOAD"',
    'rm -f "$SCRIPT"',
    'exit 0',
  ].join('\n');
}

/**
 * Build a macOS shell script that waits for the app to exit, extracts the
 * update ZIP, replaces the old .app bundle, and cleans up — no relaunch.
 *
 * The extraction happens inside the script (after the app has quit) so the
 * main process never blocks on `unzip` during shutdown.
 */
export function buildMacQuitUpdateScript(
  appBundlePath: string,
  downloadPath: string,
  tmpExtract: string,
  scriptPath: string,
): string {
  return [
    '#!/bin/bash',
    'sleep 1',
    ...macScriptVars(appBundlePath, tmpExtract, downloadPath, scriptPath),
    ...MAC_FAIL_FN,
    // Extract the update archive; a failed or partial extraction aborts
    'rm -rf "$EXTRACT"',
    'mkdir -p "$EXTRACT" || fail "could not create extract dir"',
    'unzip -o -q "$DOWNLOAD" -d "$EXTRACT" || fail "could not extract update archive"',
    'NEW_APP=$(find "$EXTRACT" -maxdepth 1 -name "*.app" -print -quit)',
    'if [ -z "$NEW_APP" ]; then fail "no .app bundle in update archive"; fi',
    ...MAC_VERIFY_AND_REPLACE,
    'rm -rf "$EXTRACT"',
    'rm -f "$DOWNLOAD"',
    'rm -f "$SCRIPT"',
    'exit 0',
  ].join('\n');
}

function broadcastStatus(): void {
  for (const listener of statusListeners) listener();
  const wins = BrowserWindow.getAllWindows();
  for (const win of wins) {
    try {
      win.webContents.send(IPC.APP.UPDATE_STATUS_CHANGED, getStatus());
    } catch {
      // Window may be destroyed
    }
  }
}

function setState(state: UpdateState, patch?: Partial<UpdateStatus>): void {
  status = { ...status, state, ...patch };
  broadcastStatus();
}

function fetchText(url: string, maxBytes?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout: 15_000 }, (res) => {
      if (res.statusCode !== 200) {
        const err = new Error(`HTTP ${res.statusCode} fetching ${url}`);
        appLog('update:fetch', 'error', err.message);
        reject(err);
        res.resume();
        return;
      }
      let data = '';
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (maxBytes !== undefined && bytes > maxBytes) {
          reject(new Error('The update feed is too large to verify.'));
          res.destroy();
          return;
        }
        data += chunk.toString();
      });
      res.on('error', reject);
      res.on('end', () => {
        resolve(data);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
  });
}

function fetchJSON<T = UpdateManifest>(url: string): Promise<T> {
  return fetchText(url).then((text): T => JSON.parse(text));
}

const MAX_REDIRECTS = 5;

// Hosts that downloadFile is permitted to follow redirects to.
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'stclubhousereleases.blob.core.windows.net',
]);

export function downloadFile(
  url: string,
  destPath: string,
  expectedSize: number | undefined,
  onProgress: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let hopsLeft = MAX_REDIRECTS;
    let lastProgress = -1;
    const reportProgress = (percent: number): void => {
      if (percent === lastProgress) return;
      lastProgress = percent;
      onProgress(percent);
    };
    reportProgress(0);

    function attempt(currentUrl: string): void {
      const mod = currentUrl.startsWith('https') ? https : http;
      const req = mod.get(currentUrl, { timeout: 300_000 }, (res) => {
        // Follow redirects (Azure CDN may redirect)
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();

          if (hopsLeft <= 0) {
            reject(new Error('Too many redirects'));
            return;
          }

          let redirectUrl: URL;
          try {
            redirectUrl = new URL(res.headers.location, currentUrl);
          } catch {
            reject(new Error(`Invalid redirect URL: ${res.headers.location}`));
            return;
          }

          if (!ALLOWED_DOWNLOAD_HOSTS.has(redirectUrl.hostname)) {
            reject(new Error(`Redirect to disallowed host: ${redirectUrl.hostname}`));
            return;
          }

          hopsLeft--;
          attempt(redirectUrl.href);
          return;
        }

        if (res.statusCode !== 200) {
          reject(new Error(`Download failed: HTTP ${res.statusCode}`));
          res.resume();
          return;
        }

        const totalSize = expectedSize || parseInt(res.headers['content-length'] || '0', 10);
        let downloadedBytes = 0;
        let settled = false;
        const file = fs.createWriteStream(destPath);

        // An interrupted body (socket reset, server closing early) never ends the
        // pipe, so settle explicitly: close the write stream, then drop the partial file.
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          res.unpipe(file);
          res.destroy();
          file.once('close', () => fs.unlink(destPath, () => {}));
          file.destroy();
          reject(err);
        };

        res.on('data', (chunk: Buffer) => {
          downloadedBytes += chunk.length;
          if (totalSize > 0) {
            reportProgress(Math.min(99, Math.round((downloadedBytes / totalSize) * 100)));
          }
        });
        res.on('aborted', () => fail(new Error(`Download interrupted after ${downloadedBytes} bytes`)));
        res.on('error', fail);
        res.on('close', () => {
          if (!res.complete) fail(new Error(`Download interrupted after ${downloadedBytes} bytes`));
        });

        res.pipe(file);
        file.on('finish', () => {
          if (settled) return;
          settled = true;
          file.close();
          if (totalSize > 0 && downloadedBytes !== totalSize) {
            fs.unlink(destPath, () => {});
            reject(new Error(`Partial download: expected ${totalSize} bytes, received ${downloadedBytes}`));
            return;
          }
          reportProgress(100);
          resolve();
        });
        file.on('error', fail);
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Download timed out')); });
    }

    attempt(url);
  });
}

export function verifySHA256(filePath: string, expectedHash: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => {
      const actual = hash.digest('hex');
      resolve(actual === expectedHash);
    });
    stream.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Core update flow
// ---------------------------------------------------------------------------

/**
 * Fetch the best available manifest.  When the preview channel is enabled we
 * fetch both the stable and preview manifests and pick whichever reports the
 * newer version (stable wins on a tie).
 */
interface ManifestResult {
  manifest: UpdateManifest;
  sourceUrl: string;
}

async function fetchBestManifest(previewChannel: boolean): Promise<ManifestResult> {
  if (!previewChannel) {
    return { manifest: await fetchJSON(appendTelemetryParams(UPDATE_URL)), sourceUrl: UPDATE_URL };
  }

  // Fetch both in parallel; either may be missing (e.g. v2/latest.json
  // didn't exist until the first stable release after the v2 migration).
  const [stable, preview] = await Promise.all([
    fetchJSON(appendTelemetryParams(UPDATE_URL)).catch((err) => {
      appLog('update:check', 'warn', 'Stable manifest fetch failed', {
        meta: { url: UPDATE_URL, error: err instanceof Error ? err.message : String(err) },
      });
      return null as UpdateManifest | null;
    }),
    fetchJSON(appendTelemetryParams(PREVIEW_UPDATE_URL)).catch((err) => {
      appLog('update:check', 'warn', 'Preview manifest fetch failed', {
        meta: { url: PREVIEW_UPDATE_URL, error: err instanceof Error ? err.message : String(err) },
      });
      return null as UpdateManifest | null;
    }),
  ]);

  if (!stable && !preview) {
    throw new Error('Both stable and preview manifests unavailable');
  }
  if (!preview) return { manifest: stable!, sourceUrl: UPDATE_URL };
  if (!stable) return { manifest: preview, sourceUrl: PREVIEW_UPDATE_URL };

  // Pick whichever is newer. isNewerVersion handles prerelease suffixes
  // (rc, -beta.N) and considers a stable release newer than its prerelease.
  // One this OS can't run loses to one it can (#2924).
  const runnable = (m: UpdateManifest) => {
    const artifact = m.artifacts?.[platformKey()];
    return !artifact || !needsNewerSystem(artifact, currentSystemVersion());
  };
  if (runnable(preview) !== runnable(stable)) {
    return runnable(preview) ? { manifest: preview, sourceUrl: PREVIEW_UPDATE_URL } : { manifest: stable, sourceUrl: UPDATE_URL };
  }
  if (isNewerVersion(preview.version, stable.version)) {
    return { manifest: preview, sourceUrl: PREVIEW_UPDATE_URL };
  }
  return { manifest: stable, sourceUrl: UPDATE_URL };
}

/** A failure message short enough for a Settings line: no URL, one line, capped. */
function shortReason(msg: string): string {
  const oneLine = msg.replace(/ fetching \S+/, '').replace(/\s+/g, ' ').trim();
  return oneLine.length > 120 ? `${oneLine.slice(0, 119)}…` : oneLine;
}

const updateChecks = new Set<Promise<UpdateStatus>>();
const verifiedInstallers = new Map<string, string>();
const installerKey = (version: string, url: string | null, file: string | null) => JSON.stringify([version, url, file]);

export function checkForUpdates(manual = false, trigger: 'startup' | 'periodic' | 'manual' = manual ? 'manual' : 'periodic'): Promise<UpdateStatus> {
  let complete!: (status: UpdateStatus) => void;
  let fail!: (error: unknown) => void;
  const running = new Promise<UpdateStatus>((resolve, reject) => { complete = resolve; fail = reject; });
  // Register before publishing checking: a synchronous status listener can
  // start installation, which must wait for this already-admitted check.
  updateChecks.add(running);
  void running.then(() => updateChecks.delete(running), () => updateChecks.delete(running));
  void runUpdateCheck(manual, trigger).then(complete, fail);
  return running;
}

async function runUpdateCheck(
  manual = false,
  trigger: 'startup' | 'periodic' | 'manual' = manual ? 'manual' : 'periodic',
): Promise<UpdateStatus> {
  const checkStartMs = Date.now();
  if (status.state === 'downloading' || linuxInstalling || desktopApplying) {
    recordUpdateCheck({ startMs: checkStartMs, trigger, preview: getSettings().previewChannel, result: 'skipped_busy' });
    return getStatus();
  }

  const settings = getSettings();
  if (!manual && !settings.autoUpdate) {
    return getStatus();
  }
  // Every finished check stamps the time and its failure reason (or clears the last one), so the
  // Settings page never keeps an old time after a check ran (#3231). Read fresh: a toggle
  // flipped while the manifest was in flight must survive.
  const stampCheck = async (error: string | null, patch: Partial<UpdateSettings> = {}): Promise<void> => {
    try {
      await saveSettings({ ...getSettings(), ...patch, lastCheck: new Date().toISOString(), lastCheckError: error });
    } catch (saveErr) {
      appLog('update:check', 'warn', 'Saving the last check time failed', {
        meta: { error: saveErr instanceof Error ? saveErr.message : String(saveErr) },
      });
    }
  };
  const recordCheck = (result: Parameters<typeof recordUpdateCheck>[0]['result'], error?: unknown): void =>
    recordUpdateCheck({ startMs: checkStartMs, trigger, preview: settings.previewChannel, result, error });

  // An update already downloaded, kept if the newest one turns out to need a newer OS.
  const readyBefore = status.state === 'ready' ? { ...status } : null;
  // A background check leaves a ready update showing, and installable at quit, until it decides (#3104).
  if (!readyBefore || manual) setState('checking');
  appLog('update:check', 'info', 'Checking for updates', {
    meta: { manual, currentVersion: app.getVersion(), previewChannel: settings.previewChannel },
  });

  try {
    const { manifest, sourceUrl } = await withRetry(
      () => fetchBestManifest(settings.previewChannel),
      { label: 'manifest fetch' },
    );
    const currentVersion = app.getVersion();

    appLog('update:check', 'info', 'Fetched manifest', {
      meta: { sourceUrl, manifestVersion: manifest.version },
    });

    if (!isNewerVersion(manifest.version, currentVersion)) {
      appLog('update:check', 'info', 'App is up to date', {
        meta: { currentVersion, latestVersion: manifest.version },
      });
      // Stamped before the status broadcast, so a renderer that reloads settings on it sees the new time.
      await stampCheck(null);
      if (readyBefore) {
        // The ready one was pulled (or the channel moved back): don't install it at quit or on relaunch.
        await discardPendingUpdate(readyBefore.availableVersion, 'pulled');
        setState('idle', { availableVersion: null, downloadPath: null, artifactUrl: null, downloadProgress: 0 });
      } else setState('idle');
      recordCheck('up_to_date');
      return getStatus();
    }

    // Check if user dismissed this version
    if (!manual && settings.dismissedVersion === manifest.version) {
      appLog('update:check', 'info', 'Update dismissed by user', {
        meta: { version: manifest.version },
      });
      await stampCheck(null);
      setState('idle');
      recordCheck('dismissed');
      return getStatus();
    }

    const key = platformKey();
    const artifact = manifest.artifacts[key];
    if (!artifact) {
      appLog('update:check', 'warn', `No artifact for platform ${key}`, {
        meta: { version: manifest.version, availableKeys: Object.keys(manifest.artifacts) },
      });
      await stampCheck(null);
      // An update already downloaded stays ready (#3104).
      if (readyBefore) setState('ready', readyBefore);
      else setState('idle');
      recordCheck('no_artifact');
      return getStatus();
    }

    // An update this OS can't run would replace a working install with one that won't launch (#2924).
    const systemVersion = currentSystemVersion();
    if (needsNewerSystem(artifact, systemVersion)) {
      appLog('update:check', 'warn', `Update ${manifest.version} needs a newer OS; staying on ${currentVersion}`, {
        meta: { version: manifest.version, platform: key, systemVersion, minSystemVersion: artifact.minSystemVersion },
      });
      await stampCheck(null);
      if (readyBefore && readyBefore.availableVersion !== manifest.version) {
        // An earlier update already downloaded for this OS stays ready.
        setState('ready', readyBefore);
      } else {
        // Downloaded before its minimum was known, this OS can't run it.
        if (readyBefore) await discardPendingUpdate(readyBefore.availableVersion, 'os_too_old');
        setState('idle', readyBefore ? { availableVersion: null, downloadPath: null, artifactUrl: null, downloadProgress: 0 } : undefined);
      }
      recordCheck('os_too_old');
      return getStatus();
    }

    appLog('update:check', 'info', `Update available: ${manifest.version}`, {
      meta: { currentVersion, newVersion: manifest.version },
    });

    await stampCheck(null, { dismissedVersion: null });

    // On Windows, use Squirrel native update — skip our own download.
    // Update.exe will download the nupkg when we apply.
    if (process.platform === 'win32') {
      squirrelFeedIsPreview = sourceUrl === PREVIEW_UPDATE_URL;
      const releasesUrl = getSquirrelReleasesUrl(squirrelFeedIsPreview);
      appLog('update:check', 'info', 'Windows: Squirrel native update ready', {
        meta: { releasesUrl },
      });
      setState('ready', {
        availableVersion: manifest.version,
        releaseNotes: manifest.releaseNotes || null,
        releaseMessage: manifest.releaseMessage || null,
        downloadProgress: 100,
        downloadPath: '',
        error: null,
        artifactUrl: artifact.url,
      });
      recordCheck('available');
      return getStatus();
    }

    recordCheck('available');
    // macOS/Linux: download the artifact ourselves
    setState('checking', { availableVersion: manifest.version, artifactUrl: artifact.url, error: null, downloadProgress: 0 });
    await downloadUpdate(manifest.version, manifest.releaseNotes || null, manifest.releaseMessage || null, artifact);
    // downloadUpdate reports its own failure as `error`. An older update still on disk stays
    // ready; a failed one for the same version may have removed that very file, so not then.
    if (status.state === 'error' && readyBefore && readyBefore.availableVersion !== manifest.version) setState('ready', readyBefore);

    return getStatus();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appLog('update:check', 'error', `Update check failed: ${msg}`);
    await stampCheck(shortReason(msg));
    // A failed check (offline after sleep, a 5xx) leaves the update already downloaded
    // ready, so the banner and install-on-quit keep it (#3104).
    if (readyBefore) setState('ready', readyBefore);
    else setState('error', { error: msg, errorCategory: 'check' });
    recordCheck('failed', err);
    return getStatus();
  }
}

/** The OS version as Electron reports it (macOS `13.4.1`, Windows `10.0.19045`), or null outside Electron. */
function currentSystemVersion(): string | null {
  return typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : null;
}

/** True when the artifact names a minimum OS version and this OS is known to be below it. */
export function needsNewerSystem(artifact: UpdateArtifact, systemVersion: string | null): boolean {
  return !!artifact.minSystemVersion && !!systemVersion && !meetsMinSystemVersion(systemVersion, artifact.minSystemVersion);
}

/**
 * Whether `current` is at or above `min`, comparing dotted numbers part by
 * part (`13` equals `13.0.0`). A minimum that isn't dotted numbers sets no
 * limit, so a bad manifest value never strands a client.
 */
export function meetsMinSystemVersion(current: string, min: string): boolean {
  const parse = (v: string) => (/^\d+(\.\d+)*$/.test(v.trim()) ? v.trim().split('.').map(Number) : null);
  const want = parse(min);
  if (!want) return true;
  const have = (current.match(/^\d+(\.\d+)*/)?.[0] ?? '').split('.').filter(Boolean).map(Number);
  if (have.length === 0) return true;
  for (let i = 0; i < Math.max(want.length, have.length); i++) {
    const a = have[i] ?? 0, b = want[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** Exported for manual download fallback — returns the artifact URL if available. */
export function getArtifactUrl(): string | null {
  return status.artifactUrl;
}

async function downloadUpdate(
  version: string,
  releaseNotes: string | null,
  releaseMessage: string | null,
  artifact: UpdateArtifact,
): Promise<void> {
  const downloadStartMs = Date.now();
  const tmpDir = path.join(app.getPath('temp'), 'clubhouse-updates');
  await fsp.mkdir(tmpDir, { recursive: true });

  const ext = path.extname(new URL(artifact.url).pathname) || '.zip';
  const destPath = path.join(tmpDir, `Clubhouse-${version}${ext}`);

  // Skip download if file already exists and hash matches
  let precheckOp: Extract<UpdaterFsOp, 'cached-installer-access' | 'stale-installer-unlink'> = 'cached-installer-access';
  try {
    await fsp.access(destPath);
    try {
      const valid = await verifySHA256(destPath, artifact.sha256);
      if (valid) {
        appLog('update:download', 'info', 'Update already downloaded and verified');
        recordUpdateDownload({ startMs: downloadStartMs, result: 'already_downloaded' });
        verifiedInstallers.set(installerKey(version, artifact.url, destPath), artifact.sha256);
        await writePendingUpdateInfo({ version, sha256: artifact.sha256, downloadPath: destPath, releaseNotes, releaseMessage, artifactUrl: artifact.url, ...(artifact.minSystemVersion && { minSystemVersion: artifact.minSystemVersion }) });
        setState('ready', {
          availableVersion: version,
          releaseNotes,
          releaseMessage,
          downloadProgress: 100,
          downloadPath: destPath,
          error: null,
          artifactUrl: artifact.url,
        });
        return;
      }
    } catch {
      // Re-download if verification fails
    }
    precheckOp = 'stale-installer-unlink';
    await fsp.unlink(destPath);
  } catch (err) {
    // Best-effort pre-download cache check; non-ENOENT failures are logged locally and download continues
    if (!isMissingFileError(err)) {
      appLog('update:download', 'warn', 'Could not prepare update installer path', {
        meta: { op: precheckOp, code: safeFsErrorCode(err) },
      });
    }
  }

  setState('downloading', {
    availableVersion: version,
    releaseNotes,
    releaseMessage,
    downloadProgress: 0,
    error: null,
    artifactUrl: artifact.url,
  });

  try {
    await withRetry(
      async () => {
        // Clean up partial file from a previous failed attempt
        try {
          await fsp.unlink(destPath);
        } catch (err) {
          // Best-effort retry cleanup; non-ENOENT failures are logged locally and retry continues
          if (!isMissingFileError(err)) {
            appLog('update:download', 'warn', 'Could not prepare update installer path', {
              meta: { op: 'retry-installer-unlink' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
            });
          }
        }
        if (status.downloadProgress !== 0) {
          status = { ...status, downloadProgress: 0 };
          broadcastStatus();
        }
        await downloadFile(appendTelemetryParams(artifact.url), destPath, artifact.size, (percent) => {
          if (status.downloadProgress !== percent) {
            status = { ...status, downloadProgress: percent };
            broadcastStatus();
          }
        });
      },
      { label: 'artifact download' },
    );

    appLog('update:download', 'info', 'Download complete, verifying checksum');

    const valid = await verifySHA256(destPath, artifact.sha256);
    if (!valid) {
      await fsp.unlink(destPath);
      throw new Error('SHA-256 checksum verification failed');
    }

    appLog('update:download', 'info', 'Update verified and ready to install');
    recordUpdateDownload({ startMs: downloadStartMs, result: 'downloaded' });
    verifiedInstallers.set(installerKey(version, artifact.url, destPath), artifact.sha256);
    await writePendingUpdateInfo({ version, sha256: artifact.sha256, downloadPath: destPath, releaseNotes, releaseMessage, artifactUrl: artifact.url, ...(artifact.minSystemVersion && { minSystemVersion: artifact.minSystemVersion }) });
    setState('ready', {
      downloadProgress: 100,
      downloadPath: destPath,
      error: null,
      artifactUrl: artifact.url,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appLog('update:download', 'error', `Download failed: ${msg}`);
    setState('error', { error: msg, downloadProgress: 0, errorCategory: 'download' });
    recordUpdateDownload({ startMs: downloadStartMs, result: 'failed', error: err });
  }
}

// ---------------------------------------------------------------------------
// Apply update (quit, replace, relaunch)
// ---------------------------------------------------------------------------

function updateRelaunchEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (!process.env.CLUBHOUSE_USER_DATA) {
    // Copying process.env loses case-insensitive lookup on Windows.
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'CLUBHOUSE_DISABLE_AUTO_UPDATE') delete env[key];
    }
  }
  return env;
}

function relaunchAfterUpdate(): void {
  // Electron's relaunch has no env option. Limit the change to the synchronous call.
  const previous = process.env.CLUBHOUSE_DISABLE_AUTO_UPDATE;
  if (process.env.CLUBHOUSE_USER_DATA || previous === undefined) return app.relaunch();
  delete process.env.CLUBHOUSE_DISABLE_AUTO_UPDATE;
  try {
    app.relaunch();
  } finally {
    process.env.CLUBHOUSE_DISABLE_AUTO_UPDATE = previous;
  }
}

interface ApplyContext {
  sha256?: string;
  downloadPath: string | null;
  version: string;
  artifactUrl: string | null;
}

interface ApplyOptions {
  beforeInstall?: () => void;
  relaunch: boolean;
  requireApprovedVersion?: boolean;
  /**
   * Stops the agents. Runs once everything that can fail without touching them
   * (unpacking, the package installer) has succeeded, and before the updater or
   * the new app starts. Throwing here cancels the restart.
   */
  beforeRestart?: () => Promise<void>;
  /**
   * Runs right before a relaunch path calls app.exit(). The handlers exit the
   * process themselves, so anything the caller needs persisted (the apply
   * attempt marker) has to happen here or it never runs.
   */
  beforeExit?: () => Promise<void>;
  /**
   * Runs synchronously right before a relaunch path's telemetry flush: the
   * point past which the handler only spawns and exits. Telemetry records the
   * apply here so the flush that follows exports it.
   */
  onCommit?: () => void;
}

async function prepareApply(updateStatus: UpdateStatus, logScope: string): Promise<ApplyContext> {
  if (updateStatus.availableVersion && updateStatus.releaseNotes) {
    await writePendingReleaseNotes({
      version: updateStatus.availableVersion,
      releaseNotes: updateStatus.releaseNotes,
    });
  }
  appLog(logScope, 'info', logScope === 'update:apply' ? 'Applying update' : 'Applying update on quit (silent)', {
    meta: { version: updateStatus.availableVersion, downloadPath: updateStatus.downloadPath },
  });
  return {
    sha256: verifiedInstallers.get(installerKey(updateStatus.availableVersion!, updateStatus.artifactUrl, updateStatus.downloadPath)),
    downloadPath: updateStatus.downloadPath,
    version: updateStatus.availableVersion!,
    artifactUrl: updateStatus.artifactUrl,
  };
}

async function recordSuccessfulApply(context: ApplyContext): Promise<boolean> {
  await clearPendingUpdateInfo();
  return persistApplyAttempt({
    version: context.version,
    artifactUrl: context.artifactUrl,
    attemptedAt: new Date().toISOString(),
  });
}

/** Agents keep running while this does, so it must not block the main thread. */
function runUpdateTool(file: string, args: string[], options: { timeout: number; encoding?: BufferEncoding; windowsHide?: boolean }): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error) => { if (error) reject(error); else resolve(); });
  });
}

export async function applyMacUpdate(context: ApplyContext, { relaunch, beforeInstall, beforeRestart, beforeExit, onCommit }: ApplyOptions): Promise<boolean> {
  const { downloadPath } = context;
  if (!downloadPath) return false;
  const appBundlePath = app.getPath('exe').replace(/\/Contents\/MacOS\/.*$/, '');
  if (!appBundlePath.endsWith('.app') || !await pathExists(downloadPath)) return false;
  const tmpExtract = path.join(app.getPath('temp'), 'clubhouse-update-extract');
  const script = path.join(app.getPath('temp'), 'clubhouse-update.sh');
  if (relaunch) {
    await fsp.rm(tmpExtract, { recursive: true, force: true });
    await fsp.mkdir(tmpExtract, { recursive: true });
    await runUpdateTool('unzip', ['-o', '-q', downloadPath, '-d', tmpExtract], { timeout: 60_000 });
    const extracted = (await fsp.readdir(tmpExtract)).find((file) => file.endsWith('.app'));
    if (!extracted) throw new Error('No .app found in update archive');
    await fsp.writeFile(
      script,
      buildMacUpdateScript(appBundlePath, path.join(tmpExtract, extracted), tmpExtract, downloadPath, script),
      { mode: 0o755 },
    );
  } else {
    await fsp.writeFile(script, buildMacQuitUpdateScript(appBundlePath, downloadPath, tmpExtract, script), { mode: 0o755 });
  }
  if (relaunch) {
    beforeInstall?.();
    await beforeRestart?.();
    // Flush telemetry before the updater starts: app.exit() skips before-quit.
    onCommit?.();
    await flushBeforeExit();
  }
  const child = spawn('bash', [script], {
    detached: true,
    stdio: 'ignore',
    ...(relaunch && { env: updateRelaunchEnv() }),
  });
  await waitForChildSpawn(child);
  child.unref();
  if (relaunch) {
    await beforeExit?.();
    // Synchronously: app.exit doesn't wait for an async write (#2313).
    flushLogsSync();
    app.exit(0);
  }
  return true;
}

async function checkWindowsApprovedVersion(releasesUrl: string, approvedVersion: string): Promise<void> {
  let feed: string;
  try {
    feed = await fetchText(`${releasesUrl}/RELEASES`, 64 * 1024);
  } catch (cause) {
    throw new AppUpdateError('feed', { cause });
  }
  let latest: string | undefined;
  for (const line of feed.trim().split(/\r?\n/)) {
    const entry = /^[a-f\d]{40}\s+(?:com\.mason-allen\.)?clubhouse-(\d+\.\d+\.\d+(?:-beta\.?\d+|rc)?)-(?:full|delta)\.nupkg\s+\d+$/i.exec(line.trim());
    if (!entry) throw new AppUpdateError('feed');
    // electron-winstaller removes dots from NuGet prerelease labels.
    const version = entry[1].replace(/-beta(\d+)$/i, '-beta.$1');
    if (!latest || isNewerVersion(version, latest)) latest = version;
  }
  if (latest !== approvedVersion) throw new AppUpdateError('version_changed');
}

export async function applyWindowsUpdate(context: ApplyContext, { relaunch, beforeInstall, beforeRestart, beforeExit, onCommit, requireApprovedVersion }: ApplyOptions): Promise<boolean> {
  const updateExe = getSquirrelUpdateExePath();
  if (!await pathExists(updateExe)) {
    throw new Error('Update.exe not found. Please reinstall the app from https://www.agent-clubhouse.com/reinstall');
  }
  const releasesUrl = getSquirrelReleasesUrl(squirrelFeedIsPreview ?? getSettings().previewChannel);
  const appExeName = path.basename(process.execPath);
  if (relaunch) {
    if (requireApprovedVersion) await checkWindowsApprovedVersion(releasesUrl, context.version);
    beforeInstall?.();
    // Squirrel still reads the live HTTPS channel: a release published between
    // this check and --update can win. Pinning a local feed is a follow-up.
    await runUpdateTool(updateExe, ['--update', releasesUrl], {
      timeout: 300_000,
      encoding: 'utf-8',
      windowsHide: true,
    });
    await beforeRestart?.();
    flushLogs();
    // Before --processStart: the relaunched instance must not race this one
    // for the single-instance lock while telemetry flushes.
    onCommit?.();
    await flushBeforeExit();
    const child = spawn(updateExe, ['--processStart', appExeName], {
      env: updateRelaunchEnv(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    await waitForChildSpawn(child);
    child.unref();
    await beforeExit?.();
    flushLogsSync();
    app.exit(0);
    return true;
  }
  const child = spawn(updateExe, ['--update', releasesUrl], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  await waitForChildSpawn(child);
  child.unref();
  flushLogs();
  return true;
}

function waitForChildSpawn(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (spawnErr: Error) => {
      appLog('update:apply-on-quit', 'error', `Updater failed to start: ${spawnErr.message}`);
      reject(spawnErr);
    });
  });
}

/** An installed package may still need an app restart after a follow-up failure.
 * Keep that phase separate so retrying never runs its package scripts twice. */
let linuxInstalledUpdate: { version: string; artifactUrl: string | null; sha256: string } | null = null;
let linuxInstalling = false;
let linuxInstallingKey: string | null = null;
let linuxInstallIndeterminate = false;

function installedLinuxIdentity(version: string | null, url: string | null, file: string | null, hash?: string): boolean {
  const sha256 = hash ?? verifiedInstallers.get(installerKey(version!, url, file));
  return !!sha256 && linuxInstalledUpdate?.version === version && linuxInstalledUpdate.artifactUrl === url && linuxInstalledUpdate.sha256 === sha256;
}

export const linuxInstallerTools = {
  async executable(name: string): Promise<string> {
    for (const directory of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
      const candidate = path.join(directory, name);
      try { await fsp.access(candidate, fs.constants.X_OK); return candidate; }
      catch { /* A different system directory may contain the tool. */ }
    }
    throw new AppUpdateError('prerequisites');
  },
};

async function linuxInstaller(context: ApplyContext): Promise<{ executable: string; args: string[] }> {
  const file = context.downloadPath;
  if (!file || !path.isAbsolute(file) || !/\.(deb|rpm)$/.test(file)) throw new AppUpdateError('missing');
  try {
    if (!(await fsp.stat(file)).isFile()) throw new Error('not a regular file');
    await fsp.access(file, fs.constants.R_OK);
  } catch (cause) { throw new AppUpdateError('missing', { cause }); }
  const manager = file.endsWith('.rpm') ? 'rpm' : 'dpkg';
  const [executable, packageManager] = await Promise.all([
    linuxInstallerTools.executable('pkexec'), linuxInstallerTools.executable(manager),
  ]);
  return { executable, args: ['--disable-internal-agent', packageManager, ...(manager === 'rpm' ? ['-Uvh'] : ['-i']), file] };
}

/** No authorization prompt or package manager runs during this prerequisite check. */
export async function preflightUpdate(updateStatus: UpdateStatus = status, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== 'linux') return;
  await Promise.allSettled([...updateChecks]);
  if (installedLinuxIdentity(updateStatus.availableVersion, updateStatus.artifactUrl, updateStatus.downloadPath)) return;
  await linuxInstaller({ downloadPath: updateStatus.downloadPath, version: updateStatus.availableVersion!, artifactUrl: updateStatus.artifactUrl });
}

export function getUpdateInstallNotice(): string | null {
  return process.platform === 'linux' ? linuxInstalling && linuxInstallingKey === installerKey(status.availableVersion!, status.artifactUrl, status.downloadPath)
    ? 'Linux installation is still running. OS authorization may be needed on this computer; agents will stop only after installation succeeds.'
    : installedLinuxIdentity(status.availableVersion, status.artifactUrl, status.downloadPath) ? 'The package was installed. Retry the update to finish restarting Clubhouse; the installer will not run again.'
      : 'Linux may require OS authorization on the computer being updated.' : null;
}

function runLinuxInstaller(executable: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    // Do not kill a package manager on a timer: it may be changing the package database.
    // No terminal fallback; Polkit still owns all OS authorization decisions.
    const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let diagnostic = '';
    child.stderr?.on('data', (chunk: Buffer) => { if (diagnostic.length < 64 * 1024) diagnostic += chunk.toString().slice(0, 64 * 1024 - diagnostic.length); });
    let spawnFailed = false;
    child.once('error', (cause) => { spawnFailed = true; reject(new AppUpdateError('install', { cause })); });
    child.once('close', (code, signal) => {
      if (spawnFailed) return;
      if (code === 0 && !signal) { resolve(); return; }
      const category = code === 126 || code === 127 ? 'elevation' : 'install_unknown';
      if (category === 'install_unknown') linuxInstallIndeterminate = true;
      reject(new AppUpdateError(category, { cause: new Error(`Installer exited ${code} (${signal ?? 'no signal'}): ${diagnostic}`) }));
    });
  });
}

export async function applyLinuxUpdate(context: ApplyContext, { relaunch, beforeRestart, beforeExit, onCommit, beforeInstall }: ApplyOptions): Promise<boolean> {
  if (linuxInstalling) throw new AppUpdateError('install_running');
  // Acquire before yielding: checks already in flight finish, new checks skip.
  linuxInstalling = true;
  linuxInstallingKey = installerKey(context.version, context.artifactUrl, context.downloadPath);
  broadcastStatus();
  try {
    await Promise.allSettled([...updateChecks]);
    beforeInstall?.();
    if (!installedLinuxIdentity(context.version, context.artifactUrl, context.downloadPath, context.sha256)) {
      if (linuxInstallIndeterminate) throw new AppUpdateError('install_unknown');
      const installer = await linuxInstaller(context);
      const hash = context.sha256 ?? verifiedInstallers.get(installerKey(context.version, context.artifactUrl, context.downloadPath));
      if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) throw new AppUpdateError('missing');
      const directory = await fsp.mkdtemp(path.join(app.getPath('temp'), 'clubhouse-install-'));
      try {
        await fsp.chmod(directory, 0o700);
        const file = path.join(directory, `approved${path.extname(context.downloadPath!)}`);
        await fsp.copyFile(context.downloadPath!, file, fs.constants.COPYFILE_EXCL);
        await fsp.chmod(file, 0o400);
        if (!await verifySHA256(file, hash)) throw new AppUpdateError('missing');
        beforeInstall?.();
        await runLinuxInstaller(installer.executable, [...installer.args.slice(0, -1), file]);
        linuxInstalledUpdate = { version: context.version, artifactUrl: context.artifactUrl, sha256: hash };
        // Retain the exact verified identity even if the original download is removed.
        verifiedInstallers.set(installerKey(context.version, context.artifactUrl, context.downloadPath), hash);
      } finally { await fsp.rm(directory, { recursive: true, force: true }); }
      appLog(relaunch ? 'update:apply' : 'update:apply-on-quit', 'info', 'Linux package installed successfully', { meta: { version: context.version } });
    }
  } finally { linuxInstalling = false; linuxInstallingKey = null; broadcastStatus(); }
  if (relaunch) {
    await beforeRestart?.();
    await beforeExit?.();
    relaunchAfterUpdate();
    onCommit?.();
    await flushBeforeExit();
    app.exit(0);
  }
  return true;
}

export const platformUpdateHandlers = {
  applyMacUpdate,
  applyWindowsUpdate,
  applyLinuxUpdate,
};

export async function applyPlatformUpdate(
  context: ApplyContext,
  options: ApplyOptions,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform === 'darwin') {
    return platformUpdateHandlers.applyMacUpdate(context, options);
  }
  if (platform === 'win32') {
    return platformUpdateHandlers.applyWindowsUpdate(context, options);
  }
  if (platform === 'linux') return platformUpdateHandlers.applyLinuxUpdate(context, options);
  return false;
}

interface ApplyUpdateOptions {
  requireApplied?: boolean;
  beforeRestart?: () => Promise<void>;
  validateInstall?: () => void;
}

/** A macOS or Windows restart is being prepared or committed. The update stays `ready`
 * meanwhile, so checks and install-on-quit must not work on the same files. */
let desktopApplying = false;

export async function applyUpdate(updateStatus: UpdateStatus = status, options: ApplyUpdateOptions = {}): Promise<void> {
  if (updateStatus.state !== 'ready') {
    throw new Error('No update ready to apply');
  }
  desktopApplying = process.platform !== 'linux';
  try {
    await applyReadyUpdate(updateStatus, options);
  } finally {
    desktopApplying = false;
  }
}

async function applyReadyUpdate(updateStatus: UpdateStatus, options: ApplyUpdateOptions): Promise<void> {
  const applyStartMs = Date.now();
  let context: ApplyContext;
  try {
    context = await prepareApply(updateStatus, 'update:apply');
  } catch (cause) {
    if (!options.requireApplied) throw cause;
    throw new AppUpdateError('prepare', { cause });
  }

  // macOS and Windows stay `ready` until the restart commits: a remote approval's
  // checks, which run during beforeRestart, require the approved update to be ready.
  const consumed: Partial<UpdateStatus> = process.platform === 'linux' ? {} : {
    availableVersion: null,
    releaseNotes: null,
    releaseMessage: null,
    downloadProgress: 0,
    downloadPath: null,
    error: null,
    artifactUrl: null,
  };
  let consumedStatus = false;
  const consumeStatus = (): void => {
    if (consumedStatus || process.platform === 'linux') return;
    consumedStatus = true;
    setState('idle', consumed);
  };
  // Errors the caller's own checks threw: the update itself is still good.
  const refusals = new Set<unknown>();
  const { beforeRestart, validateInstall } = options;

  // The relaunch handlers exit the process themselves, so the attempt marker
  // must be written from their beforeExit hook. The fallback covers a handler
  // that returns without exiting.
  let recorded = false;
  let recording: Promise<boolean> | null = null;
  const recordOnce = async (): Promise<void> => {
    if (recorded) return;
    if (recording) {
      await recording;
      return;
    }
    const run = recordSuccessfulApply(context);
    recording = run;
    try {
      if (await run) recorded = true;
    } finally {
      if (recording === run) recording = null;
    }
  };
  // The handlers call onCommit right before their telemetry flush (they flush
  // before beforeExit on macOS and Windows), so the apply span is exported.
  // Past that point a handler only spawns and exits; a spawn failure there is
  // rare and still reaches the catch below, after this span went out.
  let spanRecorded = false;
  const onCommit = (): void => {
    consumeStatus();
    if (spanRecorded) return;
    spanRecorded = true;
    recordUpdateApply({ startMs: applyStartMs, mode: 'relaunch', ok: true });
  };

  try {
    const applied = await applyPlatformUpdate(context, {
      relaunch: true, beforeExit: recordOnce, onCommit,
      ...(beforeRestart && {
        beforeRestart: async () => {
          try { await beforeRestart(); } catch (error) { refusals.add(error); throw error; }
        },
      }),
      ...(options.requireApplied && { requireApprovedVersion: true }),
      ...(validateInstall && {
        beforeInstall: () => {
          try { validateInstall(); } catch (error) { refusals.add(error); throw error; }
        },
      }),
    });
    if (applied) {
      consumeStatus();
      await recordOnce();
      return;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appLog('update:apply', 'error', `Failed to apply update: ${msg}`);
    if (!spanRecorded) recordUpdateApply({ startMs: applyStartMs, mode: 'relaunch', ok: false, error: err });
    if (process.platform === 'linux') {
      if (context.downloadPath) {
        try {
          shell.showItemInFolder(context.downloadPath);
        } catch {
          // Opening the file manager is only a convenience fallback.
        }
      }
      const installed = installedLinuxIdentity(context.version, context.artifactUrl, context.downloadPath, context.sha256);
      const category = err instanceof AppUpdateError ? err.category : installed ? 'restart_installed' : 'install';
      setState(installed ? 'ready' : 'error', {
        error: APP_UPDATE_FAILURE_MESSAGES[category], errorCategory: category,
        availableVersion: context.version, artifactUrl: context.artifactUrl, downloadPath: context.downloadPath,
      });
      if (options.requireApplied) throw err instanceof AppUpdateError ? err : new AppUpdateError(category, { cause: err });
      return;
    }
    // Stopped by the caller, not by the installer: keep the update ready and the reason intact.
    if (refusals.has(err)) throw err;
    setState('error', { ...consumed, error: `Update failed: ${msg}`, errorCategory: err instanceof AppUpdateError ? err.category : 'install', availableVersion: context.version, artifactUrl: context.artifactUrl });
    if (options.requireApplied && !(err instanceof AppUpdateError)) throw new AppUpdateError('install', { cause: err });
    throw err;
  }
  // No platform handler applied the update; this relaunch is the fallback.
  if (!spanRecorded) recordUpdateApply({ startMs: applyStartMs, mode: 'relaunch', ok: false });
  if (options.requireApplied) {
    const error = 'The installer could not be applied. Update Clubhouse from the desktop.';
    setState('error', { ...consumed, error, errorCategory: 'missing', availableVersion: context.version, artifactUrl: context.artifactUrl });
    throw new AppUpdateError('missing');
  }
  await beforeRestart?.();
  consumeStatus();
  relaunchAfterUpdate();
  await flushBeforeExit();
  app.exit(0);
  return;
}

// ---------------------------------------------------------------------------
// Apply update silently on quit (no relaunch)
// ---------------------------------------------------------------------------

export async function applyUpdateOnQuit(updateStatus: UpdateStatus = status): Promise<void> {
  // Quitting while a restart is being prepared: the downloaded update is kept for the next launch.
  if (updateStatus.state !== 'ready' || desktopApplying) {
    return; // No update ready — nothing to do
  }

  const applyStartMs = Date.now();
  const context = await prepareApply(updateStatus, 'update:apply-on-quit');

  try {
    const applied = await applyPlatformUpdate(context, { relaunch: false });
    recordUpdateApply({ startMs: applyStartMs, mode: 'on_quit', ok: applied });
    if (applied) await recordSuccessfulApply(context);
  } catch (err) {
    appLog('update:apply-on-quit', 'warn', `Failed to apply update on quit: ${err instanceof Error ? err.message : String(err)}`);
    recordUpdateApply({ startMs: applyStartMs, mode: 'on_quit', ok: false, error: err });
  }
  return;
}

// ---------------------------------------------------------------------------
// Dismiss
// ---------------------------------------------------------------------------

export async function dismissUpdate(): Promise<void> {
  if (status.availableVersion) {
    const settings = getSettings();
    await saveSettings({ ...settings, dismissedVersion: status.availableVersion });
  }
  setState('idle', {
    availableVersion: null,
    releaseNotes: null,
    releaseMessage: null,
    downloadProgress: 0,
    downloadPath: null,
    error: null,
    artifactUrl: null,
  });
}

// ---------------------------------------------------------------------------
// Pending update info (persisted so banner shows immediately on next launch)
// ---------------------------------------------------------------------------

interface PendingUpdateInfo {
  sha256?: string;
  version: string;
  downloadPath: string;
  releaseNotes: string | null;
  releaseMessage: string | null;
  artifactUrl?: string | null;
  /** The artifact's minimum OS version, checked again when the update is restored (#2924). */
  minSystemVersion?: string;
}

function pendingUpdateInfoPath(): string {
  return path.join(app.getPath('userData'), 'pending-update-info.json');
}

export async function writePendingUpdateInfo(info: PendingUpdateInfo): Promise<void> {
  try {
    await fsp.writeFile(pendingUpdateInfoPath(), JSON.stringify(info), 'utf-8');
  } catch (err) {
    // Non-critical restore cache; failure is logged locally without blocking update readiness
    appLog('update:restore', 'warn', 'Could not persist pending update info', {
      meta: { op: 'pending-update-info-write' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
    });
    return;
  }
  // A freshly written update supersedes an earlier rejection (republished, or the OS was upgraded).
  await clearPendingUpdateRejection();
}

export async function readPendingUpdateInfo(): Promise<PendingUpdateInfo | null> {
  try {
    const data = await fsp.readFile(pendingUpdateInfoPath(), 'utf-8');
    return JSON.parse(data) as PendingUpdateInfo;
  } catch {
    return null;
  }
}

/** False when the file may still be on disk. Never throws. */
export async function clearPendingUpdateInfo(): Promise<boolean> {
  try {
    await fsp.unlink(pendingUpdateInfoPath());
  } catch (err) {
    // Best-effort restore cache cleanup; non-absence failures are logged locally
    if (!isMissingFileError(err, true)) {
      appLog('update:restore', 'warn', 'Could not remove pending update info', {
        meta: { op: 'pending-update-info-unlink' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
      });
      return false;
    }
  }
  return true;
}

// A tombstone for a pulled or unsupported update whose pending info could not be
// removed (#5240). It is a separate file because the pending one may be locked.

interface PendingUpdateRejection {
  version: string;
  reason: 'pulled' | 'os_too_old';
}

function pendingUpdateRejectionPath(): string {
  return path.join(app.getPath('userData'), 'pending-update-rejected.json');
}

async function discardPendingUpdate(version: string | null, reason: PendingUpdateRejection['reason']): Promise<void> {
  if (await clearPendingUpdateInfo() || !version) return;
  const rejection: PendingUpdateRejection = { version, reason };
  try {
    await fsp.writeFile(pendingUpdateRejectionPath(), JSON.stringify(rejection), 'utf-8');
  } catch (err) {
    // Nothing else can be persisted; failure is logged locally and the check continues
    appLog('update:restore', 'warn', 'Could not record rejected pending update', {
      meta: { op: 'pending-update-rejection-write' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
    });
  }
}

async function readPendingUpdateRejection(): Promise<PendingUpdateRejection | null> {
  try {
    const data = JSON.parse(await fsp.readFile(pendingUpdateRejectionPath(), 'utf-8')) as PendingUpdateRejection;
    return data?.reason === 'pulled' || data?.reason === 'os_too_old' ? data : null;
  } catch {
    return null;
  }
}

async function clearPendingUpdateRejection(): Promise<void> {
  try {
    await fsp.unlink(pendingUpdateRejectionPath());
  } catch (err) {
    // Best-effort tombstone cleanup; a leftover only delays a restore until the next check
    if (!isMissingFileError(err, true)) {
      appLog('update:restore', 'warn', 'Could not remove rejected update record', {
        meta: { op: 'pending-update-rejection-unlink' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Apply attempt tracking (detect silent update failures across restarts)
// ---------------------------------------------------------------------------

interface ApplyAttempt {
  version: string;
  artifactUrl: string | null;
  attemptedAt: string;
}

function applyAttemptPath(): string {
  return path.join(app.getPath('userData'), 'update-apply-attempt.json');
}

async function persistApplyAttempt(attempt: ApplyAttempt): Promise<boolean> {
  try {
    await fsp.writeFile(applyAttemptPath(), JSON.stringify(attempt), 'utf-8');
    return true;
  } catch (err) {
    // Non-critical apply-attempt marker; failure is logged locally and apply continues
    appLog('update:apply-detect', 'warn', 'Could not persist update apply attempt', {
      meta: { op: 'apply-attempt-write' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
    });
    return false;
  }
}

export async function writeApplyAttempt(attempt: ApplyAttempt): Promise<void> {
  await persistApplyAttempt(attempt);
}

export async function readApplyAttempt(): Promise<ApplyAttempt | null> {
  try {
    const data = await fsp.readFile(applyAttemptPath(), 'utf-8');
    return JSON.parse(data) as ApplyAttempt;
  } catch {
    return null;
  }
}

export async function clearApplyAttempt(): Promise<void> {
  try {
    await fsp.unlink(applyAttemptPath());
  } catch (err) {
    // Best-effort apply-attempt cleanup; non-absence failures are logged locally
    if (!isMissingFileError(err, true)) {
      appLog('update:apply-detect', 'warn', 'Could not remove update apply attempt', {
        meta: { op: 'apply-attempt-unlink' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Pending release notes (persisted across restarts for What's New dialog)
// ---------------------------------------------------------------------------

function pendingNotesPath(): string {
  return path.join(app.getPath('userData'), 'pending-release-notes.json');
}

async function writePendingReleaseNotes(notes: PendingReleaseNotes): Promise<void> {
  try {
    await fsp.writeFile(pendingNotesPath(), JSON.stringify(notes), 'utf-8');
  } catch (err) {
    // Non-critical What's New cache; failure is logged locally and never blocks apply
    appLog('update:apply', 'warn', 'Could not persist pending release notes', {
      meta: { op: 'pending-release-notes-write' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
    });
  }
}

export async function getPendingReleaseNotes(): Promise<PendingReleaseNotes | null> {
  try {
    const data = await fsp.readFile(pendingNotesPath(), 'utf-8');
    return JSON.parse(data) as PendingReleaseNotes;
  } catch {
    return null;
  }
}

export async function clearPendingReleaseNotes(): Promise<void> {
  try {
    await fsp.unlink(pendingNotesPath());
  } catch (err) {
    // Best-effort What's New cleanup; non-absence failures are logged locally so caller state updates continue
    if (!isMissingFileError(err, true)) {
      appLog('update:apply', 'warn', 'Could not remove pending release notes', {
        meta: { op: 'pending-release-notes-unlink' satisfies UpdaterFsOp, code: safeFsErrorCode(err) },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Version history (for What's New settings page)
// ---------------------------------------------------------------------------

/**
 * Filter version history entries to only include versions that:
 * - Are <= the current app version (user shouldn't see future versions)
 * - Are within the last MAX_HISTORY_MONTHS months
 * - Are capped at MAX_HISTORY_VERSIONS entries
 * Results are returned newest-first.
 */
export function filterVersionHistory(
  entries: VersionHistoryEntry[],
  currentVersion: string,
): VersionHistoryEntry[] {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - MAX_HISTORY_MONTHS);

  return entries
    .filter((entry) => {
      // Only include versions <= current version
      if (isNewerVersion(entry.version, currentVersion)) return false;
      // Only include entries within the time window
      const entryDate = new Date(entry.releaseDate);
      if (entryDate < cutoff) return false;
      return true;
    })
    .sort((a, b) => {
      // Newest first: sort by version descending
      if (isNewerVersion(a.version, b.version)) return -1;
      if (isNewerVersion(b.version, a.version)) return 1;
      return 0;
    })
    .slice(0, MAX_HISTORY_VERSIONS);
}

/**
 * Compose version history entries into a single markdown document.
 * Each version gets an H1 header with the release title, followed by
 * its release notes content, and separated by horizontal rules.
 */
export function composeVersionHistoryMarkdown(entries: VersionHistoryEntry[]): string {
  return entries
    .map((entry) => {
      const title = entry.releaseMessage || `v${entry.version}`;
      const header = `# ${title}`;
      const notes = entry.releaseNotes || '';
      return `${header}\n\n${notes}`;
    })
    .join('\n\n----\n\n');
}

export async function getVersionHistory(): Promise<{ markdown: string; entries: VersionHistoryEntry[] }> {
  const currentVersion = app.getVersion();
  appLog('update:history', 'info', 'Fetching version history', { meta: { currentVersion, historyUrl: HISTORY_URL } });

  try {
    const entries = await fetchJSON<VersionHistoryEntry[]>(appendTelemetryParams(HISTORY_URL));
    if (!Array.isArray(entries)) {
      appLog('update:history', 'warn', 'Invalid history.json format');
      return { markdown: '', entries: [] };
    }
    const filtered = filterVersionHistory(entries, currentVersion);
    const markdown = composeVersionHistoryMarkdown(filtered);
    return { markdown, entries: filtered };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appLog('update:history', 'error', `Failed to fetch version history: ${msg}`);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export function getStatus(): UpdateStatus {
  return { ...status, autoUpdatesDisabledForLaunch: updatesDisabledByTestLaunch() };
}

export function onStatusChanged(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

// A packaged app can inherit the test switch from ordinary launch tooling.
function updatesDisabledByTestLaunch(): boolean {
  return process.env.CLUBHOUSE_DISABLE_AUTO_UPDATE === '1' && (!app.isPackaged || !!process.env.CLUBHOUSE_USER_DATA);
}

/** Whether this installation can use the existing self-updater, without its relaunch-only fallback. */
export function getSelfUpdateUnsupportedReason(): string | null {
  if (!app.isPackaged) return 'This is a development build. Update it from the desktop.';
  if (updatesDisabledByTestLaunch()) return 'Updates are disabled for this build.';
  if (!/^\d+\.\d+\.\d+(?:-beta\.\d+|rc)?$/.test(app.getVersion()) || app.getName().toLowerCase() !== 'clubhouse') {
    return 'This build cannot update itself. Install a release build from the desktop.';
  }
  if (process.platform === 'darwin') {
    return /\/Contents\/MacOS\/[^/]+$/.test(app.getPath('exe')) ? null : 'This installation is not an updatable Mac app.';
  }
  if (process.platform === 'win32') {
    return fs.existsSync(getSquirrelUpdateExePath()) ? null : 'This installation has no updater. Reinstall Clubhouse from the desktop.';
  }
  if (process.platform === 'linux' && (linuxSelfUpdateSupported ??= detectLinuxPackageFormat() !== 'unknown')) return null;
  return 'This installation needs a manual update from the desktop.';
}

/** Remote approvals must not reach applyUpdate's relaunch-only fallback. */
/** A human review binds to bytes as well as the visible version. */
export function getReadyUpdateIdentity(): string {
  return JSON.stringify([status.availableVersion, status.artifactUrl, status.downloadPath,
    verifiedInstallers.get(installerKey(status.availableVersion!, status.artifactUrl, status.downloadPath)) ?? null]);
}

export function getReadyUpdateProblem(): string | null {
  if (status.state !== 'ready' || !status.availableVersion || !isNewerVersion(status.availableVersion, app.getVersion())) {
    return 'The update is not ready to install.';
  }
  if (process.platform === 'linux') {
    if (installedLinuxIdentity(status.availableVersion, status.artifactUrl, status.downloadPath)) return null;
    if (!verifiedInstallers.has(installerKey(status.availableVersion, status.artifactUrl, status.downloadPath))) return 'Refresh the update check to verify this Linux installer before approving it.';
  }
  if (process.platform !== 'win32') {
    const extension = status.downloadPath ? path.extname(status.downloadPath) : '';
    const supported = process.platform === 'darwin' ? extension === '.zip' : extension === '.deb' || extension === '.rpm';
    if (!supported || !status.downloadPath || !fs.existsSync(status.downloadPath)) return 'The downloaded installer is missing or cannot be applied. Download the update again from the desktop.';
  }
  return null;
}

export function _rememberVerifiedInstallerForTesting(version: string, url: string | null, file: string, sha256: string): void {
  verifiedInstallers.set(installerKey(version, url, file), sha256);
}

export function _setStatusForTesting(nextStatus: UpdateStatus): void {
  status = { ...nextStatus };
  linuxSelfUpdateSupported = undefined;
  linuxInstalledUpdate = null;
  linuxInstalling = false;
  linuxInstallIndeterminate = false;
  desktopApplying = false;
  verifiedInstallers.clear();
}

/**
 * Whether the app should kick off automatic update checks on startup.
 *
 * Auto-update only applies to packaged builds — an unpackaged build (dev run
 * or the E2E harness, which launches via the main entry, not a packaged app)
 * cannot apply a downloaded update anyway. Worse, letting the check run under
 * E2E means a real "update available/ready" banner can appear mid-run, overlay
 * the UI, and break otherwise-unrelated interactions (editor focus clicks,
 * canvas context menus) — a flaky failure that depends purely on update-check
 * timing. Manual "check for updates" (checkForUpdates) is unaffected; only the
 * automatic startup trigger is gated. A packaged smoke test can opt out
 * using its disposable profile.
 */
export function shouldAutoCheckOnStartup(): boolean {
  return app.isPackaged && !updatesDisabledByTestLaunch();
}

export async function startPeriodicChecks(): Promise<void> {
  if (checkTimer) return;

  let settings = getSettings();

  // Seed lastSeenVersion on first launch to prevent What's New on fresh install
  if (settings.lastSeenVersion === null) {
    settings = { ...settings, lastSeenVersion: app.getVersion() };
    await saveSettings(settings);
  }

  // Clear dismissedVersion on startup so the banner always shows if an update
  // is already downloaded. The dismiss is session-scoped (renderer-side timer).
  if (settings.dismissedVersion) {
    settings = { ...settings, dismissedVersion: null };
    await saveSettings(settings);
  }

  // Detect previous apply attempt that failed silently (app restarted but
  // version didn't change).  If found, flag it so the UI shows manual download.
  const attempt = await readApplyAttempt();
  const currentVersion = app.getVersion();
  let previousAttemptFailed = false;

  if (attempt) {
    if (isNewerVersion(attempt.version, currentVersion)) {
      // We tried to apply this version but we're still on the old one
      appLog('update:apply-detect', 'warn', 'Previous update apply attempt did not succeed', {
        meta: { attemptedVersion: attempt.version, currentVersion, attemptedAt: attempt.attemptedAt },
      });
      previousAttemptFailed = true;
      void recordApplyVerification(false);
      // Keep the marker — it will be cleared when we successfully update
    } else {
      // Update succeeded (or we moved past that version) — clean up
      void recordApplyVerification(true);
      await clearApplyAttempt();
    }
  }

  // Restore ready state immediately if a pending update was downloaded in a
  // previous session and the file is still on disk.
  let pending = await readPendingUpdateInfo();
  const rejection = pending && await readPendingUpdateRejection();
  if (pending && rejection && rejection.version === pending.version) {
    appLog('update:restore', 'warn', 'Not restoring a rejected pending update', {
      meta: { version: pending.version, reason: rejection.reason },
    });
    if (await clearPendingUpdateInfo()) await clearPendingUpdateRejection();
    pending = null;
  }
  // On Windows, Update.exe handles downloads so downloadPath is empty.
  // On macOS, the downloaded file must still exist on disk.
  const pendingReady = pending && (
    process.platform === 'win32' ||
    (pending.downloadPath && await pathExists(pending.downloadPath))
  );
  if (pending && pendingReady) {
    if (needsNewerSystem({ url: '', sha256: '', minSystemVersion: pending.minSystemVersion }, currentSystemVersion())) {
      appLog('update:restore', 'warn', 'Not restoring a pending update this OS is too old for', {
        meta: { version: pending.version, systemVersion: currentSystemVersion(), minSystemVersion: pending.minSystemVersion },
      });
      await clearPendingUpdateInfo();
    } else if (isNewerVersion(pending.version, currentVersion)) {
      appLog('update:restore', 'info', 'Restoring pending update from previous session', {
        meta: { version: pending.version },
      });
      if (pending.sha256 && /^[a-f0-9]{64}$/i.test(pending.sha256)) verifiedInstallers.set(installerKey(pending.version, pending.artifactUrl || null, pending.downloadPath), pending.sha256);
      setState('ready', {
        availableVersion: pending.version,
        releaseNotes: pending.releaseNotes,
        releaseMessage: pending.releaseMessage,
        downloadProgress: 100,
        downloadPath: pending.downloadPath,
        error: null,
        artifactUrl: pending.artifactUrl || null,
        applyAttempted: previousAttemptFailed,
      });
    } else {
      // The pending update is for a version we already have (or older) — clean up
      await clearPendingUpdateInfo();
    }
  } else if (previousAttemptFailed && attempt) {
    // No pending download file but we know a previous apply failed —
    // show error state with manual download fallback
    setState('error', {
      availableVersion: attempt.version,
      error: 'Previous update attempt did not complete',
      artifactUrl: attempt.artifactUrl,
      applyAttempted: true,
    });
  }

  // Saving update preferences can also start checks after launch.
  if (!settings.autoUpdate || updatesDisabledByTestLaunch()) return;

  // Check on startup (delayed to let the app settle)
  setTimeout(() => {
    checkForUpdates(false, 'startup').catch((err: unknown) => {
      appLog('update:check', 'error', `Startup update check failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, 30_000); // 30 second delay after startup

  // Periodic checks
  checkTimer = every(() => {
    const currentSettings = getSettings();
    if (currentSettings.autoUpdate) {
      checkForUpdates().catch((err: unknown) => {
        appLog('update:check', 'error', `Periodic update check failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }, CHECK_INTERVAL_MS, { unref: false });
  checkTimer.start();
}

export function stopPeriodicChecks(): void {
  if (checkTimer) {
    checkTimer.stop();
    checkTimer = null;
  }
}
