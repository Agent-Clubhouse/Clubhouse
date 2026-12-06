/**
 * Editable starter example briefs for Scribe (#4755, docs/scribe.md §5.1).
 *
 * Ships four starter examples (editable, duplicatable, and resettable) without
 * imposing fixed scribe types. Persisted atomically in `<baseDir>/scribe/example-briefs.json`
 * with automatic secret scrubbing and path-containment checks.
 */

import { randomBytes } from 'crypto';
import * as fsp from 'fs/promises';
import { appLog } from '../log-service';
import { replaceFile } from '../settings-store';
import type { ScribeInactivityAlert } from './inactivity-alerts';
import {
  ensureContainedPrivateDir,
  getScribeExampleBriefsPath,
  getScribeRootPath,
  validateScribeId,
  verifyExistingContainedDir,
} from './scribe-paths';
import { scrubScribeText } from './scribe-scrubber';
import type { ScribeExampleBrief, ScribeWakePolicy } from './scribe-types';

const EXAMPLE_BRIEFS_VERSION = 1 as const;
const MAX_EXAMPLE_BRIEFS = 50;
const MAX_BRIEF_TITLE_CHARS = 120;
const MAX_BRIEF_BODY_CHARS = 4000;
const MAX_BRIEF_GOALS = 12;
const MAX_BRIEF_GOAL_CHARS = 300;
const MIN_DURATION_MINUTES = 5;
const MAX_DURATION_MINUTES = 7 * 24 * 60;

export const BUILTIN_EXAMPLE_BRIEFS: readonly Omit<ScribeExampleBrief, 'updatedAt'>[] = [
  {
    id: 'overnight-watch',
    title: 'Overnight / Long-Run Watch',
    brief:
      'Watch active agents and projects for stalls, repeated failures, rising message queue waits, or unaddressed blockers; record structured episodes and alert the Dispatcher on real stalls.',
    goals: [
      'Spot prolonged silence or circular retries while targets are awake',
      'Flag unanswered pending questions or permissions promptly',
      'Track rising inbox/outbox pickup latency before work stalls',
    ],
    defaultDurationMinutes: 24 * 60,
    wakePolicy: { mode: 'coalesce', coalesceSeconds: 180, maxQuietMinutes: 30, throttle: { maxRuns: 6, perMinutes: 60 } },
    inactivityAlerts: [
      { id: 'default-no-progress', kind: 'no_progress', thresholdMinutes: 30, notifyOnHostOffline: true },
      { id: 'default-waiting-input', kind: 'waiting_input', thresholdMinutes: 15, notifyOnHostOffline: false },
    ],
    builtIn: true,
  },
  {
    id: 'playbook-builder',
    title: 'Playbook Builder',
    brief:
      'Watch repeated attempts at a repeatable workflow (such as release qualification, CI triage, or migrations); record what succeeded, what failed, and which checks mattered so a stronger judge pass can distill a concise playbook.',
    goals: [
      'Record verified steps with supporting episode evidence',
      'Note failed approaches and traps to drop from the final playbook',
    ],
    defaultDurationMinutes: 24 * 60,
    wakePolicy: { mode: 'coalesce', coalesceSeconds: 120, throttle: { maxRuns: 8, perMinutes: 60 } },
    builtIn: true,
  },
  {
    id: 'friction-drift',
    title: 'Friction & Drift Detector',
    brief:
      'Watch local and remote agents for circular retries, fixation on invented rules or flaky test gates, repeated small blocks, or pending questions sitting unanswered.',
    goals: [
      'Separate confirmed recurring causes (n >= 2) from single hypotheses',
      'Highlight instruction or skill gaps backed by observed episodes',
    ],
    defaultDurationMinutes: 4 * 60,
    wakePolicy: { mode: 'coalesce', coalesceSeconds: 120, throttle: { maxRuns: 8, perMinutes: 60 } },
    builtIn: true,
  },
  {
    id: 'retro-model-mix',
    title: 'Retrospective & Model-Mix Watch',
    brief:
      'Watch a multi-agent wave across providers and models; capture outcome quality, retry counts, and host-stamped model/effort/context patterns for a post-wave retrospective and Auto level review.',
    goals: [
      'Track complete denominators (total attempts/turns vs failures/stalls)',
      'Record host-stamped provider, model, effort, and context window patterns only',
    ],
    defaultDurationMinutes: 4 * 60,
    wakePolicy: { mode: 'coalesce', coalesceSeconds: 180, throttle: { maxRuns: 6, perMinutes: 60 } },
    builtIn: true,
  },
];

interface ExampleBriefsFile {
  version: typeof EXAMPLE_BRIEFS_VERSION;
  briefs: ScribeExampleBrief[];
  deletedBuiltInIds?: string[];
}

export interface CreateExampleBriefInput {
  id?: string;
  title: string;
  brief: string;
  goals?: string[];
  defaultDurationMinutes?: number;
  wakePolicy?: ScribeWakePolicy;
  inactivityAlerts?: ScribeInactivityAlert[];
}

export interface UpdateExampleBriefPatch {
  title?: string;
  brief?: string;
  goals?: string[];
  defaultDurationMinutes?: number;
  wakePolicy?: ScribeWakePolicy;
  inactivityAlerts?: ScribeInactivityAlert[];
}

export interface ScribeExampleBriefStoreOptions {
  baseDir?: string;
  now?: () => number;
}

function cloneBrief(b: ScribeExampleBrief): ScribeExampleBrief {
  return {
    ...b,
    ...(b.goals ? { goals: [...b.goals] } : {}),
    wakePolicy: {
      ...b.wakePolicy,
      ...(b.wakePolicy.throttle ? { throttle: { ...b.wakePolicy.throttle } } : {}),
    },
    ...(b.inactivityAlerts
      ? {
          inactivityAlerts: b.inactivityAlerts.map((a) => ({
            ...a,
            ...(a.targets ? { targets: a.targets.map((t) => ({ ...t })) } : {}),
          })),
        }
      : {}),
  };
}

function clampDuration(minutes: number | undefined, fallback = 240): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return fallback;
  return Math.min(MAX_DURATION_MINUTES, Math.max(MIN_DURATION_MINUTES, Math.round(minutes)));
}

function normalizeWakePolicy(policy: ScribeWakePolicy | undefined): ScribeWakePolicy {
  const mode = policy?.mode === 'interval' ? 'interval' : 'coalesce';
  const out: ScribeWakePolicy = { mode };
  if (typeof policy?.coalesceSeconds === 'number' && Number.isFinite(policy.coalesceSeconds)) {
    out.coalesceSeconds = Math.min(600, Math.max(10, Math.round(policy.coalesceSeconds)));
  } else if (mode === 'coalesce') {
    out.coalesceSeconds = 120;
  }
  if (typeof policy?.maxQuietMinutes === 'number' && Number.isFinite(policy.maxQuietMinutes) && policy.maxQuietMinutes >= 1) {
    out.maxQuietMinutes = Math.min(24 * 60, Math.round(policy.maxQuietMinutes));
  }
  if (
    policy?.throttle
    && typeof policy.throttle.maxRuns === 'number'
    && Number.isFinite(policy.throttle.maxRuns)
    && policy.throttle.maxRuns >= 1
    && typeof policy.throttle.perMinutes === 'number'
    && Number.isFinite(policy.throttle.perMinutes)
    && policy.throttle.perMinutes >= 1
  ) {
    out.throttle = {
      maxRuns: Math.min(60, Math.floor(policy.throttle.maxRuns)),
      perMinutes: Math.min(7 * 24 * 60, Math.floor(policy.throttle.perMinutes)),
    };
  }
  return out;
}

function sanitizeGoals(goals: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(goals)) return undefined;
  const cleaned = goals
    .slice(0, MAX_BRIEF_GOALS)
    .map((g) => (typeof g === 'string' ? scrubScribeText(g, { maxChars: MAX_BRIEF_GOAL_CHARS, mode: 'prose' }).text.trim() : ''))
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

function defaultBuiltInMap(now: number): Map<string, ScribeExampleBrief> {
  const map = new Map<string, ScribeExampleBrief>();
  for (const b of BUILTIN_EXAMPLE_BRIEFS) {
    map.set(b.id, cloneBrief({ ...b, updatedAt: now }));
  }
  return map;
}

export class ScribeExampleBriefStore {
  private readonly baseDirOverride?: string;
  private readonly now: () => number;
  private briefs = new Map<string, ScribeExampleBrief>();
  private deletedBuiltInIds = new Set<string>();
  private loadError: string | null = null;
  private backupPath: string | null = null;
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ScribeExampleBriefStoreOptions = {}) {
    this.baseDirOverride = options.baseDir;
    this.now = options.now ?? (() => Date.now());
  }

  getLoadError(): { error: string; backupPath: string | null } | null {
    return this.loadError ? { error: this.loadError, backupPath: this.backupPath } : null;
  }

  private assertWritable(): void {
    if (!this.loadError) return;
    const backupNote = this.backupPath ? `; a backup was saved to ${this.backupPath}` : '';
    throw new Error(
      `Refusing to save example briefs because example-briefs.json is unreadable (${this.loadError}${backupNote}). Repair or remove the unreadable file before saving.`,
    );
  }

  private async backupUnreadableFile(filePath: string, now: number): Promise<string | null> {
    const backupPath = `${filePath}.corrupt-${now}.bak`;
    try {
      await fsp.copyFile(filePath, backupPath);
      await fsp.chmod(backupPath, 0o600).catch(() => {
        // telemetry-exempt: best-effort permission tightening on backup file
      });
      return backupPath;
    } catch {
      // telemetry-exempt: best-effort backup of unreadable briefs file
      return null;
    }
  }

  private getRootPath(): string {
    return getScribeRootPath(this.baseDirOverride);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch((): void => undefined);
    return run;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const now = this.now();
    this.briefs = defaultBuiltInMap(now);
    this.deletedBuiltInIds.clear();
    this.loadError = null;
    this.backupPath = null;

    const root = this.getRootPath();
    const verifiedRoot = await verifyExistingContainedDir(root, root).catch((): null => null);
    if (!verifiedRoot) {
      this.loaded = true;
      return;
    }

    const filePath = getScribeExampleBriefsPath(root);
    let stat: Awaited<ReturnType<typeof fsp.lstat>>;
    try {
      stat = await fsp.lstat(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        this.loaded = true;
        return;
      }
      // telemetry-exempt: logged and persisted as fail-closed loadError
      const msg = err instanceof Error ? err.message : String(err);
      this.loadError = msg;
      appLog('core:scribe', 'warn', 'Could not stat example-briefs.json; failing closed for writes', {
        meta: { error: msg },
      });
      this.loaded = true;
      return;
    }

    if (!stat.isFile() || stat.isSymbolicLink()) {
      this.loadError = 'example-briefs.json is not a regular file';
      appLog('core:scribe', 'warn', 'Refusing non-regular example-briefs.json; failing closed for writes', {
        meta: { filePath },
      });
      this.loaded = true;
      return;
    }

    try {
      const rawText = await fsp.readFile(filePath, 'utf8');
      const parsed = JSON.parse(rawText) as Partial<ExampleBriefsFile>;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.briefs)) {
        throw new Error('Expected JSON object with a briefs array.');
      }

      const builtInIds = new Set(BUILTIN_EXAMPLE_BRIEFS.map((b) => b.id));
      if (Array.isArray(parsed.deletedBuiltInIds)) {
        for (const deletedId of parsed.deletedBuiltInIds) {
          if (typeof deletedId === 'string' && builtInIds.has(deletedId)) {
            this.deletedBuiltInIds.add(deletedId);
            this.briefs.delete(deletedId);
          }
        }
      }

      for (const raw of parsed.briefs) {
        if (this.briefs.size >= MAX_EXAMPLE_BRIEFS && !builtInIds.has(raw?.id)) break;
        if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || typeof raw.title !== 'string' || typeof raw.brief !== 'string') {
          continue;
        }
        let safeId: string;
        try {
          safeId = validateScribeId(raw.id, 'briefId');
        } catch {
          // telemetry-exempt: skip invalid persisted example brief id
          continue;
        }
        const title = scrubScribeText(raw.title, { maxChars: MAX_BRIEF_TITLE_CHARS, mode: 'prose' }).text.trim();
        const brief = scrubScribeText(raw.brief, { maxChars: MAX_BRIEF_BODY_CHARS, mode: 'prose' }).text.trim();
        if (!title || !brief) continue;
        this.deletedBuiltInIds.delete(safeId);
        this.briefs.set(safeId, {
          id: safeId,
          title,
          brief,
          ...(sanitizeGoals(raw.goals) ? { goals: sanitizeGoals(raw.goals) } : {}),
          defaultDurationMinutes: clampDuration(raw.defaultDurationMinutes),
          wakePolicy: normalizeWakePolicy(raw.wakePolicy),
          ...(Array.isArray(raw.inactivityAlerts) ? { inactivityAlerts: raw.inactivityAlerts } : {}),
          builtIn: builtInIds.has(safeId),
          updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
        });
      }
    } catch (err) {
      // telemetry-exempt: logged, backed up, and persisted as fail-closed loadError so saved user briefs are never overwritten
      const msg = err instanceof Error ? err.message : String(err);
      this.backupPath = await this.backupUnreadableFile(filePath, now);
      this.loadError = msg;
      appLog('core:scribe', 'warn', 'Unreadable example-briefs.json backed up; failing closed for writes', {
        meta: { error: msg, backupPath: this.backupPath },
      });
    }

    this.loaded = true;
  }

  private async persist(): Promise<void> {
    this.assertWritable();
    const root = this.getRootPath();
    await ensureContainedPrivateDir(root, root);
    const payload: ExampleBriefsFile = {
      version: EXAMPLE_BRIEFS_VERSION,
      briefs: [...this.briefs.values()].map(cloneBrief),
      ...(this.deletedBuiltInIds.size > 0 ? { deletedBuiltInIds: [...this.deletedBuiltInIds].sort() } : {}),
    };
    await replaceFile(getScribeExampleBriefsPath(root), JSON.stringify(payload, null, 2), 0o600);
  }

  list(): Promise<ScribeExampleBrief[]> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      return [...this.briefs.values()].map(cloneBrief);
    });
  }

  get(id: string): Promise<ScribeExampleBrief | null> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const safeId = validateScribeId(id, 'briefId');
      const found = this.briefs.get(safeId);
      return found ? cloneBrief(found) : null;
    });
  }

  create(input: CreateExampleBriefInput): Promise<ScribeExampleBrief> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      this.assertWritable();
      if (this.briefs.size >= MAX_EXAMPLE_BRIEFS) {
        throw new Error(`Maximum example brief limit (${MAX_EXAMPLE_BRIEFS}) reached.`);
      }
      const title = scrubScribeText(input.title ?? '', { maxChars: MAX_BRIEF_TITLE_CHARS, mode: 'prose' }).text.trim();
      const brief = scrubScribeText(input.brief ?? '', { maxChars: MAX_BRIEF_BODY_CHARS, mode: 'prose' }).text.trim();
      if (!title) throw new Error('Example brief title must be a non-empty string.');
      if (!brief) throw new Error('Example brief text must be a non-empty string.');

      const id = input.id
        ? validateScribeId(input.id, 'briefId')
        : `brief-${randomBytes(4).toString('hex')}`;
      if (this.briefs.has(id)) {
        throw new Error(`Example brief "${id}" already exists.`);
      }
      const goals = sanitizeGoals(input.goals);
      const record: ScribeExampleBrief = {
        id,
        title,
        brief,
        ...(goals ? { goals } : {}),
        defaultDurationMinutes: clampDuration(input.defaultDurationMinutes),
        wakePolicy: normalizeWakePolicy(input.wakePolicy),
        ...(Array.isArray(input.inactivityAlerts) ? { inactivityAlerts: input.inactivityAlerts } : {}),
        builtIn: false,
        updatedAt: this.now(),
      };
      this.briefs.set(id, record);
      await this.persist();
      return cloneBrief(record);
    });
  }

  update(id: string, patch: UpdateExampleBriefPatch): Promise<ScribeExampleBrief> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      this.assertWritable();
      const safeId = validateScribeId(id, 'briefId');
      const existing = this.briefs.get(safeId);
      if (!existing) throw new Error(`Unknown example brief: ${safeId}`);

      const title = patch.title !== undefined
        ? scrubScribeText(patch.title, { maxChars: MAX_BRIEF_TITLE_CHARS, mode: 'prose' }).text.trim()
        : existing.title;
      const brief = patch.brief !== undefined
        ? scrubScribeText(patch.brief, { maxChars: MAX_BRIEF_BODY_CHARS, mode: 'prose' }).text.trim()
        : existing.brief;
      if (!title) throw new Error('Example brief title must be a non-empty string.');
      if (!brief) throw new Error('Example brief text must be a non-empty string.');

      const goals = patch.goals !== undefined ? sanitizeGoals(patch.goals) : existing.goals;
      const updated: ScribeExampleBrief = {
        ...existing,
        title,
        brief,
        ...(goals ? { goals } : { goals: undefined }),
        defaultDurationMinutes: patch.defaultDurationMinutes !== undefined
          ? clampDuration(patch.defaultDurationMinutes, existing.defaultDurationMinutes)
          : existing.defaultDurationMinutes,
        wakePolicy: patch.wakePolicy !== undefined ? normalizeWakePolicy(patch.wakePolicy) : existing.wakePolicy,
        ...(patch.inactivityAlerts !== undefined ? { inactivityAlerts: patch.inactivityAlerts } : {}),
        updatedAt: this.now(),
      };
      if (!updated.goals) delete updated.goals;
      this.briefs.set(safeId, updated);
      await this.persist();
      return cloneBrief(updated);
    });
  }

  duplicate(sourceId: string, newTitle?: string): Promise<ScribeExampleBrief> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      this.assertWritable();
      const safeId = validateScribeId(sourceId, 'briefId');
      const source = this.briefs.get(safeId);
      if (!source) throw new Error(`Unknown example brief: ${safeId}`);
      if (this.briefs.size >= MAX_EXAMPLE_BRIEFS) {
        throw new Error(`Maximum example brief limit (${MAX_EXAMPLE_BRIEFS}) reached.`);
      }
      const title = scrubScribeText(
        newTitle?.trim() || `${source.title} (Copy)`,
        { maxChars: MAX_BRIEF_TITLE_CHARS, mode: 'prose' },
      ).text.trim();
      const id = `brief-${randomBytes(4).toString('hex')}`;
      const copy: ScribeExampleBrief = cloneBrief({
        ...source,
        id,
        title,
        builtIn: false,
        updatedAt: this.now(),
      });
      this.briefs.set(id, copy);
      await this.persist();
      return cloneBrief(copy);
    });
  }

  remove(id: string): Promise<boolean> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      this.assertWritable();
      const safeId = validateScribeId(id, 'briefId');
      const existing = this.briefs.get(safeId);
      if (!existing) return false;
      this.briefs.delete(safeId);
      if (existing.builtIn) {
        this.deletedBuiltInIds.add(safeId);
      }
      await this.persist();
      return true;
    });
  }

  resetBuiltIns(): Promise<ScribeExampleBrief[]> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      this.assertWritable();
      const now = this.now();
      this.deletedBuiltInIds.clear();
      for (const builtIn of BUILTIN_EXAMPLE_BRIEFS) {
        this.briefs.set(builtIn.id, cloneBrief({ ...builtIn, updatedAt: now }));
      }
      await this.persist();
      return [...this.briefs.values()].map(cloneBrief);
    });
  }
}

let singleton: ScribeExampleBriefStore | null = null;

export function getScribeExampleBriefStore(): ScribeExampleBriefStore {
  if (!singleton) singleton = new ScribeExampleBriefStore();
  return singleton;
}

export function _resetScribeExampleBriefStoreForTesting(): void {
  singleton = null;
}
