/** A synchronous last-await fence for the exact admitted durable agent and project. No recovery or writes. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { AgentConfigTarget } from './agent-config-reader';
import type { DurableAgentConfig } from '../../shared/types';
import { getBaseDirPath } from './base-dir';

const MAX_INVENTORY_BYTES = 4 * 1024 * 1024;
type RecordValue = Record<string, unknown>;
const record = (v: unknown): v is RecordValue => !!v && typeof v === 'object' && !Array.isArray(v);

export interface ReadOnlyMetadataBudget { remainingBytes: number; remainingFiles: number }
export class ReadOnlyMetadataLimitError extends Error {
  readonly code = 'metadata_limit';
  constructor(message: string, readonly reason: 'aggregate' | 'file' | 'other' = 'other') { super(message); }
}
/** Per-query bookkeeping only; callers still admit the related registered roots. */
export const createReadOnlyMetadataBudget = (): ReadOnlyMetadataBudget => ({ remainingBytes: 8 * 1024 * 1024, remainingFiles: 32 });
function metadataAdmission(budget: ReadOnlyMetadataBudget | undefined, bytes: number, file: boolean): void {
  if (!budget) return;
  if (!Number.isSafeInteger(budget.remainingBytes) || budget.remainingBytes < 0 || budget.remainingBytes > 8 * 1024 * 1024
    || !Number.isSafeInteger(budget.remainingFiles) || budget.remainingFiles < 0 || budget.remainingFiles > 32
    || budget.remainingBytes < bytes || file && !budget.remainingFiles) throw new ReadOnlyMetadataLimitError('Metadata read limit reached.', 'aggregate');
  budget.remainingBytes -= bytes;
  if (file) budget.remainingFiles--;
}

function inventory(root: string, relative: string, maxBytes = MAX_INVENTORY_BYTES, budget?: ReadOnlyMetadataBudget, sizePolicy: 'catalog' | 'local-launch' = 'catalog'): { value: unknown; signature: string; byteLength: number; rootNamespace?: string } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_INVENTORY_BYTES) throw new ReadOnlyMetadataLimitError('Invalid metadata read bound.');
  metadataAdmission(budget, 0, true);
  const anchor = fs.realpathSync(root);
  const chain = new Map<string, fs.BigIntStats>([[anchor, fs.lstatSync(anchor, { bigint: true })]]);
  let file = anchor;
  for (const part of relative.split('/')) {
    if (!part || part === '.' || part === '..') throw new Error('Invalid inventory path.');
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.isSymbolicLink()) throw new Error('Linked inventory is not an identity witness.');
    chain.set(file, stat);
  }
  const leaf = chain.get(file)!;
  if (!leaf.isFile()) throw new Error('Inventory witness unavailable.');
  if (sizePolicy === 'catalog' && leaf.size > BigInt(maxBytes)) throw new ReadOnlyMetadataLimitError('Inventory exceeds the read bound.', 'file');
  const same = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino;
  const verify = () => {
    for (const [member, original] of chain) {
      const current = fs.lstatSync(member, { bigint: true });
      const relative = path.relative(anchor, fs.realpathSync(member));
      if (current.isSymbolicLink() || !same(original, current) || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) throw new Error('Inventory path changed.');
    }
  };
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || !same(leaf, before)) throw new Error('Inventory changed while opening.');
    if (sizePolicy === 'catalog' && before.size > BigInt(maxBytes)) throw new ReadOnlyMetadataLimitError('Inventory exceeds the read bound.', 'file');
    verify();
    metadataAdmission(budget, Number(before.size) + 1, false);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let size = 0;
    while (size < bytes.length) { const n = fs.readSync(fd, bytes, size, bytes.length - size, size); if (!n) break; size += n; }
    const after = fs.fstatSync(fd, { bigint: true });
    verify();
    if (sizePolicy === 'catalog' && size > maxBytes) throw new ReadOnlyMetadataLimitError('Inventory exceeds the read bound.', 'file');
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error('Inventory changed while reading.');
    const digest = createHash('sha256').update(bytes.subarray(0, size)).digest('hex');
    const identity = [...chain.values()].map((stat) => `${stat.dev}:${stat.ino}`).join('/');
    const rootInfo = chain.get(anchor)!;
    // This is the SAME held/verified root used for the primary witness. Only
    // a usable inode tuple may join a cache namespace; a path fallback cannot
    // prove directory replacement. Dev/ino is not universal ABA/runtime proof.
    const namespace = relative === '.clubhouse/agents.json' && rootInfo.isDirectory()
      && typeof rootInfo.dev === 'bigint' && typeof rootInfo.ino === 'bigint' && rootInfo.ino > 0n ? `ino:${rootInfo.dev}:${rootInfo.ino}` : undefined;
    const rootNamespace = namespace && namespace.length <= 8192 ? namespace : undefined;
    return { rootNamespace, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))), signature: `${identity}:${after.size}:${after.mtimeNs}:${after.ctimeNs}:${digest}`, byteLength: size };
  } finally { fs.closeSync(fd); }
}

/** Native launch fence only, for an already admitted registered project.
 * Matches the ordinary launch read's file-size policy; this is never a catalog
 * projector or a wire DTO. Namespace/descriptor freshness and no-recovery
 * behavior are the same as the bounded read below.
 */
export function readReadOnlyLaunchAgentPrimary(projectPath: string): { raw: unknown; rootNamespace?: string } {
  if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath) || projectPath.includes('\0')) throw new Error('Launch project was not admitted.');
  const read = inventory(projectPath, '.clubhouse/agents.json', MAX_INVENTORY_BYTES, undefined, 'local-launch');
  return { raw: read.value, rootNamespace: read.rootNamespace };
}

function absentAgentInventory(projectPath: string): string {
  const root = fs.realpathSync(projectPath);
  const project = fs.lstatSync(root, { bigint: true });
  if (!project.isDirectory()) throw new Error('Project unavailable.');
  const folder = path.join(root, '.clubhouse');
  let identity = `${project.dev}:${project.ino}:no-config-folder`;
  try {
    const config = fs.lstatSync(folder, { bigint: true });
    if (!config.isDirectory() || config.isSymbolicLink()) throw new Error('Unsafe config folder.');
    identity = `${project.dev}:${project.ino}:${config.dev}:${config.ino}`;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  for (const name of ['agents.json', 'agents.json.bak']) {
    try { fs.lstatSync(path.join(folder, name)); throw new Error('Agent inventory is present.'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return `${identity}:empty`;
}
function primaryMetadataReceipt(root: string, relative: string, signature: string, maxBytes: number): { current(): boolean } {
  // Separate factory retains primitives only, never the decoded document.
  return { current: () => { try { return inventory(root, relative, maxBytes).signature === signature; } catch { return false; } } };
}
function absentMetadataReceipt(root: string, signature: string): { current(): boolean } {
  return { current: () => { try { return absentAgentInventory(root) === signature; } catch { return false; } } };
}
/**
 * INTERNAL raw metadata snapshot for scoped host projectors, never a wire DTO.
 * The caller must derive and admit registered related roots before calling,
 * validate collection schemas, whitelist selected fields, and retain receipt.
 * Only these fixed metadata filenames are supported. No load/recovery/writes.
 */
export function readReadOnlyPrimaryMetadata(root: string, relative: 'projects.json' | '.clubhouse/agents.json' | 'dispatcher-connections.json', options: { maxBytes?: number; budget: ReadOnlyMetadataBudget }): {
  raw: unknown; missing: boolean; receipt: { current(): boolean };
  /** Internal observed root tuple only; never serialized or used as authority. */
  rootNamespace?: string;
} {
  if (typeof root !== 'string' || !root || root.length > 4096 || !path.isAbsolute(root) || root.includes('\0')
    || !['projects.json', '.clubhouse/agents.json', 'dispatcher-connections.json'].includes(relative)) throw new Error('Metadata root was not admitted.');
  if (!options?.budget) throw new ReadOnlyMetadataLimitError('Metadata budget was not admitted.');
  try {
    const { value, signature, byteLength, rootNamespace } = inventory(root, relative, options.maxBytes, options.budget);
    return { raw: value, missing: false, rootNamespace, receipt: primaryMetadataReceipt(root, relative, signature, Math.max(1, byteLength)) };
  } catch (error) {
    if (relative !== '.clubhouse/agents.json' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const signature = absentAgentInventory(root);
    return { raw: [], missing: true, receipt: absentMetadataReceipt(root, signature) };
  }
}

/** Bind the complete primary list actually read, including disposed/empty membership. */
export function captureReadOnlyAgentInventoryWitness(projectPath: string, expected: readonly DurableAgentConfig[]): { current(): boolean } {
  const read = () => {
    try {
      const agents = inventory(projectPath, '.clubhouse/agents.json');
      if (!Array.isArray(agents.value) || JSON.stringify(agents.value) !== JSON.stringify(expected)) throw new Error('Helper inventory changed.');
      return agents.signature;
    } catch (error) {
      if (expected.length || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Strict peeks treat a readable project with neither primary nor backup as
      // verified empty. Pin that absence; later creation must invalidate it.
      return absentAgentInventory(projectPath);
    }
  };
  const admitted = read();
  return { current: () => { try { return read() === admitted; } catch { return false; } } };
}

function registeredProject(project: AgentConfigTarget['project']): string {
    const projects = inventory(getBaseDirPath(), 'projects.json');
    const rows = Array.isArray(projects.value) ? projects.value : record(projects.value) && projects.value.version === 1 ? projects.value.projects : null;
    if (!Array.isArray(rows) || !rows.every((p) => record(p) && typeof p.id === 'string' && typeof p.path === 'string')
      || new Set(rows.map((p) => p.id)).size !== rows.length
      || rows.filter((p) => p.id === project.id && p.path === project.path).length !== 1) throw new Error('Admitted project is no longer registered.');
    return projects.signature;
}

/** Quick runs have a retained run identity, not a fabricated durable agents.json row. */
export function captureReadOnlyProjectWitness(project: AgentConfigTarget['project']): { current(): boolean } {
  const admitted = registeredProject(project);
  return { current: () => { try { return registeredProject(project) === admitted; } catch { return false; } } };
}

/** Validate the same selected raw record; a same-name replacement is never admitted. */
function selectedAgentInventory(target: AgentConfigTarget): string {
  const agents = inventory(target.project.path, '.clubhouse/agents.json');
  if (!Array.isArray(agents.value) || !agents.value.every((a) => record(a) && typeof a.id === 'string' && typeof a.name === 'string')
    || new Set(agents.value.map((a) => a.id)).size !== agents.value.length) throw new Error('Agent inventory is unreadable.');
  const selected = agents.value.filter((a) => a.id === target.agent.id);
  if (selected.length !== 1 || selected[0].disposedAt || JSON.stringify(selected[0]) !== JSON.stringify(target.agent)) throw new Error('Admitted agent identity changed.');
  return agents.signature;
}

/** Fixed role folder plus the actual admitted primary inventory, without a project-list requirement. */
export function captureReadOnlyRoleTargetWitness(target: AgentConfigTarget, roleCurrent: () => boolean): { current(): boolean } {
  const read = () => {
    if (!roleCurrent()) throw new Error('Selected role identity changed.');
    const signature = selectedAgentInventory(target);
    if (!roleCurrent()) throw new Error('Selected role identity changed.');
    return signature;
  };
  const admitted = read();
  return { current: () => { try { return read() === admitted; } catch { return false; } } };
}

/** The target was strictly resolved already; bind that exact snapshot, never a subsequent name match. */
export function captureReadOnlyAgentTargetWitness(target: AgentConfigTarget): { current(): boolean } {
  const read = () => registeredProject(target.project) + '\0' + selectedAgentInventory(target);
  const admitted = read();
  return { current: () => { try { return read() === admitted; } catch { return false; } } };
}

/** Fixed saved connection sources only. Root admission/selection belongs to
 * the consumer, which retains its separate target/role/auth/profile receipts. */
const CONNECTION_SOURCE_METADATA = [
  'connection-card.json', 'registry.json', 'membership.json',
  '.clubhouse/group-projects/registry.json', '.clubhouse/group-projects/tombstones.json',
  '.clubhouse-dev/group-projects/registry.json', '.clubhouse-dev/group-projects/tombstones.json', '.clubhouse/.local/orchestrator-connections.json',
  '.clubhouse/plugin-data/canvas/kv/canvas-instances.json', '.clubhouse/plugin-data/canvas/kv/canvas-instances-backup.json',
  '.clubhouse/plugin-data/canvas/kv/canvas-active-id.json',
  '.clubhouse/plugin-data/canvas/kv/canvas-wires.json', '.clubhouse/plugin-data/canvas/kv/canvas-zone-wires.json',
  '.clubhouse/plugin-data-local/canvas/kv/canvas-instances.json', '.clubhouse/plugin-data-local/canvas/kv/canvas-instances-backup.json',
  '.clubhouse/plugin-data-local/canvas/kv/canvas-active-id.json',
  '.clubhouse/plugin-data-local/canvas/kv/canvas-wires.json', '.clubhouse/plugin-data-local/canvas/kv/canvas-zone-wires.json',
] as const;
export type ReadOnlyConnectionSourceMetadata = typeof CONNECTION_SOURCE_METADATA[number];
/** Observe the first absent component in a fixed primary/backup path. Never
 * follows a descendant link or opens/creates a recovery file. Existing ancestor
 * identities are checked again before accepting absence. */
function absentConnectionSourcePath(root: string, relative: string): string {
  const anchor = fs.realpathSync(root), first = fs.lstatSync(anchor, { bigint: true });
  if (!first.isDirectory()) throw new Error('Source root unavailable.');
  const chain = new Map<string, fs.BigIntStats>([[anchor, first]]); let file = anchor, missing = '';
  for (const part of relative.split('/')) {
    if (!part || part === '.' || part === '..') throw new Error('Invalid source path.');
    file = path.join(file, part);
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (stat.isSymbolicLink()) throw new Error('Source path is linked.');
      chain.set(file, stat);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      missing = path.relative(anchor, file); break;
    }
  }
  if (!missing) throw new Error('Source primary or recovery copy is present.');
  for (const [member, stat] of chain) {
    const now = fs.lstatSync(member, { bigint: true });
    if (!now.isDirectory() || now.isSymbolicLink() || stat.dev !== now.dev || stat.ino !== now.ino) throw new Error('Source directory changed.');
  }
  return [...chain.values()].map((s) => `${s.dev}:${s.ino}`).join('/') + ':' + missing;
}
function absentConnectionSource(root: string, relative: string): string {
  return absentConnectionSourcePath(root, relative) + '\0' + absentConnectionSourcePath(root, relative + '.bak');
}
function absentConnectionSourceReceipt(root: string, relative: string, signature: string): { current(): boolean } {
  return { current: () => { try { return absentConnectionSource(root, relative) === signature; } catch { return false; } } };
}
/** Internal bounded primary-only source read; no generic settings/Canvas/group
 * loader, collection, migration, quarantine, cache warmup, timers or writes.
 * Missing is verified against the primary AND .bak. A separate Canvas recovery
 * key must be checked by its consumer before declaring a never-saved store.
 * Raw is transient internal evidence, NEVER a response/retained DTO. */
export function readReadOnlyConnectionSourceMetadata(root: string, relative: ReadOnlyConnectionSourceMetadata, options: { maxBytes?: number; budget: ReadOnlyMetadataBudget }): {
  raw: unknown; missing: boolean; receipt: { current(): boolean };
} {
  if (typeof root !== 'string' || !root || root.length > 4096 || !path.isAbsolute(root) || root.includes('\0')
    || !CONNECTION_SOURCE_METADATA.includes(relative)) throw new Error('Connection source root was not admitted.');
  if (!options?.budget) throw new ReadOnlyMetadataLimitError('Connection source budget was not admitted.');
  try {
    const { value, signature, byteLength } = inventory(root, relative, options.maxBytes, options.budget);
    return { raw: value, missing: false, receipt: primaryMetadataReceipt(root, relative, signature, Math.max(1, byteLength)) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const signature = absentConnectionSource(root, relative);
    return { raw: undefined, missing: true, receipt: absentConnectionSourceReceipt(root, relative, signature) };
  }
}
