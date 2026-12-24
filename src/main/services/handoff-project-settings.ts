import { serialQueue } from '../util/serial-queue';
import type { SettingsCommitPrecondition } from './settings-store';

/** A handoff settings file: what the person chose for each project. */
export interface ProjectSettingsFile<T> { v: 1; projects: Record<string, T> }

/** The guarded disk (replica-store) such a file is kept on. */
interface ProjectSettingsDisk<T> {
  read(): ProjectSettingsFile<T>;
  save(value: ProjectSettingsFile<T>, precondition?: SettingsCommitPrecondition): Promise<void>;
}

export function isProjectId(id: string): boolean {
  return !!id && id.length <= 128 && !['__proto__', 'constructor', 'prototype'].includes(id);
}

/** A copy of the file once its shape is right and `check` has accepted every project's settings; otherwise throws, with `invalid` for the shape. */
export function parseProjectSettings<T>(raw: unknown, invalid: string, check: (id: string, settings: T) => void): ProjectSettingsFile<T> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(invalid);
  const value = raw as ProjectSettingsFile<T>;
  if (value.v !== 1 || Object.keys(value).some((key) => !['v', 'projects'].includes(key)) || !value.projects
    || typeof value.projects !== 'object' || Array.isArray(value.projects) || Object.keys(value.projects).length > 1000) throw new Error(invalid);
  for (const [id, settings] of Object.entries(value.projects)) check(id, settings);
  return structuredClone(value);
}

export function settingsOfProject<T>({ projects }: ProjectSettingsFile<T>, id: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(projects, id) ? projects[id] : undefined;
}

/** Committed-only reads: a save that failed never takes effect. */
export class CommittedProjectSettings<T> {
  private committed?: ProjectSettingsFile<T>;
  private readonly lock = serialQueue();
  constructor(
    private readonly disk: ProjectSettingsDisk<T>,
    private readonly parse: (raw: unknown) => ProjectSettingsFile<T>,
  ) {}
  private read(): ProjectSettingsFile<T> {
    return this.committed ??= this.parse(this.disk.read());
  }
  get(id: string): T | undefined {
    return structuredClone(settingsOfProject(this.read(), id));
  }
  set(id: string, update: () => T | Promise<T>, precondition?: SettingsCommitPrecondition): Promise<void> {
    return this.lock(async () => {
      const next = structuredClone(this.read());
      next.projects[id] = await update();
      const checked = this.parse(next);
      await this.disk.save(checked, precondition);
      this.committed = checked;
    });
  }
}
