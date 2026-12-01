/** Main-private ORIGINAL source observation across owned removals. Not a replay, registration or native effect permit. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonical } from '../../shared/canonical';
import type { OriginalPatchRemovalTarget, PatchRemovalProgressReceipt } from './delete-patch-removal';
import { readDeletePatchSequenceMetadata } from './delete-patch-generator';
import { captureOriginalSequenceRefs, sequenceStamp, sequenceNamespace } from './delete-patch-sequence-refs';
import { readOnlyGit } from './read-only-repository-changes';
export interface OriginalSequenceSource {
  original: Readonly<OriginalPatchRemovalTarget>; sourceVersion: string;
  /** The SAME host-built pre-effect review/source/ref guard, checked around capture awaits and never rebased. */
  assertReviewCurrent(): void;
}
const fail = (): never => { throw new Error('patch_sequence_original_source_changed'); };
const json = (value: unknown) => canonical(JSON.parse(JSON.stringify(value ?? null)));
function synchronous(check: () => unknown): void {
  const value = check(); if (value && typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {}); fail(); // telemetry-exempt: a final original-authority fence must be synchronous.
  }
}
/** Capture once before retention/effects, requiring the SAME original reviewed source version. Never recapture after a transition. */
export async function captureOriginalPatchSourceSequence(raw: readonly OriginalSequenceSource[], originalCurrent: () => void,
  originalObservations: () => readonly PatchRemovalProgressReceipt[]) {
  const authority = () => synchronous(originalCurrent); authority();
  if (typeof originalObservations !== 'function') fail();
  const observations = originalObservations;
  const sample = (): readonly PatchRemovalProgressReceipt[] => {
    const result: unknown = observations();
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      void Promise.resolve(result).catch(() => {}); fail(); // telemetry-exempt: the original main-owned ledger snapshot must be synchronous.
    }
    if (Array.isArray(result)) return result;
    return fail();
  };
  if (sample().length) fail(); // Never recapture/rebase once the original operation has reported a native outcome.
  if (!raw.length || raw.length > 8 || Buffer.byteLength(JSON.stringify(raw)) > 64 * 1024) fail();
  const targets = raw.map(value => ({ original: structuredClone(value.original), sourceVersion: value.sourceVersion })), keys = new Set<string>();
  const reviewChecks = raw.map(value => { if (typeof value.assertReviewCurrent !== 'function') fail(); return value.assertReviewCurrent.bind(value); });
  const beforeCapture = () => { authority(); for (const review of reviewChecks) synchronous(review); authority(); };
  beforeCapture();
  for (const target of targets) {
    const original = target.original;
    if (!original || !path.isAbsolute(original.path) || !path.isAbsolute(original.projectPath) || !original.agentId || !original.createdAt
      || !/^[a-f0-9]{40}$/.test(original.head) || !/^[a-f0-9]{64}$/.test(original.registration) || !/^[a-f0-9]{64}$/.test(target.sourceVersion)
      || keys.has(json(original)) || targets.some(other => other !== target && other.original.path === original.path)) fail();
    keys.add(json(original));
  }
  const sources: Array<{ target: Omit<OriginalSequenceSource, 'assertReviewCurrent'>; root: string; common: string; metadata: Map<string, string | null>; namespaces: Map<string, string>; strict(): void }> = [];
  let metadataBytes = 0;
  const refs = new Map<string, ReturnType<typeof captureOriginalSequenceRefs>>(); let retired = false;
  const progress = new Map<string, { removal?: PatchRemovalProgressReceipt['removal']; branch?: PatchRemovalProgressReceipt['branch'] }>();
  try {
    for (const target of targets) {
      beforeCapture();
      // Inner file reads retain the original authority and their own metadata fences. The full original review is checked
      // on both sides of this await, rather than rescanning every source/ref tree for every file in the snapshot.
      const observed = await readDeletePatchSequenceMetadata(target.original.path, target.sourceVersion, authority); beforeCapture();
      if (observed.head !== target.original.head || target.original.branch !== undefined && target.original.branch !== observed.branch) fail();
      if (sources.some(source => observed.root === source.root || observed.root.startsWith(source.root + path.sep) || source.root.startsWith(observed.root + path.sep))) fail();
      const common = new TextDecoder('utf-8', { fatal: true }).decode(await readOnlyGit(target.original.projectPath, ['--no-replace-objects', 'rev-parse', '--git-common-dir'], 16 * 1024)).trim();
      beforeCapture(); if (fs.realpathSync(path.resolve(target.original.projectPath, common)) !== observed.commonDir) fail();
      metadataBytes += Buffer.byteLength(JSON.stringify([...observed.metadata])); if (metadataBytes > 8 * 1024 ** 2) throw new Error('patch_sequence_metadata_limit');
      const namespaces = new Map<string, string>();
      for (const [file, expected] of observed.metadata) if (expected !== null && (file === observed.commonDir || file.startsWith(path.join(observed.commonDir, 'refs') + path.sep) || file === path.join(observed.commonDir, 'refs'))) {
        const stat = fs.lstatSync(file, { bigint: true }); if (sequenceStamp(stat) !== expected) fail();
        if (stat.isDirectory()) namespaces.set(file, sequenceNamespace(stat));
      }
      if (!refs.has(observed.commonDir)) refs.set(observed.commonDir, captureOriginalSequenceRefs(observed.commonDir));
      sources.push({ target, root: observed.root, common: observed.commonDir, metadata: observed.metadata, namespaces, strict: observed.current });
    }
    for (const source of sources) source.strict(); beforeCapture();
    // Initial guards include whole pre-effect metadata. Keep only original metadata primitives in the sequence phase.
    reviewChecks.length = 0;
  } catch (error) { for (const ref of refs.values()) ref.clear(); sources.length = 0; retired = true; throw error; }
  const reportStates = (reports: readonly PatchRemovalProgressReceipt[]) => {
    if (reports.length > targets.length || Buffer.byteLength(JSON.stringify(reports)) > 8 * 256 * 1024) fail();
    const observed = new Set<string>(), closed = new Set<string>(), removed = new Map<string, Set<string>>(), seen = new Set<string>();
    for (const report of structuredClone(reports)) {
      const source = sources.find(value => json(value.target.original) === json(report.original));
      if (!source || seen.has(json(report.original))) fail(); seen.add(json(report.original));
      const native = report.removal, id = json(report.original), prior = progress.get(id);
      if (prior?.removal && json(prior.removal) !== json(native) || prior?.branch && json(prior.branch) !== json(report.branch)) fail();
      if (native) closed.add(id);
      progress.set(id, { removal: structuredClone(native), branch: structuredClone(report.branch) });
      if (native?.state !== 'observed') { if (report.branch) fail(); continue; }
      if (native.gone !== true || !native.effects.length || native.effects.length > 2 || native.effects.some((effect, index) => !['git', 'folder'].includes(effect) || index === 1 && (effect !== 'folder' || native.effects[0] !== 'git'))) fail();
      observed.add(json(report.original));
      if (report.branch?.status === 'removed') {
        const branch = source.target.original.branch;
        if (!branch || !/^[A-Za-z0-9_-][A-Za-z0-9_./-]*$/.test(branch) || branch.includes('..') || branch.endsWith('.lock')) fail();
        const names = removed.get(source.common) ?? new Set<string>(); names.add(`refs/heads/${branch}`); removed.set(source.common, names);
      } else if (report.branch && report.branch.status !== 'kept') fail();
    }
    for (const id of progress.keys()) if (!seen.has(id)) fail();
    return { observed, closed, removed };
  };
  let initialized = false;
  const check = (next?: Readonly<OriginalPatchRemovalTarget>) => {
    if (retired) fail(); authority();
    const reports = sample(); if (!initialized && reports.length) fail();
    const state = reportStates(reports);
    if (next && (!keys.has(json(next)) || state.closed.has(json(next)) || [...state.closed].some(id => !state.observed.has(id)))) fail();
    for (const source of sources) {
      if (state.observed.has(json(source.target.original))) continue; // Facts about the old source never authorize touching a replacement at its path.
      if (fs.realpathSync(source.target.original.path) !== source.root || fs.lstatSync(source.target.original.path).isSymbolicLink()) fail();
      const owned = sources.some(other => other.common === source.common && state.observed.has(json(other.target.original)));
      const removed = state.removed.get(source.common) ?? new Set<string>();
      for (const [file, expected] of source.metadata) {
        let stat: fs.BigIntStats | undefined;
        try { stat = fs.lstatSync(file, { bigint: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (owned && file === source.common || removed.size && source.namespaces.has(file)) {
          if (!stat || sequenceNamespace(stat) !== source.namespaces.get(file)) fail();
        } else if (removed.size && file === path.join(source.common, 'packed-refs')) {
          // The complete original ref projection below permits only receipt-explained deletion, never a replacement ref value.
        } else if ((stat ? sequenceStamp(stat) : null) !== expected) fail();
      }
    }
    for (const [common, ref] of refs) ref.current(state.removed.get(common) ?? new Set());
    authority();
  };
  const current = (next?: Readonly<OriginalPatchRemovalTarget>) => {
    try { check(next); } catch (error) { retired = true; throw error; }
  };
  current();
  initialized = true;
  return {
    /** Before the actual Git/fallback dispatch only. Ordinary in-flight authority must NOT recheck a source already being removed. */
    assertBeforeEffect: (next: Readonly<OriginalPatchRemovalTarget>) => current(next),
    assertRemaining: () => current(),
    dispose: () => { retired = true; for (const source of sources) { source.metadata.clear(); source.namespaces.clear(); }
      sources.length = 0; for (const ref of refs.values()) ref.clear(); refs.clear(); progress.clear(); },
  };
}
