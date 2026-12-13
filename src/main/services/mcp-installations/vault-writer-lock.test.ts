import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { installationName, VaultDirectory } from './vault-slot-store';
import { VaultWriterLock } from './vault-writer-lock';

const id = 'first' as InstallationId;
const initialize = () => {};
let root: string;
let file: string;

it.runIf(process.platform === 'win32')('refuses directory and writer construction without verified Windows ACLs', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-windows-'));
  try {
    expect(() => new VaultDirectory(temp)).toThrow(/^vault unavailable$/);
    expect(() => new VaultWriterLock(temp, id, initialize)).toThrow(/^vault unavailable$/);
    expect(fs.readdirSync(temp)).toEqual([]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === 'win32')('vault writer ownership (requires POSIX file locks and modes)', () => {
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-lock-')));
    file = path.join(root, 'mcp-installations', 'v1', installationName(id) + '.sqlite');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['missing', 'throws', 'constructor', 'old', 'no-strict'] as const)(
    'refuses an incompatible SQLite runtime before creating a database (%s)', failure => {
      const lookup = process.getBuiltinModule;
      const warning = process.emitWarning;
      vi.spyOn(process, 'getBuiltinModule').mockImplementation(name => {
        if (name !== 'node:sqlite') return lookup(name);
        if (failure === 'missing') return undefined;
        if (failure === 'throws') throw new Error('example loader failure');
        return {
          DatabaseSync: class {
            constructor() { if (failure === 'constructor') throw new Error('example open failure'); }
            prepare() { return { get: () => ({ version: failure === 'old' ? '3.36.0' : '3.37.0', strict: 0 }) }; }
            exec() {}
            close() {}
          },
        };
      });
      expect(() => new VaultWriterLock(root, id, initialize)).toThrow(/^vault unavailable$/);
      expect(process.emitWarning).toBe(warning);
      expect(fs.existsSync(file)).toBe(false);
    },
  );

  it('filters only the SQLite experimental warning during synchronous loading', () => {
    const lookup = process.getBuiltinModule;
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    vi.spyOn(process, 'getBuiltinModule').mockImplementation(name => {
      if (name === 'node:sqlite') {
        process.emitWarning('SQLite is an experimental feature', 'ExperimentalWarning');
        process.emitWarning('Unrelated feature', 'ExperimentalWarning');
        process.emitWarning('SQLite diagnostic', 'OtherWarning');
      }
      return lookup(name);
    });
    const lock = new VaultWriterLock(root, id, initialize);
    lock.release(true);
    expect(process.emitWarning).toBe(warning);
    expect(warning).not.toHaveBeenCalledWith('SQLite is an experimental feature', 'ExperimentalWarning');
    expect(warning).toHaveBeenCalledWith('Unrelated feature', 'ExperimentalWarning');
    expect(warning).toHaveBeenCalledWith('SQLite diagnostic', 'OtherWarning');
  });

  it('retains exclusive ownership across commits and permits a different installation', () => {
    const lock = new VaultWriterLock(root, id, initialize);
    try {
      expect(lock.cleanStart).toBe(true);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      lock.transaction(db => db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'));
      expect(() => new VaultWriterLock(root, id)).toThrow('vault unavailable');
      const other = new VaultWriterLock(root, 'second' as InstallationId, initialize);
      other.release(true);
      expect(lock.current()).toBe(true);
    } finally {
      lock.release(true);
    }
    expect(lock.current()).toBe(false);
    expect(() => lock.transaction(() => {})).toThrow();
    const next = new VaultWriterLock(root, id);
    expect(next.cleanStart).toBe(true);
    next.release(true);
  });

  it('never steals a live process lock and observes the marker after process exit', () => {
    const contender = () => spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      try {
        db.exec("BEGIN EXCLUSIVE; UPDATE lease SET owner='interrupted'; COMMIT");
      } catch (error) {
        if (error.errcode !== 5) throw error;
        process.exit(5);
      }
      process.exit(0);
    `, file]);
    const lock = new VaultWriterLock(root, id, initialize);
    try {
      expect(contender().status).toBe(5);
      expect(lock.current()).toBe(true);
    } finally {
      lock.release(true);
    }
    expect(contender().status).toBe(0);
    const recovered = new VaultWriterLock(root, id);
    expect(recovered.cleanStart).toBe(false);
    recovered.release(false);
    const retry = new VaultWriterLock(root, id);
    expect(retry.cleanStart).toBe(false);
    retry.release(false);
  });

  it('fences a writer when its database path is replaced', () => {
    const lock = new VaultWriterLock(root, id, initialize);
    try {
      fs.renameSync(file, file + '-old');
      fs.writeFileSync(file, '', { mode: 0o600 });
      expect(lock.current()).toBe(false);
      expect(() => lock.read(() => true)).toThrow();
    } finally {
      lock.release(false);
    }
  });
});
