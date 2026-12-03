import { beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ sessions: [] as any[] }));
vi.mock('electron', () => ({
  session: {
    fromPartition: vi.fn(() => {
      const state = new Map<string, string>();
      const ses = {
        state,
        on: vi.fn(),
        protocol: { unhandle: vi.fn() },
        closeAllConnections: vi.fn(async () => {}),
        clearData: vi.fn(async () => {
          state.clear();
        }),
        clearStorageData: vi.fn(async () => {}),
        clearCache: vi.fn(async () => {}),
        clearCodeCaches: vi.fn(async () => {}),
        clearHostResolverCache: vi.fn(async () => {}),
        clearAuthCache: vi.fn(async () => {}),
        setCertificateVerifyProc: vi.fn(),
      };
      f.sessions.push(ses);
      return ses;
    }),
  },
}));
import { HtmlPreviewSessions } from './html-preview-sessions';
import { session } from 'electron';
beforeEach(() => {
  f.sessions.length = 0;
});
it('never shares a slot between open views and refuses exhaustion without using a default session', () => {
  const pool = new HtmlPreviewSessions();
  const slots = Array.from({ length: 4 }, () => pool.acquire());
  expect(new Set(slots.map((slot) => slot.session)).size).toBe(4);
  expect(() => pool.acquire()).toThrow('slots');
  expect(
    vi.mocked(session.fromPartition).mock.calls.every(([partition]) => partition.startsWith('html-preview-')),
  ).toBe(true);
});
it('awaits termination and every cleanup step before a second file can observe the slot', async () => {
  const pool = new HtmlPreviewSessions(),
    first = pool.acquire();
  const ses = f.sessions[0];
  ses.state.set('file-one-storage', 'secret');
  let finish!: (value: boolean) => void;
  const terminated = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  let cleared!: () => void;
  ses.clearCodeCaches.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        cleared = resolve;
      }),
  );
  const releasing = pool.release(first, terminated);
  expect(first.state).toBe('clearing');
  expect(ses.clearData).not.toHaveBeenCalled();
  finish(true);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  expect(first.state).toBe('clearing');
  expect(ses.clearHostResolverCache).not.toHaveBeenCalled();
  const other = pool.acquire();
  expect(other).not.toBe(first);
  cleared();
  await releasing;
  const second = pool.acquire();
  expect(second).toBe(first);
  expect(ses.state.has('file-one-storage')).toBe(false);
  for (const name of [
    'closeAllConnections',
    'clearData',
    'clearStorageData',
    'clearCache',
    'clearCodeCaches',
    'clearHostResolverCache',
    'clearAuthCache',
  ])
    expect(ses[name]).toHaveBeenCalledOnce();
  expect(ses.setCertificateVerifyProc).toHaveBeenCalledWith(null);
});
it.each([
  'clearData',
  'clearStorageData',
  'clearCache',
  'clearCodeCaches',
  'clearHostResolverCache',
  'clearAuthCache',
  'closeAllConnections',
])('retires a slot if %s rejects', async (name) => {
  const pool = new HtmlPreviewSessions(),
    first = pool.acquire();
  f.sessions[0][name].mockRejectedValueOnce(new Error('unavailable'));
  await pool.release(first, Promise.resolve(true));
  expect(first.state).toBe('retired');
  expect(pool.acquire()).not.toBe(first);
});
it('retires an unobserved guest instead of reusing its session', async () => {
  const pool = new HtmlPreviewSessions(),
    first = pool.acquire();
  await pool.release(first, Promise.resolve(false));
  expect(first.state).toBe('retired');
  expect(f.sessions[0].clearData).not.toHaveBeenCalled();
});
