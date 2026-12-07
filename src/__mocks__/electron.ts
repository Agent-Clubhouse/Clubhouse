// Stub for electron module so main-process services can be imported in tests
import * as os from 'os';
import * as path from 'path';

export const app = {
  getPath: (name: string) => path.join(os.tmpdir(), `clubhouse-test-${name}`),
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

export class MessageChannelMain {
  readonly port1: {
    postMessage: (msg: unknown) => void;
    start: () => void;
    close: () => void;
    on: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeListener: (event: string, listener: (...args: unknown[]) => void) => unknown;
  };
  readonly port2: {
    postMessage: (msg: unknown) => void;
    start: () => void;
    close: () => void;
    on: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeListener: (event: string, listener: (...args: unknown[]) => void) => unknown;
  };

  constructor() {
    const makePort = (getPeer: () => { emit: (event: string, payload?: unknown) => void; closed: boolean }) => {
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      const state = { closed: false };
      const emit = (event: string, payload?: unknown) => {
        for (const fn of listeners.get(event) ?? []) fn(payload);
      };
      return {
        state,
        emit,
        api: {
          postMessage: (data: unknown) => {
            if (state.closed) return;
            const peer = getPeer();
            if (peer.closed) return;
            queueMicrotask(() => {
              if (!peer.closed) peer.emit('message', { data, ports: [] });
            });
          },
          start: () => {},
          close: () => {
            if (state.closed) return;
            state.closed = true;
            emit('close');
            const peer = getPeer();
            if (!peer.closed) peer.emit('close');
          },
          on: (event: string, listener: (...args: unknown[]) => void): unknown => {
            let set = listeners.get(event);
            if (!set) {
              set = new Set();
              listeners.set(event, set);
            }
            set.add(listener);
            return undefined;
          },
          removeListener: (event: string, listener: (...args: unknown[]) => void): unknown => {
            listeners.get(event)?.delete(listener);
            return undefined;
          },
        },
      };
    };

    const ref: { p2?: ReturnType<typeof makePort> } = {};
    const p1 = makePort(() => ({ emit: ref.p2!.emit, closed: ref.p2!.state.closed }));
    const p2 = makePort(() => ({ emit: p1.emit, closed: p1.state.closed }));
    ref.p2 = p2;
    this.port1 = p1.api;
    this.port2 = p2.api;
  }
}

export default { app, BrowserWindow, Notification, ipcMain, dialog, shell, nativeImage, MessageChannelMain };
