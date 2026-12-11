import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { appLog } from './log-service';
import { removeSavedDispatcherLead } from './retired-dispatcher-lead';

describe('removeSavedDispatcherLead (#5646)', () => {
  let dir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-lead-'));
  });
  afterEach(() => {
    removeTestTempDirSync(dir);
  });

  const lead = JSON.stringify({ record: { v: 1, lead: 'abc', rev: 3, changedAt: '2026-12-01T00:00:00.000Z', by: 'abc' }, heard: {} });
  const others = ['settings.json', 'dispatcher.json', 'pairing-bindings.json', 'annex-peers.json', 'dispatcher-lead-notes.txt'];

  it('removes both Lead files and the copies beside them, and logs once', async () => {
    const stale = [
      'dispatcher-lead.json', 'dispatcher-lead.json.unreadable', 'dispatcher-lead.json.unreadable.3', '.dispatcher-lead.json.tmp-4242-7',
      'dispatcher-lead-outbox.json', 'dispatcher-lead-outbox.json.unreadable.1', 'dispatcher-lead-outbox.json.tmp-12-1',
    ];
    for (const name of [...stale, ...others]) fs.writeFileSync(path.join(dir, name), lead);

    expect((await removeSavedDispatcherLead(dir)).sort()).toEqual([...stale].sort());
    expect(fs.readdirSync(dir).sort()).toEqual([...others].sort());
    expect(appLog).toHaveBeenCalledTimes(1);
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'info', expect.stringContaining('Lead'), expect.anything());
  });

  it('removes unreadable, malformed and empty files without reading them', async () => {
    fs.writeFileSync(path.join(dir, 'dispatcher-lead.json'), '{"record": [not json');
    fs.writeFileSync(path.join(dir, 'dispatcher-lead-outbox.json'), '');
    fs.writeFileSync(path.join(dir, 'dispatcher-lead.json.unreadable'), Buffer.from([0xff, 0xfe, 0x00]));
    if (process.platform !== 'win32') fs.chmodSync(path.join(dir, 'dispatcher-lead.json'), 0o000);

    expect((await removeSavedDispatcherLead(dir)).sort()).toEqual(['dispatcher-lead-outbox.json', 'dispatcher-lead.json', 'dispatcher-lead.json.unreadable']);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('is idempotent: a second run finds nothing and logs nothing', async () => {
    fs.writeFileSync(path.join(dir, 'dispatcher-lead.json'), lead);
    expect(await removeSavedDispatcherLead(dir)).toEqual(['dispatcher-lead.json']);
    vi.clearAllMocks();
    expect(await removeSavedDispatcherLead(dir)).toEqual([]);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('leaves look-alike names alone, since the app did not write them', async () => {
    const lookAlikes = [
      'dispatcher-lead.json.bak', 'dispatcher-lead.json~', 'dispatcher-lead.json.unreadable.0', 'dispatcher-lead.json.unreadable.x',
      '.dispatcher-lead.json.tmp-', '.dispatcher-lead.json.tmp-0-1', 'dispatcher-lead-outbox.json.old', 'my-dispatcher-lead.json',
      'Dispatcher-Lead.json', 'dispatcher-leadXjson', 'dispatcher-lead-outboxXjson',
    ];
    for (const name of lookAlikes) fs.writeFileSync(path.join(dir, name), '{}');
    expect(await removeSavedDispatcherLead(dir)).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual([...lookAlikes].sort());
    expect(appLog).not.toHaveBeenCalled();
  });

  it('skips a folder with a matching name and still removes the rest', async () => {
    fs.mkdirSync(path.join(dir, 'dispatcher-lead.json.unreadable'));
    fs.writeFileSync(path.join(dir, 'dispatcher-lead.json'), lead);
    expect(await removeSavedDispatcherLead(dir)).toEqual(['dispatcher-lead.json']);
    expect(fs.existsSync(path.join(dir, 'dispatcher-lead.json.unreadable'))).toBe(true);
  });

  it('logs a warning, never throws, when the folder cannot be read', async () => {
    expect(await removeSavedDispatcherLead(path.join(dir, 'missing'))).toEqual([]);
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'warn', expect.any(String), expect.anything());
  });
});
