/**
 * The certificate each device identity was pinned to on this computer, kept after its
 * pairing ends. Written synchronously and atomically before a saved row can be deleted,
 * so a restart never finds neither the row nor its certificate.
 */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { backupUnreadableFile, replaceFileSync } from './settings-store';
import { appLog } from './log-service';
import { annexEphemeralSession } from './annex-network-profile';

const FILENAME = 'annex-known-certificates.json';
const PRIVATE_MODE = 0o600;

interface KnownCertificatesFile {
  version: 1;
  certificates: Record<string, string>;
  /** Set once a record here couldn't be read: what it held is unknown, so it never clears by itself. */
  incomplete?: true;
}

export interface KnownCertificatesIO {
  /** The saved text, or undefined when there's no file yet. Throws when it can't be read. */
  read(): string | undefined;
  /** Atomic, durable replacement. Throws when it can't be written. */
  write(body: string): void;
  /** Keeps a copy of an unreadable file before anything replaces it. Throws when it can't. */
  preserve(): void;
}

const filePath = () => path.join(app.getPath('userData'), FILENAME);
const fileIO: KnownCertificatesIO = {
  read: () => {
    try {
      return fs.readFileSync(filePath(), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
      throw err;
    }
  },
  write: (body) => replaceFileSync(filePath(), body, PRIVATE_MODE, { syncDirectory: true }),
  preserve: () => backupUnreadableFile(filePath(), PRIVATE_MODE),
};

let chosen: KnownCertificatesIO | undefined;
/** A memory-only Annex profile keeps this in memory too, like its peers: it never touches the disk. */
const io = (): KnownCertificatesIO => chosen ??= annexEphemeralSession() ? memoryKnownCertificatesForTests() : fileIO;
let loaded: KnownCertificatesFile | undefined;
/** Whether the file on disk may be replaced: false until an unreadable one has been copied aside. */
let preserved = true;

function parse(raw: string): KnownCertificatesFile {
  const value = JSON.parse(raw) as Partial<KnownCertificatesFile> | null;
  const certificates = value?.certificates;
  if (!value || value.version !== 1 || !certificates || typeof certificates !== 'object' || Array.isArray(certificates)
    || !Object.entries(certificates).every(([fp, cert]) => fp === fp.toLowerCase() && typeof cert === 'string' && cert.length > 0)
    || (value.incomplete !== undefined && value.incomplete !== true)) throw new Error('Invalid known certificates');
  return { version: 1, certificates: { ...certificates }, ...(value.incomplete && { incomplete: true }) };
}

function load(): KnownCertificatesFile {
  if (loaded) return loaded;
  let raw: string | undefined;
  try {
    raw = io().read();
    loaded = raw === undefined ? { version: 1, certificates: {} } : parse(raw);
  } catch (err) { // telemetry-exempt: logged; fails closed for network joins until it reads again
    // Fail closed: what it held is unknown. It's copied aside before anything replaces it.
    appLog('core:annex', 'warn', 'Could not read the saved device certificates; network joins of devices not saved here are refused', {
      meta: { file: FILENAME, error: err instanceof SyntaxError ? 'invalid JSON' : err instanceof Error ? err.message : String(err) },
    });
    loaded = { version: 1, certificates: {}, incomplete: true };
    preserved = false;
  }
  return loaded;
}

/** The certificate this identity was last pinned to here, if any. */
export function knownCertificate(fingerprint: string): string | undefined {
  return load().certificates[fingerprint.toLowerCase()];
}

/** Whether the record can't vouch for which identities were pinned here before. */
export function knownCertificatesIncomplete(): boolean {
  return !!load().incomplete;
}

/**
 * Records certificates durably. `replace` false keeps one already recorded. Returns
 * false, changing nothing, when the record can't be written: the caller must not end
 * a pairing whose certificate isn't recorded.
 */
export function recordCertificates(entries: Iterable<{ fingerprint: string; certificate: string | undefined; replace: boolean }>): boolean {
  const current = load();
  const certificates = { ...current.certificates };
  let changed = false;
  for (const { fingerprint, certificate, replace } of entries) {
    if (!certificate) continue;
    const fp = fingerprint.toLowerCase();
    if (certificates[fp] === certificate || (!replace && certificates[fp])) continue;
    certificates[fp] = certificate;
    changed = true;
  }
  if (!changed && preserved) return true;
  const next: KnownCertificatesFile = { version: 1, certificates, ...(current.incomplete && { incomplete: true }) };
  try {
    if (!preserved) io().preserve();
    preserved = true;
    io().write(JSON.stringify(next));
    loaded = next;
    return true;
  } catch (err) { // telemetry-exempt: logged; the caller keeps the pairing it was about to end
    appLog('core:annex', 'warn', 'Could not save the device certificates', { meta: { file: FILENAME, error: err instanceof Error ? err.message : String(err) } });
    return false;
  }
}

/** Forgets what was read, as a restart would. Tests may pass their own storage. */
export function resetKnownCertificatesForTests(storage?: KnownCertificatesIO): void {
  chosen = storage;
  loaded = undefined;
  preserved = true;
}

/** Storage held in memory (a memory-only profile's, and tests'): `text` is what's on "disk"; `fail` makes the next operations throw. */
export function memoryKnownCertificatesForTests(): KnownCertificatesIO & { text: string | undefined; copies: string[]; fail: { read?: Error; write?: Error; preserve?: Error } } {
  const storage = {
    text: undefined as string | undefined,
    copies: [] as string[],
    fail: {} as { read?: Error; write?: Error; preserve?: Error },
    read: () => { if (storage.fail.read) throw storage.fail.read; return storage.text; },
    write: (body: string) => { if (storage.fail.write) throw storage.fail.write; storage.text = body; },
    preserve: () => { if (storage.fail.preserve) throw storage.fail.preserve; if (storage.text !== undefined) storage.copies.push(storage.text); },
  };
  return storage;
}
