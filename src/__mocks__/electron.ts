// Stub for electron module so main-process services can be imported in tests
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * A folder per worker, so test files running together don't share saved state,
 * under the run's root (test/app-paths-global-setup.ts). A config without that
 * setup gets a root per process. Tests build expected paths from `app.getPath`.
 */
// Read once, so a test that replaces process.env keeps the same paths.
const runRoot = process.env.CLUBHOUSE_TEST_APP_ROOT;
const worker = `w${process.env.VITEST_WORKER_ID ?? 0}`;
const testPath = (name: string) => path.join(runRoot ?? path.join(os.tmpdir(), `cht-${process.pid}`), worker, `clubhouse-test-${name}`);

export const app = {
  getPath: testPath,
  isPackaged: false,
  getName: () => 'clubhouse-test',
  getVersion: () => '0.0.0-test',
  whenReady: () => Promise.resolve(),
  on: () => {},
  setBadgeCount: () => {},
  dock: {
    setBadge: () => {},
    bounce: () => -1,
  },
};

const testDecrypt = (buf: Buffer) => {
  const text = buf.toString('utf8');
  if (!text.startsWith('test-enc:')) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
  return text.slice('test-enc:'.length);
};

/**
 * Reversible stand-in for OS-backed encryption; never use in production code. Like
 * Electron 45 it has both the sync and the async API, sharing one ciphertext format.
 */
export const safeStorage = {
  isEncryptionAvailable: () => true,
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  setUsePlainTextEncryption: (_usePlainText: boolean) => {},
  encryptString: (plain: string) => Buffer.from(`test-enc:${plain}`, 'utf8'),
  encryptStringAsync: async (plain: string) => Buffer.from(`test-enc:${plain}`, 'utf8'),
  decryptString: testDecrypt,
  decryptStringAsync: async (buf: Buffer) => ({ result: testDecrypt(buf), shouldReEncrypt: false }),
};

export const BrowserWindow = {
  getAllWindows: (): unknown[] => [],
  fromWebContents: (): unknown => null,
};

export const Notification = class {
  title: string;
  body: string;
  constructor(opts: { title?: string; body?: string } = {}) {
    this.title = opts.title || '';
    this.body = opts.body || '';
  }
  show() {}
  static isSupported() {
    return false;
  }
};

export const ipcMain = {
  handle: () => {},
  on: () => {},
  removeHandler: () => {},
};

export const dialog = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] as string[] }),
  showSaveDialog: async () => ({ canceled: true, filePath: undefined as string | undefined }),
};

export const shell = {
  openExternal: async () => {},
  openPath: async () => ({ error: '' }),
  showItemInFolder: () => {},
  // Moves to a throwaway folder, as the real call moves to the Trash.
  trashItem: async (file: string) => {
    const trash = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-test-trash-'));
    const item = path.join(trash, path.basename(file));
    try {
      fs.renameSync(file, item);
    } catch (error) {
      // The real Trash takes a folder from any drive, but a rename can't cross drives. On GitHub's Windows runners
      // the repo and the temp folder are on different ones. On the same drive, the failure is a real one.
      if (fs.lstatSync(file).dev === fs.statSync(trash).dev) throw error;
      fs.cpSync(file, item, { recursive: true, verbatimSymlinks: true });
      fs.rmSync(file, { recursive: true });
    }
  },
};

export const nativeImage = {
  createFromPath: () => ({
    isEmpty: () => true,
    toDataURL: () => '',
    toPNG: () => Buffer.alloc(0),
    getSize: () => ({ width: 0, height: 0 }),
  }),
  createFromBuffer: () => ({
    isEmpty: () => true,
    toDataURL: () => '',
    toPNG: () => Buffer.alloc(0),
    getSize: () => ({ width: 0, height: 0 }),
  }),
  createEmpty: () => ({
    isEmpty: () => true,
    toDataURL: () => '',
    toPNG: () => Buffer.alloc(0),
    getSize: () => ({ width: 0, height: 0 }),
  }),
};

export default { app, BrowserWindow, Notification, ipcMain, dialog, shell, nativeImage };
