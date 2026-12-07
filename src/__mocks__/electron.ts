// Stub for electron module so main-process services can be imported in tests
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
    type PeerHandle = {
      deliver: (payload: { data: unknown; ports: unknown[] }) => void;
      deliverPeerClose: () => void;
      closed: () => boolean;
    };

    const makePort = (getPeer: () => PeerHandle) => {
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      const state = { started: false, closed: false, peerClosed: false };
      const queue: Array<{ data: unknown; ports: unknown[] }> = [];
      const emit = (event: string, payload?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
      };
      const deliver = (payload: { data: unknown; ports: unknown[] }) => {
        if (state.closed) return;
        if (state.started) {
          emit('message', payload);
        } else {
          queue.push(payload);
        }
      };
      const deliverPeerClose = () => {
        if (state.closed || state.peerClosed) return;
        state.peerClosed = true;
        if (state.started) {
          emit('close');
        }
      };
      return {
        state,
        deliver,
        deliverPeerClose,
        api: {
          postMessage: (data: unknown) => {
            if (state.closed) return;
            const peer = getPeer();
            if (peer.closed()) return;
            queueMicrotask(() => {
              peer.deliver({ data, ports: [] });
            });
          },
          start: () => {
            if (state.started || state.closed) return;
            state.started = true;
            while (queue.length > 0 && !state.closed) {
              emit('message', queue.shift());
            }
            if (state.peerClosed && !state.closed) {
              emit('close');
            }
          },
          close: () => {
            if (state.closed) return;
            state.closed = true;
            queue.length = 0;
            emit('close');
            const peer = getPeer();
            queueMicrotask(() => {
              peer.deliverPeerClose();
            });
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
    const p1 = makePort(() => ({
      deliver: (payload) => ref.p2!.deliver(payload),
      deliverPeerClose: () => ref.p2!.deliverPeerClose(),
      closed: () => ref.p2!.state.closed,
    }));
    const p2 = makePort(() => ({
      deliver: (payload) => p1.deliver(payload),
      deliverPeerClose: () => p1.deliverPeerClose(),
      closed: () => p1.state.closed,
    }));
    ref.p2 = p2;
    this.port1 = p1.api;
    this.port2 = p2.api;
  }
}

export default { app, BrowserWindow, Notification, ipcMain, dialog, shell, nativeImage, MessageChannelMain };
