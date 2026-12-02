/** Structural validation only. Arbitrary packages must not be unpacked without independent expansion bounds. */
import { createHash } from 'node:crypto';
import { isSafeHandoffPath } from '../../shared/handoff-manifest';
import { DELETE_PATCH_LIMITS } from './delete-patch-artifacts';

export const DELETE_PATCH_SOURCE_LIMITS = { files: 4096, directories: 4096, fileBytes: 8 * 1024 ** 2,
  workingBytes: 16 * 1024 ** 2, plainPatchBytes: 8 * 1024 ** 2, indexPatchBytes: 8 * 1024 ** 2, bundleBytes: 24 * 1024 ** 2,
  historyObjects: 8192, historyObjectBytes: 8 * 1024 ** 2, historyBytes: 32 * 1024 ** 2,
  replayDiskBytes: 128 * 1024 ** 2 } as const;
export interface DeletePatchFile { path: string; mode: '100644' | '100755'; sha256: string; content: string }
export interface DeletePatchPackage {
  format: 'clubhouse-delete-patch'; version: 1; head: string; sourceVersion: string;
  base: string; indexEntries: string; indexPatch: string; bundle: string; files: DeletePatchFile[];
}
const fail = (): never => { throw new Error('patch_package_invalid'); };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, expected: string[]) => Object.keys(v).sort().join(',') === expected.sort().join(',');
const matches = (v: unknown, pattern: RegExp): v is string => typeof v === 'string' && pattern.test(v);
function decode(value: unknown, maximum: number) {
  if (typeof value !== 'string' || value.length > Math.ceil(maximum / 3) * 4) fail();
  const decoded = Buffer.from(value as string, 'base64');
  if (decoded.length > maximum || decoded.toString('base64') !== value) fail();
  return decoded;
}
export function parseDeletePatchPackage(bytes: Buffer): DeletePatchPackage {
  if (!bytes.length || bytes.length > DELETE_PATCH_LIMITS.artifactBytes) fail();
  let raw: unknown, encoded: string;
  try { encoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); raw = JSON.parse(encoded); }
  catch { return fail(); }
  if (!object(raw) || JSON.stringify(raw) !== encoded || !keys(raw, ['format', 'version', 'head', 'sourceVersion', 'base', 'indexEntries', 'indexPatch', 'bundle', 'files'])
    || raw.format !== 'clubhouse-delete-patch' || raw.version !== 1 || !matches(raw.head, /^[a-f0-9]{40}$/)
    || !matches(raw.base, /^[a-f0-9]{40}$/) || !matches(raw.sourceVersion, /^[a-f0-9]{64}$/)
    || typeof raw.indexEntries !== 'string' || Buffer.byteLength(raw.indexEntries) > 2 * 1024 ** 2
    || !Array.isArray(raw.files) || raw.files.length > DELETE_PATCH_SOURCE_LIMITS.files) fail();
  const value = raw as unknown as DeletePatchPackage;
  const entries = value.indexEntries.split('\0').filter(Boolean), indexed = new Set<string>();
  if (entries.length > DELETE_PATCH_SOURCE_LIMITS.files || value.indexEntries && !value.indexEntries.endsWith('\0')) fail();
  for (const entry of entries) {
    const row = /^(100644|100755) ([a-f0-9]{40}) 0\t([\s\S]+)$/.exec(entry);
    if (!row || !isSafeHandoffPath(row[3]) || indexed.has(row[3])) fail();
    indexed.add(row[3]);
  }
  decode(value.indexPatch, DELETE_PATCH_SOURCE_LIMITS.indexPatchBytes);
  const bundle = decode(value.bundle, DELETE_PATCH_SOURCE_LIMITS.bundleBytes);
  const header = Buffer.from(`# v2 git bundle\n${value.head} HEAD\n\n`);
  const pack = bundle.subarray(header.length);
  if (!bundle.subarray(0, header.length).equals(header) || pack.length < 32 || pack.subarray(0, 4).toString('ascii') !== 'PACK'
    || ![2, 3].includes(pack.readUInt32BE(4)) || pack.readUInt32BE(8) < 1 || pack.readUInt32BE(8) > DELETE_PATCH_SOURCE_LIMITS.historyObjects
    || !createHash('sha1').update(pack.subarray(0, -20)).digest().equals(pack.subarray(-20))) fail();
  const paths = new Set<string>(); let total = 0;
  for (const item of value.files) {
    if (!object(item) || !keys(item, ['path', 'mode', 'sha256', 'content']) || !isSafeHandoffPath(item.path)
      || paths.has(item.path) || !['100644', '100755'].includes(item.mode) || !matches(item.sha256, /^[a-f0-9]{64}$/)) fail();
    const data = decode(item.content, DELETE_PATCH_SOURCE_LIMITS.fileBytes); total += data.length;
    if (total > DELETE_PATCH_SOURCE_LIMITS.workingBytes || createHash('sha256').update(data).digest('hex') !== item.sha256) fail();
    paths.add(item.path);
  }
  return value;
}
