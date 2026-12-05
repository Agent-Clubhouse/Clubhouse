import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { readHandoffMetadata } from './handoff-metadata-read';
import { inspectHandoffRecords } from './handoff-store';
import { inspectHandoffCancellations } from './handoff-command-store';
import { inspectHandoffTransferBounds } from './handoff-transfer-settings';
import { inspectHandoffSecretExceptionCount } from './handoff-secret-settings';

const w = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => w.dir } }));
beforeEach(() => { w.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-handoff-read-')); });
afterEach(() => { removeTestTempDirSync(w.dir); });

describe('passive handoff metadata', () => {
  it('reads defaults without creating settings or starting recovery', () => {
    expect(inspectHandoffRecords()).toEqual([]); expect(inspectHandoffCancellations()).toEqual([]);
    expect(inspectHandoffSecretExceptionCount('p')).toBe(0);
    expect(inspectHandoffTransferBounds('p')).toMatchObject({ maxFiles: 10000 });
    expect(fs.readdirSync(w.dir)).toEqual([]);
  });
  it.each(['handoffs.json', 'handoff-commands.json', 'handoff-secret-settings.json', 'handoff-transfer-settings.json'] as const)('leaves corrupt %s and stale temp files unchanged', file => {
    const primary = path.join(w.dir, file), temp = `${primary}.tmp-999999-100`;
    fs.writeFileSync(primary, '{broken'); fs.writeFileSync(temp, 'retained'); fs.utimesSync(temp, 1, 1);
    const before = fs.readdirSync(w.dir).sort();
    const inspect = file === 'handoffs.json' ? inspectHandoffRecords : file === 'handoff-commands.json' ? inspectHandoffCancellations
      : file === 'handoff-secret-settings.json' ? () => inspectHandoffSecretExceptionCount('p') : () => inspectHandoffTransferBounds('p');
    expect(inspect).toThrow();
    expect(fs.readdirSync(w.dir).sort()).toEqual(before); expect(fs.readFileSync(primary, 'utf8')).toBe('{broken'); expect(fs.readFileSync(temp, 'utf8')).toBe('retained');
  });
  it('refuses oversized and symlinked metadata before decoding', () => {
    const target = path.join(w.dir, 'actual.json'); fs.writeFileSync(target, '{"schemaVersion":1,"records":[]}');
    fs.symlinkSync(target, path.join(w.dir, 'handoffs.json'));
    expect(inspectHandoffRecords).toThrow();
    fs.unlinkSync(path.join(w.dir, 'handoffs.json')); fs.copyFileSync(target, path.join(w.dir, 'handoffs.json'));
    expect(() => readHandoffMetadata('handoffs.json', 2)).toThrow();
    expect(fs.readFileSync(target, 'utf8')).toBe('{"schemaVersion":1,"records":[]}');
  });
});
