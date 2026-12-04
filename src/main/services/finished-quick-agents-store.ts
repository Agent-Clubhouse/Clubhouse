/**
 * Finished quick agents (#2467), kept here rather than in renderer
 * localStorage so Annex can send the start page's "Finished, waiting on you"
 * list to a phone and a phone can dismiss from it. The rules are the shared
 * ops in shared/finished-quick-agents.ts.
 *
 * The lists were renderer-only before. Until the first window hands over what
 * it had (hydrateFinishedQuickAgents), the store isn't ready: Annex leaves the
 * lists out of the snapshot and refuses phone changes, so a phone can't
 * overwrite the migration. Ops are applied synchronously, in arrival order;
 * the file write follows.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { createSettingsStore } from './settings-store';
import { appLog } from './log-service';
import {
  MAX_FINISHED_QUICK_AGENTS,
  applyFinishedQuickAgentOp,
  sanitizeFinishedQuickAgents,
  type FinishedQuickAgentOp,
  type FinishedQuickAgents,
  type FinishedQuickAgentsChange,
} from '../../shared/finished-quick-agents';

interface StoredFinishedQuickAgents {
  version: 1;
  /** A window has handed over its localStorage lists, or found none. */
  migrated: boolean;
  projects: FinishedQuickAgents;
  /** A load dropped something the file held, so the lists are no longer known to be whole. Kept once set. */
  incomplete?: true;
}

const FILE = 'finished-quick-agents.json';

/** Whether sanitizing kept every record the saved lists hold. */
function keptWhole(version: unknown, projects: unknown): boolean {
  if (version !== 1 || !projects || typeof projects !== 'object' || Array.isArray(projects)) return false;
  const sanitized = sanitizeFinishedQuickAgents(projects);
  return Object.entries(projects).every(([id, list]) => Array.isArray(list) && sanitized[id]?.length === list.length);
}

const store = createSettingsStore<StoredFinishedQuickAgents>(
  // Spelled out: the settings audit inventory names stores by this literal.
  'finished-quick-agents.json',
  { version: 1, migrated: false, projects: {} },
  (raw) => ({
    version: 1,
    migrated: raw.migrated === true,
    projects: sanitizeFinishedQuickAgents(raw.projects),
    ...((raw.incomplete === true || !keptWhole(raw.version, raw.projects)) && { incomplete: true }),
  }),
);

/** Windows remembered for acks. A window reload is a new client; the oldest are dropped. */
const MAX_CLIENTS = 32;
const acked = new Map<string, number>();
const listeners = new Set<(change: FinishedQuickAgentsChange) => void>();

export function getFinishedQuickAgents(): FinishedQuickAgents {
  return Object.fromEntries(Object.entries(store.get().projects).map(([id, list]) => [id, [...list]]));
}

export function isFinishedQuickAgentsReady(): boolean {
  return store.get().migrated;
}

/**
 * The id of every finished quick agent, for a caller that deletes what isn't
 * among them (#4485): from the saved file as it is now, which another build
 * sharing this profile may have written since this process loaded it, and from
 * this process's copy. Undefined when the lists aren't known to be whole: a
 * load dropped records, an unreadable file was ever set aside here, or the
 * saved file can't be read and kept whole now.
 */
export async function wholeFinishedQuickAgentIds(): Promise<Set<string> | undefined> {
  await lastWrite;
  const current = store.get();
  if (!current.migrated || current.incomplete) return undefined;
  try {
    const dir = app.getPath('userData');
    if ((await fsp.readdir(dir)).some((name) => name.startsWith(`${FILE}.unreadable`))) return undefined;
    const saved = JSON.parse(await fsp.readFile(path.join(dir, FILE), 'utf-8')) as Partial<StoredFinishedQuickAgents> | null;
    if (saved?.migrated !== true || saved.incomplete || !keptWhole(saved.version, saved.projects)) return undefined;
    const lists = [sanitizeFinishedQuickAgents(saved.projects), store.get().projects];
    return new Set(lists.flatMap((projects) => Object.values(projects).flatMap((list) => list.map((record) => record.id))));
  } catch {
    // telemetry-exempt: the caller keeps what it can't check.
    return undefined;
  }
}

/** Called with every change, from any window or a phone. Returns the unsubscribe. */
export function onFinishedQuickAgentsChange(listener: (change: FinishedQuickAgentsChange) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The latest write, for tests to wait on. */
let lastWrite: Promise<void> = Promise.resolve();

function save(next: StoredFinishedQuickAgents): void {
  lastWrite = store.save(next).catch((err) => {
    appLog('core:finished-quick-agents', 'error', 'Failed to save finished quick agents', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });
}

function notify(): void {
  const change: FinishedQuickAgentsChange = { state: getFinishedQuickAgents(), acked: Object.fromEntries(acked) };
  for (const listener of listeners) {
    try {
      listener(change);
    } catch (err) {
      // telemetry-exempt: logged; the change is saved, and the other listeners still run.
      appLog('core:finished-quick-agents', 'warn', 'Finished quick agents listener failed', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

/**
 * A window starting up. The first one ever hands over the lists it kept in
 * localStorage (`legacy`), which become the stored lists; later ones get the
 * stored lists back and drop theirs.
 */
export function hydrateFinishedQuickAgents(legacy: unknown): FinishedQuickAgents {
  const current = store.get();
  if (!current.migrated) {
    save({ ...current, projects: sanitizeFinishedQuickAgents(legacy), migrated: true });
    appLog('core:finished-quick-agents', 'info', 'Moved finished quick agents from the renderer into main');
    notify();
  }
  return getFinishedQuickAgents();
}

/**
 * Apply one op. `source` is the window it came from and the op's sequence
 * there, acknowledged in the broadcast so that window can drop it from its
 * pending list. Returns whether the lists changed.
 */
export function applyFinishedQuickAgentChange(op: FinishedQuickAgentOp, source?: { clientId: string; seq: number }): boolean {
  const current = store.get();
  const next = applyFinishedQuickAgentOp(current.projects, op);
  const changed = next !== current.projects;
  if (source) {
    acked.delete(source.clientId);
    acked.set(source.clientId, source.seq);
    while (acked.size > MAX_CLIENTS) acked.delete(acked.keys().next().value as string);
  }
  if (changed) save({ ...current, projects: next });
  // A window's op is acknowledged even when it changed nothing here.
  if (changed || source) notify();
  return changed;
}

/**
 * Move one project's finished quick agents to another (#3236: a duplicate
 * project merged into the one kept). Newest first, no id twice, capped as
 * the ops cap them. Returns whether anything moved.
 */
export function moveFinishedQuickAgents(fromProjectId: string, toProjectId: string): boolean {
  const current = store.get();
  const moving = current.projects[fromProjectId];
  if (!moving?.length || fromProjectId === toProjectId) return false;
  const kept = current.projects[toProjectId] ?? [];
  const seen = new Set(kept.map((r) => r.id));
  const combined = [...kept, ...moving.filter((r) => !seen.has(r.id)).map((r) => ({ ...r, projectId: toProjectId }))]
    .sort((a, b) => b.completedAt - a.completedAt)
    .slice(0, MAX_FINISHED_QUICK_AGENTS);
  const { [fromProjectId]: _moved, ...rest } = current.projects;
  save({ ...current, projects: { ...rest, [toProjectId]: combined } });
  notify();
  return true;
}

/** For tests: resolves once the latest write has finished. */
export function flushFinishedQuickAgentsForTests(): Promise<void> {
  return lastWrite;
}

/** For tests. */
export function resetFinishedQuickAgentsForTests(): void {
  acked.clear();
  listeners.clear();
}
