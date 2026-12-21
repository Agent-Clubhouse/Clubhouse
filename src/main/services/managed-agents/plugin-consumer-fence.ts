import * as path from 'node:path';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import type { ExecutionFence } from './execution-plan';
import { readTemplatePrimary } from '../managed-template-files';
import { getBaseDirPath } from '../base-dir';
import { assetCatalogDir } from '../asset-catalog/store';
import { managedStateDir } from './state-store';
import { ManagedError } from './service';
import { isCatalogEntry } from '../asset-catalog/structure';
import type { CatalogIndex } from '../../../shared/asset-catalog-types';

/** Native synchronous witnesses are checked again immediately before index publication. */
export async function pluginConsumerFence(projects: () => Promise<{ readable: boolean; projects: Array<{ path: string }> }>): Promise<ExecutionFence> {
  const registry = readTemplatePrimary(path.join(getBaseDirPath(), 'projects.json'), true);
  const registered = await projects();
  if (!registered.readable) throw new ManagedError('failed', 'Plugin consumer registry is unavailable.');
  const records = [registry, readTemplatePrimary(path.join(managedStateDir(), 'state.json'), true),
    readTemplatePrimary(path.join(assetCatalogDir(), 'catalog.json'), true)];
  const catalog = records[records.length - 1].value as CatalogIndex | null;
  if (catalog && (typeof catalog !== 'object' || Array.isArray(catalog) || ![2, 3].includes(catalog.version)
    || !catalog.assets || typeof catalog.assets !== 'object' || Array.isArray(catalog.assets)
    || !Object.entries(catalog.assets).every(([id, entry]) => isCatalogEntry(id, entry)))) throw new ManagedError('failed', 'Plugin catalog evidence is invalid.');
  const policyRecords: typeof records = [registry];
  const { app } = await import('electron');
  for (const filename of ['free-agent-settings.json', 'chat-runtime-settings.json', 'experimental-settings.json', 'orchestrator-settings.json', 'agent-grants.json']) {
    const primary = readTemplatePrimary(path.join(app.getPath('userData'), filename), true);
    const backup = readTemplatePrimary(path.join(app.getPath('userData'), `${filename}.bak`), true);
    records.push(primary, backup); policyRecords.push(primary, backup);
  }
  const fs = await import('node:fs');
  const revisions: Array<() => void> = [];
  const signature = (stat: import('node:fs').BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  const captureRevision = (assetId: string, revision: number) => {
    const parents = [path.join(assetCatalogDir(), 'revisions'), path.join(assetCatalogDir(), 'revisions', assetId)];
    const directories = parents.map(directory => {
      const stat = fs.lstatSync(directory, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ManagedError('failed', 'Plugin revision evidence is unavailable.');
      return { directory, identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':') };
    });
    const file = path.join(parents[1], `${revision}.json`);
    const read = () => {
      for (const parent of directories) {
        const stat = fs.lstatSync(parent.directory, { bigint: true });
        if (!stat.isDirectory() || stat.isSymbolicLink() || [stat.dev, stat.ino, stat.birthtimeNs].join(':') !== parent.identity) throw new ManagedError('stale');
      }
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const before = fs.fstatSync(fd, { bigint: true });
        if (!before.isFile() || before.nlink !== 1n || before.size > 128n * 1024n * 1024n) throw new ManagedError('failed', 'Plugin revision evidence exceeds the host read limit.');
        // Plan readers verify canonical payload hashes between these exact identity witnesses.
        // Rechecking nanosecond ctime/mtime and identity keeps the native fence bounded without re-reading bundle bodies.
        const named = fs.lstatSync(file, { bigint: true });
        if (named.isSymbolicLink() || signature(before) !== signature(named) || signature(before) !== signature(fs.fstatSync(fd, { bigint: true }))) throw new ManagedError('stale');
        return signature(before);
      } finally { fs.closeSync(fd); }
    };
    const original = read();
    return () => { if (read() !== original) throw new ManagedError('stale'); };
  };
  for (const project of registered.projects) {
    records.push(readTemplatePrimary(path.join(project.path, '.clubhouse', 'agents.json'), true));
    const settings = readTemplatePrimary(path.join(project.path, '.clubhouse', 'settings.json'), true);
    records.push(settings); policyRecords.push(settings);
  }
  // Immutable payloads are verified as well as the mutable index: an illicit disk edit must invalidate consent.
  for (const entry of Object.values(catalog?.assets ?? {})) {
    if (entry.deletedAt) continue;
    for (const revision of entry.revisions) {
      if (revisions.length >= 20000) throw new ManagedError('failed', 'Plugin review inventory exceeds the host read limit.');
      revisions.push(captureRevision(entry.id, revision.revision));
    }
  }
  const check = () => {
    try { for (const record of records) record.current(); for (const revision of revisions) revision(); }
    catch { // telemetry-exempt: changed private evidence becomes a safe stale refusal
      throw new ManagedError('stale', 'Shared plugin evidence changed. Preview again.');
    }
  };
  check();
  return Object.assign(check, { executionGeneration: canonicalHash(policyRecords.map(record => record.value)) });
}
