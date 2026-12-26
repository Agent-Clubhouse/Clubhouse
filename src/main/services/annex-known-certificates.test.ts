import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { replaceFileSync } from './settings-store';
import { annexEphemeralSession } from './annex-network-profile';
import {
  knownCertificate, knownCertificatesIncomplete, memoryKnownCertificatesForTests,
  recordCertificates, resetKnownCertificatesForTests,
} from './annex-known-certificates';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./annex-network-profile', () => ({ annexEphemeralSession: vi.fn(() => false) }));
vi.mock('./settings-store', async importOriginal => {
  const actual = await importOriginal<typeof import('./settings-store')>();
  return { ...actual, replaceFileSync: vi.fn(actual.replaceFileSync) };
});

const pin = (certificate: string | undefined, replace = false, fingerprint = 'AA') => ({
  fingerprint, certificate, replace,
});

describe('known Annex certificates', () => {
  let storage: ReturnType<typeof memoryKnownCertificatesForTests>;
  let directory: string | undefined;

  function useProfile() {
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-pins-')));
    vi.spyOn(app, 'getPath').mockReturnValue(directory);
    resetKnownCertificatesForTests();
    return path.join(directory, 'annex-known-certificates.json');
  }

  beforeEach(() => {
    storage = memoryKnownCertificatesForTests();
    resetKnownCertificatesForTests(storage);
  });

  afterEach(() => {
    resetKnownCertificatesForTests();
    vi.restoreAllMocks();
    if (directory) removeTestTempDirSync(directory);
    directory = undefined;
  });

  it('keeps the first pin per identity until explicitly rotated, including across restarts', () => {
    expect(knownCertificatesIncomplete()).toBe(false);
    expect(recordCertificates([pin('first'), pin('other', false, 'aa'), pin('second', false, 'BB')])).toBe(true);
    expect(knownCertificate('Aa')).toBe('first');
    expect(recordCertificates([pin('rotated', true)])).toBe(true);
    resetKnownCertificatesForTests(storage);
    expect(knownCertificate('AA')).toBe('rotated');
    expect(knownCertificate('bb')).toBe('second');
    expect(knownCertificatesIncomplete()).toBe(false);
  });

  it('does not publish any part of a batch whose write failed', () => {
    recordCertificates([pin('first')]);
    storage.fail.write = new Error('disk full');
    expect(recordCertificates([pin('new', true), pin('other', true, 'bb')])).toBe(false);
    expect(knownCertificate('aa')).toBe('first');
    expect(knownCertificate('bb')).toBeUndefined();
    expect(JSON.parse(storage.text!)).toEqual({ version: 1, certificates: { aa: 'first' } });
  });

  it('keeps corrupt bytes until backed up and persists uncertainty alongside new pins', () => {
    storage.text = '{broken';
    expect(knownCertificatesIncomplete()).toBe(true);
    storage.fail.preserve = new Error('no space');
    expect(recordCertificates([pin('new')])).toBe(false);
    expect(storage.text).toBe('{broken');
    expect(knownCertificate('aa')).toBeUndefined();
    delete storage.fail.preserve;
    expect(recordCertificates([pin('new')])).toBe(true);
    expect(storage.copies).toEqual(['{broken']);
    resetKnownCertificatesForTests(storage);
    expect(knownCertificatesIncomplete()).toBe(true);
    expect(knownCertificate('aa')).toBe('new');
  });

  it.each([
    { version: 2, certificates: {} },
    { version: 1, certificates: 'text' },
    { version: 1, certificates: [] },
    { version: 1, certificates: { aa: 'valid', BB: 'mixed' } },
    { version: 1, certificates: { aa: ['not text'] } },
    { version: 1, certificates: { aa: '' } },
    { version: 1, certificates: { aa: 'valid' }, incomplete: false },
  ])('rejects the entire invalid record %j', record => {
    storage.text = JSON.stringify(record);
    expect(knownCertificatesIncomplete()).toBe(true);
    expect(knownCertificate('aa')).toBeUndefined();
    expect(storage.copies).toEqual([]);
  });

  it('skips missing, empty and unchanged pins even when the store cannot be rewritten', () => {
    recordCertificates([pin('first')]);
    storage.fail.write = new Error('read only');
    expect(recordCertificates([pin(undefined, true), pin('', true), pin('first', true), pin('other')])).toBe(true);
    expect(knownCertificate('aa')).toBe('first');
  });

  it('retries a failed recovery write without backing up the same bytes twice, even for an empty batch', () => {
    storage.text = 'broken';
    storage.fail.write = new Error('full');
    expect(recordCertificates([])).toBe(false);
    expect(storage.copies).toEqual(['broken']);
    delete storage.fail.write;
    expect(recordCertificates([pin('new')])).toBe(true);
    expect(storage.copies).toEqual(['broken']);
    expect(JSON.parse(storage.text!)).toEqual({ version: 1, certificates: { aa: 'new' }, incomplete: true });
  });

  it('distinguishes an absent file from a path that cannot be read as a file', () => {
    const file = useProfile();
    expect(knownCertificatesIncomplete()).toBe(false);
    fs.mkdirSync(file);
    resetKnownCertificatesForTests();
    expect(knownCertificatesIncomplete()).toBe(true);
    expect(recordCertificates([pin('new')])).toBe(false);
    expect(replaceFileSync).not.toHaveBeenCalled();
  });

  it('preserves bad bytes and atomically replaces a private file with directory sync before returning', () => {
    const file = useProfile();
    fs.writeFileSync(file, '{broken');
    expect(recordCertificates([pin('new')])).toBe(true);
    const body = fs.readFileSync(file, 'utf8');
    expect(replaceFileSync).toHaveBeenCalledWith(file, body, 0o600, { syncDirectory: true });
    expect(fs.readFileSync(file + '.unreadable', 'utf8')).toBe('{broken');
    if (process.platform !== 'win32') {
      for (const name of [file, file + '.unreadable']) expect(fs.statSync(name).mode & 0o777).toBe(0o600);
    }
    resetKnownCertificatesForTests();
    expect(knownCertificate('aa')).toBe('new');
    expect(knownCertificatesIncomplete()).toBe(true);
  });

  it('keeps ephemeral pins in memory and never opens a profile path', () => {
    useProfile();
    vi.mocked(annexEphemeralSession).mockReturnValue(true);
    expect(recordCertificates([pin('temporary')])).toBe(true);
    expect(knownCertificate('aa')).toBe('temporary');
    resetKnownCertificatesForTests();
    expect(knownCertificate('aa')).toBeUndefined();
    expect(app.getPath).not.toHaveBeenCalled();
  });
});
