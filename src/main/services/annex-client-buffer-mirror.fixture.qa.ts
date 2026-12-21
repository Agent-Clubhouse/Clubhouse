import { vi } from 'vitest';

// Factories are loaded by the suites' top-level vi.mock calls, after hoisting.
export const electron = () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/tmp/test-annex'),
    getName: vi.fn().mockReturnValue('Clubhouse'),
    getVersion: vi.fn().mockReturnValue('0.0.0-test'),
    on: vi.fn(),
    isPackaged: false,
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn().mockReturnValue([]) },
});

export const bonjour = () => ({
  default: class {
    find = vi.fn().mockReturnValue({ stop: vi.fn() });
    destroy = vi.fn();
  },
});

export const networkChannel = () => ({ connectTo: vi.fn(), closeFor: vi.fn(), closeAll: vi.fn() });
export const networkMembership = () => ({ noteLocalJoin: vi.fn(), noteLocalRemoval: vi.fn() });

export const websocket = () => ({
  WebSocket: class {
    static OPEN = 1;
    on = vi.fn();
    send = vi.fn();
    close = vi.fn();
    ping = vi.fn();
    terminate = vi.fn();
    readyState = 1;
  },
});

export const identity = () => ({
  getOrCreateIdentity: vi.fn().mockReturnValue({ fingerprint: 'test-fp', publicKey: 'test-pk' }),
  getIdentity: vi.fn().mockReturnValue(null),
});

export const tls = () => ({
  createTlsClientOptions: vi.fn().mockReturnValue({ cert: 'test-cert', key: 'test-key', rejectUnauthorized: false }),
  getOrCreateCert: vi.fn().mockReturnValue({ certPem: 'test-cert', keyPem: 'test-key' }),
});

export const peers = () => ({
  controlsThisMachine: (p?: { role?: string } | null) => p?.role === 'controller' || p?.role === 'member',
  controlledFromHere: (p?: { role?: string; kind?: string } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
  noteReached: vi.fn(),
  setTypedHost: vi.fn(() => true),
  getPeer: vi.fn().mockReturnValue(null),
  peekPeerAlias: vi.fn().mockReturnValue(undefined),
  addPeer: vi.fn(),
  removePeer: vi.fn(),
  removeAllPeers: vi.fn(),
  updateLastSeen: vi.fn(),
  recordLastSeen: vi.fn(),
});

export const settings = () => ({
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn().mockReturnValue({ autoReconnect: false }),
});

export const log = () => ({ appLog: vi.fn() });
export const broadcast = () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() });
