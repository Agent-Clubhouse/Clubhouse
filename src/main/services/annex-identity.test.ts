import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return { ...actual, chmodSync: vi.fn(actual.chmodSync), renameSync: vi.fn(actual.renameSync), fsyncSync: vi.fn(actual.fsyncSync) };
});

// Mock electron before importing module
vi.mock('electron', () => {
  let userDataPath = '';
  return {
    app: {
      getPath: (name: string) => {
        if (name === 'userData') return userDataPath;
        return '';
      },
      // Allow tests to set the userData path
      __setUserDataPath: (p: string) => { userDataPath = p; },
    },
  };
});

// Mock log service
vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import { getOrCreateIdentity, getIdentity, getPublicIdentity, computeFingerprint, resetForTests, deleteIdentity, peekStatusFingerprint, publishAnnexConfig } from './annex-identity';
import { setProducingRuntime } from '../telemetry/__test-utils__/producing-runtime';
import type { TelemetryRuntime } from '../telemetry/types';
import { appLog } from './log-service';
import { app } from 'electron';

describe('annex-identity', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-identity-test-'));
    (app as any).__setUserDataPath(tmpDir);
    vi.mocked(appLog).mockClear();
    resetForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('getOrCreateIdentity', () => {
    it('should generate a new identity on first call', () => {
      const identity = getOrCreateIdentity();

      expect(identity.publicKey).toBeTruthy();
      expect(identity.privateKey).toBeTruthy();
      expect(identity.fingerprint).toBeTruthy();
      expect(identity.createdAt).toBeTruthy();

      // Verify the file was created
      const filePath = path.join(tmpDir, 'annex-identity.json');
      expect(fs.existsSync(filePath)).toBe(true);
    });

    it('should return the same identity on subsequent calls (idempotent)', () => {
      const identity1 = getOrCreateIdentity();
      const identity2 = getOrCreateIdentity();

      expect(identity1.publicKey).toBe(identity2.publicKey);
      expect(identity1.privateKey).toBe(identity2.privateKey);
      expect(identity1.fingerprint).toBe(identity2.fingerprint);
    });

    it('should persist and reload identity across cache resets', () => {
      const identity1 = getOrCreateIdentity();
      resetForTests();
      const identity2 = getOrCreateIdentity();

      expect(identity1.publicKey).toBe(identity2.publicKey);
      expect(identity1.fingerprint).toBe(identity2.fingerprint);
    });

    it('should create the identity file with 0600 permissions before chmod', () => {
      vi.mocked(fs.chmodSync).mockImplementation(() => undefined);
      getOrCreateIdentity();
      const filePath = path.join(tmpDir, 'annex-identity.json');
      const stats = fs.statSync(filePath);
      // On macOS/Linux, check permissions. On Windows this may be different.
      if (process.platform !== 'win32') {
        expect(stats.mode & 0o777).toBe(0o600);
      }
    });

    it('should log corruption and keep a valid backup of the replacement when no valid copy remains', () => {
      const filePath = path.join(tmpDir, 'annex-identity.json');
      fs.writeFileSync(filePath, '{not valid json', 'utf-8');

      const identity = getOrCreateIdentity();

      expect(identity.publicKey).toBeTruthy();
      expect(fs.existsSync(`${filePath}.bak`)).toBe(true);
      expect(JSON.parse(fs.readFileSync(`${filePath}.bak`, 'utf-8'))).toEqual(identity);
      expect(appLog).toHaveBeenCalledWith(
        'core:annex',
        'error',
        expect.stringContaining('corrupted or unreadable'),
        expect.objectContaining({
          meta: expect.objectContaining({ filePath }),
        }),
      );
      expect(appLog).toHaveBeenCalledWith(
        'core:annex',
        'error',
        'Your device identity was reset - re-pair your devices',
      );
    });

    it('emits clubhouse.annex.identity.regenerated for a corrupt file and after a reset, not on first creation', () => {
      const event = vi.fn();
      setProducingRuntime({ level: 'standard', event } as unknown as TelemetryRuntime);
      try {
        const filePath = path.join(tmpDir, 'annex-identity.json');
        getOrCreateIdentity(); // first creation: no event
        expect(event).not.toHaveBeenCalled();
        deleteIdentity();
        getOrCreateIdentity();
        resetForTests();
        fs.rmSync(`${filePath}.bak`);
        fs.writeFileSync(filePath, '{not valid json', 'utf-8');
        getOrCreateIdentity();
        expect(event.mock.calls.map((c) => c[1][0].value)).toEqual(['reset', 'corrupt']);
        expect(event.mock.calls.every((c) => c[0] === 'clubhouse.annex.identity.regenerated')).toBe(true);
      } finally {
        setProducingRuntime(null);
      }
    });

    it('should not signal a reset when the identity file is missing', () => {
      const filePath = path.join(tmpDir, 'annex-identity.json');
      getOrCreateIdentity();
      fs.rmSync(filePath, { force: true });
      vi.mocked(appLog).mockClear();
      resetForTests();

      const identity = getOrCreateIdentity();

      expect(identity.publicKey).toBeTruthy();
      expect(vi.mocked(appLog).mock.calls.some(([ns, level, msg]) =>
        ns === 'core:annex'
        && level === 'error'
        && typeof msg === 'string'
        && msg.includes('re-pair your devices')
      )).toBe(false);
    });
  });

  describe('durable publication and recovery', () => {
    it('flushes both complete first-run files and leaves no temporary files', () => {
      const sync = vi.spyOn(fs, 'fsyncSync');
      const identity = getOrCreateIdentity();
      expect(sync).toHaveBeenCalled();
      expect(fs.readdirSync(tmpDir).sort()).toEqual(['annex-identity.json', 'annex-identity.json.bak']);
      for (const name of fs.readdirSync(tmpDir)) {
        expect(JSON.parse(fs.readFileSync(path.join(tmpDir, name), 'utf8'))).toEqual(identity);
      }
    });

    it('loads a legacy primary with no backup without rewriting it or changing its mode', () => {
      const expected = getOrCreateIdentity();
      const file = path.join(tmpDir, 'annex-identity.json');
      fs.unlinkSync(`${file}.bak`);
      resetForTests();
      const write = vi.spyOn(fs, 'writeFileSync');
      expect(getOrCreateIdentity()).toEqual(expected);
      expect(write).not.toHaveBeenCalled();
      expect(fs.existsSync(`${file}.bak`)).toBe(false);
    });

    it.each(['writeFileSync', 'fsyncSync', 'renameSync'] as const)('keeps the live identity and cache when %s fails', (operation) => {
      const expected = getOrCreateIdentity();
      const file = path.join(tmpDir, 'annex-identity.json');
      const original = fs.readFileSync(file, 'utf8');
      vi.spyOn(fs, operation).mockImplementationOnce(() => { throw new Error('interrupted'); });
      expect(() => publishAnnexConfig(file, '{replacement}')).toThrow('interrupted');
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
      expect(getOrCreateIdentity()).toBe(expected);
      expect(fs.readdirSync(tmpDir).some(name => name.includes('.tmp.'))).toBe(false);
    });

    it('does not cache a generated identity whose initial publication failed', () => {
      vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error('interrupted'); });
      expect(() => getOrCreateIdentity()).toThrow('interrupted');
      expect(peekStatusFingerprint()).toBeNull();
      expect(fs.readdirSync(tmpDir)).toEqual([]);
      const saved = getOrCreateIdentity();
      expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'annex-identity.json'), 'utf8'))).toEqual(saved);
    });

    it('recovers the committed backup after interruption between backup and primary publication', () => {
      const file = path.join(tmpDir, 'annex-identity.json');
      const rename = vi.mocked(fs.renameSync);
      const originalRename = rename.getMockImplementation()!;
      rename.mockImplementation((from, to) => {
        if (to === file) throw new Error('primary interrupted');
        originalRename(from, to);
      });
      try {
        expect(() => getOrCreateIdentity()).toThrow('primary interrupted');
        expect(peekStatusFingerprint()).toBeNull();
        expect(fs.existsSync(file)).toBe(false);
        const backup = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
        expect(fs.readdirSync(tmpDir)).toEqual(['annex-identity.json.bak']);
        rename.mockImplementation(originalRename);
        expect(getOrCreateIdentity()).toEqual(backup);
      } finally {
        rename.mockImplementation(originalRename);
      }
    });

    it('regenerates when both saved copies are corrupt', () => {
      const file = path.join(tmpDir, 'annex-identity.json');
      const previous = getOrCreateIdentity();
      fs.writeFileSync(file, '{broken');
      fs.writeFileSync(`${file}.bak`, '{}');
      resetForTests();
      const replacement = getOrCreateIdentity();
      expect(replacement.publicKey).not.toBe(previous.publicKey);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(replacement);
      expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'))).toEqual(replacement);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'error', 'Your device identity was reset - re-pair your devices');
    });

    it('aborts primary publication when backup publication fails', () => {
      const file = path.join(tmpDir, 'annex-identity.json');
      const rename = vi.mocked(fs.renameSync);
      rename.mockImplementationOnce(() => { throw new Error('backup interrupted'); });
      try {
        expect(() => getOrCreateIdentity()).toThrow('backup interrupted');
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(`${file}.bak`)).toBe(false);
        expect(peekStatusFingerprint()).toBeNull();
      } finally {
        rename.mockReset();
      }
    });

    it.skipIf(process.platform === 'win32')('preserves exact private modes under a restrictive umask', async () => {
      const actual = await vi.importActual<typeof import('fs')>('fs');
      const chmod = vi.mocked(fs.chmodSync);
      const originalChmod = chmod.getMockImplementation()!;
      chmod.mockImplementation(actual.chmodSync);
      const previousUmask = process.umask(0o277);
      try {
        getOrCreateIdentity();
        const file = path.join(tmpDir, 'annex-identity.json');
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(`${file}.bak`).mode & 0o777).toBe(0o600);
      } finally {
        process.umask(previousUmask);
        chmod.mockImplementation(originalChmod);
      }
    });

    it.skipIf(process.platform === 'win32').each(['EINVAL', 'EIO'])('reports backup directory sync %s with the original blocking policy', (code) => {
      const sync = vi.mocked(fs.fsyncSync);
      const originalSync = sync.getMockImplementation()!;
      const error = Object.assign(new Error('directory sync failed'), { code });
      sync.mockImplementation((fd) => {
        if (fs.fstatSync(fd).isDirectory()) throw error;
        originalSync(fd);
      });
      try {
        const file = path.join(tmpDir, 'annex-identity.json');
        if (code === 'EIO') {
          expect(() => getOrCreateIdentity()).toThrow(error);
          expect(fs.existsSync(file)).toBe(false);
          expect(peekStatusFingerprint()).toBeNull();
        } else {
          expect(getOrCreateIdentity().publicKey).toBeTruthy();
        }
        expect(fs.existsSync(`${file}.bak`)).toBe(true);
        if (code === 'EINVAL') {
          expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Failed to sync Annex configuration directory', {
            meta: { filePath: `${file}.bak`, error: String(error) },
          });
        }
      } finally {
        sync.mockImplementation(originalSync);
      }
    });

    it('preserves an existing primary mode when restoring its last valid copy', () => {
      const expected = getOrCreateIdentity();
      const file = path.join(tmpDir, 'annex-identity.json');
      fs.writeFileSync(file, '{broken');
      if (process.platform !== 'win32') fs.chmodSync(file, 0o640);
      resetForTests();
      expect(getOrCreateIdentity()).toEqual(expected);
      if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    });

    it.each(['truncated', 'schema', 'keypair', 'missing', 'unreadable'])('recovers the exact earlier backup for a %s primary', (damage) => {
      const expected = getOrCreateIdentity();
      const file = path.join(tmpDir, 'annex-identity.json');
      const backup = fs.readFileSync(`${file}.bak`, 'utf8');
      resetForTests();
      if (damage === 'missing') fs.unlinkSync(file);
      else if (damage === 'keypair') fs.writeFileSync(file, JSON.stringify({ ...expected, privateKey: 'invalid' }));
      else fs.writeFileSync(file, damage === 'schema' ? '{}' : '{truncated');
      if (damage === 'unreadable') {
        const read = fs.readFileSync;
        vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
          if (args[0] === file) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
          return read(...args);
        });
      }
      expect(getOrCreateIdentity()).toEqual(expected);
      vi.restoreAllMocks();
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected);
      expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
    });

    it('preserves the backup and keeps cache empty if restoring the primary fails', () => {
      getOrCreateIdentity();
      const file = path.join(tmpDir, 'annex-identity.json');
      const backup = fs.readFileSync(`${file}.bak`, 'utf8');
      fs.writeFileSync(file, '{broken');
      resetForTests();
      vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('interrupted'); });
      expect(() => getOrCreateIdentity()).toThrow('interrupted');
      expect(peekStatusFingerprint()).toBeNull();
      expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
      expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
      expect(fs.readdirSync(tmpDir).some(name => name.includes('.tmp.'))).toBe(false);
    });
  });

  describe('computeFingerprint', () => {
    it('should produce deterministic fingerprints', () => {
      const identity = getOrCreateIdentity();
      const fp1 = computeFingerprint(identity.publicKey);
      const fp2 = computeFingerprint(identity.publicKey);
      expect(fp1).toBe(fp2);
    });

    it('should match the stored fingerprint', () => {
      const identity = getOrCreateIdentity();
      const computed = computeFingerprint(identity.publicKey);
      expect(computed).toBe(identity.fingerprint);
    });

    it('should format as colon-separated hex', () => {
      const identity = getOrCreateIdentity();
      expect(identity.fingerprint).toMatch(/^[0-9a-f]{2}(:[0-9a-f]{2}){15}$/);
    });
  });

  describe('getIdentity', () => {
    it('should return null when no identity exists', () => {
      expect(getIdentity()).toBeNull();
    });

    it('should return identity after creation', () => {
      getOrCreateIdentity();
      resetForTests(); // Clear cache
      const identity = getIdentity();
      expect(identity).not.toBeNull();
      expect(identity!.publicKey).toBeTruthy();
    });
  });

  describe('getPublicIdentity', () => {
    it('should return null when no identity exists', () => {
      expect(getPublicIdentity()).toBeNull();
    });

    it('should return only public key and fingerprint', () => {
      getOrCreateIdentity();
      const pub = getPublicIdentity();
      expect(pub).not.toBeNull();
      expect(pub!.publicKey).toBeTruthy();
      expect(pub!.fingerprint).toBeTruthy();
      // Should NOT contain private key
      expect((pub as any).privateKey).toBeUndefined();
    });
  });

  describe('distinct keypairs', () => {
    it('should generate different keypairs for different userData dirs', () => {
      const identity1 = getOrCreateIdentity();

      // Switch to a new userData dir
      const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-identity-test2-'));
      (app as any).__setUserDataPath(tmpDir2);
      resetForTests();

      const identity2 = getOrCreateIdentity();

      expect(identity1.publicKey).not.toBe(identity2.publicKey);
      expect(identity1.fingerprint).not.toBe(identity2.fingerprint);

      fs.rmSync(tmpDir2, { recursive: true, force: true });
    });
  });
});
