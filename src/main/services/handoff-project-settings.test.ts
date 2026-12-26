import { describe, expect, it } from 'vitest';
import { deferredVoid } from '../../../test/deferred';
import {
  CommittedProjectSettings,
  isProjectId,
  parseProjectSettings,
  type ProjectSettingsFile,
  settingsOfProject,
} from './handoff-project-settings';
import type { SettingsCommitPrecondition } from './settings-store';

describe('isProjectId', () => {
  it('accepts 1 to 128 characters, excluding the reserved object keys', () => {
    expect(isProjectId('a')).toBe(true);
    expect(isProjectId('x'.repeat(128))).toBe(true);
    expect(isProjectId('toString')).toBe(true);
    for (const id of ['', 'x'.repeat(129), '__proto__', 'constructor', 'prototype']) {
      expect(isProjectId(id), id).toBe(false);
    }
  });
});

describe('parseProjectSettings', () => {
  const invalid = 'Invalid handoff file';
  // An array must be rejected even if it has all the file's required fields.
  const arrayWithFields = Object.assign([], { v: 1, projects: {} });

  it.each([
    null, 1, 'bad', arrayWithFields, {},
    { v: 2, projects: {} },
    { v: '1', projects: {} },
    { v: 1, projects: {}, extra: true },
    { v: 1, projects: null },
    { v: 1, projects: 'bad' },
    { v: 1, projects: [] },
  ].map((raw) => ({ raw })))('rejects malformed data $raw before checking entries', ({ raw }) => {
    expect(() => parseProjectSettings(raw, invalid, () => { throw new Error('unexpected entry'); }))
      .toThrow(invalid);
  });

  it('checks every project up to 1,000 and rejects larger files', () => {
    const entries = Array.from({ length: 1_000 }, (_, i) => ['p' + i, i] as const);
    const projects = Object.fromEntries(entries);
    const seen: Array<[string, number]> = [];
    parseProjectSettings<number>({ v: 1, projects }, invalid, (id, value) => seen.push([id, value]));
    expect(seen).toEqual(entries);
    projects.overflow = 1;
    expect(() => parseProjectSettings({ v: 1, projects }, invalid, () => {})).toThrow(invalid);
  });

  it('propagates a rejected entry and isolates accepted settings from the input', () => {
    const raw = { v: 1, projects: { a: { limit: 1 }, b: { limit: 2 } } };
    const error = new Error('bad project');
    expect(() => parseProjectSettings(raw, invalid, (id) => {
      if (id === 'b') throw error;
    })).toThrow(error);
    const copy = parseProjectSettings<{ limit: number }>(raw, invalid, () => {});
    expect(copy).toStrictEqual(raw);
    copy.projects.a.limit = 9;
    expect(raw.projects.a.limit).toBe(1);
  });
});

describe('settingsOfProject', () => {
  it('reads only own settings, including false values', () => {
    const file: ProjectSettingsFile<boolean> = { v: 1, projects: { hasOwnProperty: false } };
    expect(settingsOfProject(file, 'hasOwnProperty')).toBe(false);
    expect(settingsOfProject(file, 'toString')).toBeUndefined();
    expect(settingsOfProject(file, 'constructor')).toBeUndefined();
  });
});

type Settings = { limit: number };
type File = ProjectSettingsFile<Settings>;

function fixture(save: (value: File, precondition?: SettingsCommitPrecondition) => Promise<void> = async () => {}) {
  let reads = 0;
  const initial: File = { v: 1, projects: { a: { limit: 1 } } };
  const disk = {
    read(): File {
      reads++;
      return initial;
    },
    save,
  };
  const store = new CommittedProjectSettings(disk, (raw) =>
    parseProjectSettings<Settings>(raw, 'bad file', (_id, settings) => {
      if (settings.limit < 0) throw new Error('bad limit');
    }));
  return { store, initial, reads: () => reads };
}

describe('CommittedProjectSettings', () => {
  it('reads lazily once and gives callers independent settings', () => {
    const { store, initial, reads } = fixture();
    expect(reads()).toBe(0);
    store.get('a').limit = 100;
    expect(store.get('a')).toEqual({ limit: 1 });
    initial.projects.a.limit = 200;
    expect(store.get('a')).toEqual({ limit: 1 });
    expect(store.get('missing')).toBeUndefined();
    expect(reads()).toBe(1);
  });

  it('saves and commits the parsed copy, detached from the update result', async () => {
    let saved: File;
    const { store } = fixture(async (file) => { saved = file; });
    const proposed = { limit: 2 };
    await store.set('a', () => proposed);
    proposed.limit = 99;
    expect(saved.projects.a).toEqual({ limit: 2 });
    expect(store.get('a')).toEqual({ limit: 2 });
  });

  it('queues overlapping updates and publishes only after the guarded save resolves', async () => {
    const started = deferredVoid();
    const release = deferredVoid();
    const writes: File[] = [];
    const guard = { prepare: async () => {}, check: () => {} };
    let received: SettingsCommitPrecondition;
    const { store } = fixture(async (file, precondition) => {
      writes.push(file);
      if (writes.length === 1) {
        received = precondition;
        started.resolve();
        await release.promise;
      }
    });

    const first = store.set('a', () => ({ limit: 2 }), guard);
    let secondStarted = false;
    const second = store.set('b', async () => {
      secondStarted = true;
      return { limit: store.get('a').limit + 1 };
    });
    try {
      await Promise.race([started.promise, first]);
      expect(received).toBe(guard);
      expect(store.get('a')).toEqual({ limit: 1 });
      expect(secondStarted).toBe(false);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    expect(writes).toEqual([
      { v: 1, projects: { a: { limit: 2 } } },
      { v: 1, projects: { a: { limit: 2 }, b: { limit: 3 } } },
    ]);
    expect(store.get('b')).toEqual({ limit: 3 });
  });

  it('keeps the previous commit through update, validation and save failures and allows retry', async () => {
    let attempts = 0;
    const { store } = fixture(async () => {
      if (++attempts === 1) throw new Error('disk full');
    });
    await expect(store.set('a', () => { throw new Error('update failed'); })).rejects.toThrow('update failed');
    expect(store.get('a')).toEqual({ limit: 1 });
    await expect(store.set('a', () => ({ limit: -1 }))).rejects.toThrow('bad limit');
    expect(store.get('a')).toEqual({ limit: 1 });
    expect(attempts).toBe(0);
    await expect(store.set('a', () => ({ limit: 2 }))).rejects.toThrow('disk full');
    expect(store.get('a')).toEqual({ limit: 1 });
    await store.set('a', () => ({ limit: 3 }));
    expect(store.get('a')).toEqual({ limit: 3 });
  });
});
