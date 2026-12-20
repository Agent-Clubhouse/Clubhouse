/**
 * What the managed-agents service keeps beside the asset catalog: part
 * descriptions and fork origins (the catalog's payloads have no room for
 * them), custom templates, and app-wide managed settings. One small JSON
 * file, written atomically and one write at a time.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { peekMetadataFileForDisplay, peekMetadataFileForDisplaySync, replaceFile, type PeekedSettings, type SettingsCommitPrecondition } from '../settings-store';
import { readOnlyWorktreeFile } from '../read-only-worktree-file';
import { getBaseDirPath } from '../base-dir';
import { managedPluginSelections, supportedManagedSetupVersion, type ManagedTemplate } from '../../../shared/managed-agents-types';
import { readRestartReceipt, type ManagedRestartReceipt } from './activation-receipts';
import { readMissedPushes, type MissedPushes } from './missed-pushes';

export interface PartMeta {
  description?: string;
  forkedFrom?: string;
  updatedBy?: string;
  /** The person's copy of a built-in an app update retired: the built-in's id (D99). */
  fromRetiredBuiltin?: string;
  /** A part added from a project's repository: the repository copy's hash when it was added or last updated from it. */
  projectHash?: string;
  /** A repository copy the person chose not to take (Keep mine): its hash. A later change asks again. */
  projectKeptHash?: string;
  /** A library part a person chose for a repository part with the same content: that project and key. Changes are tracked as for a project part. */
  projectLink?: { projectId: string; key: string };
}

export interface ManagedState {
  version: 1 | 2;
  parts: Record<string, PartMeta>;
  templates: Record<string, ManagedTemplate>;
  defaultHelperTemplateId?: string;
  /** Orchestrators may name a template or add and remove parts for a helper (#2899). Off unless the person turns it on. */
  helperTemplateChoice?: boolean;
  /** One-time settings migrations done for the switch away from Clubhouse Mode (D61, D63): id to when. */
  migrations?: Record<string, string>;
  /** Each retired built-in part or template and the custom copy that took its place (D99), so it is copied once. */
  retiredCopies?: Record<string, string>;
  /** A retired built-in's copy about to be made, with its name and when, so one made just before the app stopped is found again (D99). */
  retiredPending?: Record<string, { name: string; at: string }>;
  /** What a template push did not leave on an agent, to offer again (#4434). */
  unapplied?: MissedPushes;
  /** Latest bounded lifecycle history: ids/revisions and outcomes only, never provider content or errors. */
  restarts?: ManagedRestartReceipt[];
}

const EMPTY: ManagedState = { version: 1, parts: {}, templates: {} };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function managedStateDir(): string {
  return path.join(getBaseDirPath(), 'managed-agents');
}

export interface ManagedStateStore {
  read(): Promise<ManagedState>;
  /** Strict bounded template metadata source; no normalization of damaged templates to empty. */
  readForDisplay?(): Promise<Pick<ManagedState, 'templates'>>;
  peekForDisplay?(): Pick<ManagedState, 'templates'>;
  update<T>(fn: (state: ManagedState) => T | Promise<T>, precondition?: SettingsCommitPrecondition): Promise<T>;
}

function migrateTemplates(raw: unknown): Record<string, ManagedTemplate> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new Error('Managed templates are unreadable.');
  return Object.fromEntries(Object.entries(raw).map(([id, template]) => {
    if (!isRecord(template) || !isRecord(template.setup)) throw new Error('Managed templates are unreadable.');
    if (!supportedManagedSetupVersion(template.setup.version)) throw new Error('Managed template setup version is unsupported.');
    const plugins = managedPluginSelections(template.setup.plugins);
    return [id, { ...template, setup: { ...template.setup, plugins } } as unknown as ManagedTemplate];
  }));
}

function displayTemplates(parsed: PeekedSettings): Pick<ManagedState, 'templates'> {
  if (parsed === 'missing') return { templates: {} };
  if (parsed === 'unreadable' || (parsed.version !== 1 && parsed.version !== 2) || parsed.templates !== undefined && !isRecord(parsed.templates)) {
    throw new Error('Managed template metadata is unavailable.');
  }
  // Display admits one selected metadata row in service; unrelated malformed setups must stay isolated.
  return { templates: (parsed.templates ?? {}) as Record<string, ManagedTemplate> };
}

export function createManagedStateStore(dir: string = managedStateDir()): ManagedStateStore {
  const file = path.join(dir, 'state.json');
  let queue: Promise<unknown> = Promise.resolve();

  async function load(): Promise<ManagedState> {
    let raw: string;
    try {
      raw = await fsp.readFile(file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(EMPTY);
      throw err;
    }
    let parsed: Partial<ManagedState>;
    try { parsed = JSON.parse(raw) as Partial<ManagedState>; } catch {
      throw new Error('Managed state is unreadable. Check local storage before retrying; no stored content was returned.');
    }
    if ((parsed.version !== 1 && parsed.version !== 2)) throw new Error('managed state version not supported');
    return {
      version: parsed.version,
      parts: parsed.parts && typeof parsed.parts === 'object' ? parsed.parts : {},
      templates: migrateTemplates(parsed.templates),
      ...(typeof parsed.defaultHelperTemplateId === 'string' ? { defaultHelperTemplateId: parsed.defaultHelperTemplateId } : {}),
      ...(parsed.helperTemplateChoice === true ? { helperTemplateChoice: true } : {}),
      ...(parsed.migrations && typeof parsed.migrations === 'object' && !Array.isArray(parsed.migrations)
        ? { migrations: Object.fromEntries(Object.entries(parsed.migrations).filter((e): e is [string, string] => typeof e[1] === 'string')) }
        : {}),
      ...(isRecord(parsed.retiredCopies)
        ? { retiredCopies: Object.fromEntries(Object.entries(parsed.retiredCopies).filter((e): e is [string, string] => typeof e[1] === 'string')) }
        : {}),
      ...(isRecord(parsed.retiredPending)
        ? { retiredPending: Object.fromEntries(Object.entries(parsed.retiredPending).filter((e): e is [string, { name: string; at: string }] => isRecord(e[1]) && typeof e[1].name === 'string' && typeof e[1].at === 'string')) }
        : {}),
      ...(Object.keys(readMissedPushes(parsed.unapplied)).length > 0 ? { unapplied: readMissedPushes(parsed.unapplied) } : {}),
      ...(Array.isArray(parsed.restarts)
        ? { restarts: parsed.restarts.slice(-100).map(readRestartReceipt).filter((r): r is ManagedRestartReceipt => r !== null) }
        : {}),
    };
  }

  async function save(state: ManagedState, precondition?: SettingsCommitPrecondition): Promise<void> {
    if (Object.values(state.templates).some(t => t.setup.plugins?.length)) state.version = 2;
    if (precondition) { await precondition.prepare(); precondition.check(); }
    await fsp.mkdir(dir, { recursive: true });
    if (precondition) { await replaceFile(file, JSON.stringify(state, null, 2), undefined, precondition); return; }
    const tmp = `${file}.${randomUUID()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
    await fsp.rename(tmp, file);
  }

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch((): undefined => undefined);
    return run;
  }

  return {
    read: () => serial(load),
    readForDisplay: () => serial(async () => displayTemplates(await peekMetadataFileForDisplay(file, 512 * 1024))),
    peekForDisplay: () => displayTemplates(peekMetadataFileForDisplaySync(file, 512 * 1024)),
    update: <T>(fn: (state: ManagedState) => T | Promise<T>, precondition?: SettingsCommitPrecondition) => serial(async () => {
      const state = await load();
      precondition?.check();
      const result = await fn(state);
      await save(state, precondition);
      return result;
    }),
  };
}

/** Strict inspection only: malformed history is unavailable, never evidence of no prior restart. */
export async function readRestartReceiptForDisplay(agentId: string, dir: string = managedStateDir()): Promise<ManagedRestartReceipt | null> {
  const source = await readOnlyWorktreeFile(dir, 'state.json', 512 * 1024, { strictMissing: true });
  if (source.state === 'missing') return null;
  if (source.state !== 'ok') throw new Error('Restart history unavailable.');
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source.bytes)); }
  catch { throw new Error('Restart history unavailable.'); } // telemetry-exempt: caller shows uncertainty, never source content
  if (!isRecord(parsed) || (parsed.version !== 1 && parsed.version !== 2) || parsed.restarts !== undefined && (!Array.isArray(parsed.restarts) || parsed.restarts.length > 100)) throw new Error('Restart history unavailable.');
  const receipts = (parsed.restarts ?? []) as unknown[];
  const checked = receipts.map(readRestartReceipt);
  if (checked.some(receipt => receipt === null)) throw new Error('Restart history unavailable.');
  const mine = checked.filter((receipt): receipt is ManagedRestartReceipt => receipt !== null && receipt.agentId === agentId);
  return mine[mine.length - 1] ?? null;
}
