import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
}));

const { goobersServiceMock } = vi.hoisted(() => ({
  goobersServiceMock: {
    isSupportedPlatform: true,
    subscribe: vi.fn(),
    getState: vi.fn(() => ({ connection: 'idle' })),
    connect: vi.fn(async () => ({ connection: 'idle' })),
    disconnect: vi.fn(() => undefined),
    unsupportedPlatform: vi.fn(() => ({ error: { code: 'unsupported-platform', message: 'unsupported' } })),
    listRuns: vi.fn(async () => ({ runs: [] })),
    daemonStart: vi.fn(async () => ({ ok: true })),
    daemonStop: vi.fn(async () => ({ ok: true })),
  },
}));

vi.mock('../services/goobers-service', () => ({
  goobersService: goobersServiceMock,
  validateInstanceRoot: vi.fn(async (root: string) => ({ ok: root === '/valid', instanceId: root === '/valid' ? 'abc' : undefined })),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerGoobersHandlers } from './goobers-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { validateInstanceRoot } from '../services/goobers-service';

type HandlerFn = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, HandlerFn>();

beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  handlers.clear();
  goobersServiceMock.isSupportedPlatform = true;
  vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: HandlerFn) => {
    handlers.set(channel, handler);
  });
  registerGoobersHandlers();
});

function getHandler(channel: string): HandlerFn {
  const h = handlers.get(channel);
  if (!h) throw new Error(`No handler for ${channel}`);
  return h;
}

const fakeEvent = createMockHostEvent() as unknown;

describe('goobers-handlers', () => {
  describe('registration', () => {
    it('registers every §6.1 channel', () => {
      for (const channel of Object.values(IPC.GOOBERS)) {
        if (channel === IPC.GOOBERS.STATE_CHANGED || channel === IPC.GOOBERS.DATA_INVALIDATED || channel === IPC.GOOBERS.SETTINGS_CHANGED) continue; // broadcast-only
        expect(handlers.has(channel), `missing handler for ${channel}`).toBe(true);
      }
    });
  });

  describe('platform gate (§7.8)', () => {
    it('returns unsupported-platform on win32 for a no-arg channel', async () => {
      goobersServiceMock.isSupportedPlatform = false;
      const result = await getHandler(IPC.GOOBERS.GET_STATE)(fakeEvent);
      expect(result).toEqual({ error: { code: 'unsupported-platform', message: expect.any(String) } });
      expect(goobersServiceMock.subscribe).not.toHaveBeenCalled();
    });
  });

  describe('goobers:get-state', () => {
    it('subscribes and returns the current snapshot', async () => {
      const result = await getHandler(IPC.GOOBERS.GET_STATE)(fakeEvent);
      expect(goobersServiceMock.subscribe).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ connection: 'idle' });
    });
  });

  describe('goobers:validate-root', () => {
    it('validates the arg shape and delegates to validateInstanceRoot', async () => {
      const result = await getHandler(IPC.GOOBERS.VALIDATE_ROOT)(fakeEvent, { path: '/valid' });
      expect(validateInstanceRoot).toHaveBeenCalledWith('/valid');
      expect(result).toEqual({ ok: true, instanceId: 'abc' });
    });

    it('rejects a missing path field', () => {
      expect(() => getHandler(IPC.GOOBERS.VALIDATE_ROOT)(fakeEvent, {})).toThrow();
    });

    it('rejects a non-object arg', () => {
      expect(() => getHandler(IPC.GOOBERS.VALIDATE_ROOT)(fakeEvent, 'not-an-object')).toThrow();
    });
  });

  describe('connect / disconnect', () => {
    it('connect() delegates to the service', async () => {
      const result = await getHandler(IPC.GOOBERS.CONNECT)(fakeEvent);
      expect(goobersServiceMock.connect).toHaveBeenCalled();
      expect(result).toEqual({ connection: 'idle' });
    });

    it('disconnect() delegates to the service', () => {
      getHandler(IPC.GOOBERS.DISCONNECT)(fakeEvent);
      expect(goobersServiceMock.disconnect).toHaveBeenCalled();
    });
  });

  describe('goobers:list-runs', () => {
    it('accepts an empty query and delegates to the service', async () => {
      const result = await getHandler(IPC.GOOBERS.LIST_RUNS)(fakeEvent, undefined);
      expect(goobersServiceMock.listRuns).toHaveBeenCalledWith({});
      expect(result).toEqual({ runs: [] });
    });

    it('rejects an unrecognized query field', () => {
      expect(() => getHandler(IPC.GOOBERS.LIST_RUNS)(fakeEvent, { notARealField: true })).toThrow();
    });

    it('accepts a well-formed query and passes it through', async () => {
      const result = await getHandler(IPC.GOOBERS.LIST_RUNS)(fakeEvent, { gaggle: 'clubhouse', limit: 10 });
      expect(goobersServiceMock.listRuns).toHaveBeenCalledWith({ gaggle: 'clubhouse', limit: 10 });
      expect(result).toEqual({ runs: [] });
    });
  });

  describe('daemon control handlers', () => {

    it('daemon-start delegates to the service', async () => {
      const result = await getHandler(IPC.GOOBERS.DAEMON_START)(fakeEvent);
      expect(goobersServiceMock.daemonStart).toHaveBeenCalled();
      expect(result).toEqual({ ok: true });
    });

    it('daemon-stop delegates to the service', async () => {
      const result = await getHandler(IPC.GOOBERS.DAEMON_STOP)(fakeEvent);
      expect(goobersServiceMock.daemonStop).toHaveBeenCalled();
      expect(result).toEqual({ ok: true });
    });
  });
});
