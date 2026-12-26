import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.resetModules();
});

describe('shell session lookups', () => {
  const id = 'Shell-A';

  it('defaults to no sessions and tolerates a local takeover before registration', async () => {
    const { isShellSession, isControllerShell, endControllerShell } = await import('./pty-shell-sessions');
    expect(isShellSession(id)).toBe(false);
    expect(isControllerShell(id)).toBe(false);
    expect(() => endControllerShell(id, 0)).not.toThrow();
  });

  it('uses only the latest plain shell lookup', async () => {
    const { registerShellSessionLookup, isShellSession } = await import('./pty-shell-sessions');
    const first = vi.fn(() => true);
    const second = vi.fn(() => false);
    registerShellSessionLookup(first);
    expect(isShellSession(id)).toBe(true);
    registerShellSessionLookup(second);
    expect(isShellSession(id)).toBe(false);
    expect(first).toHaveBeenCalledExactlyOnceWith(id);
    expect(second).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('replaces both controller callbacks and forwards the shell ID and exit code', async () => {
    const { registerControllerShells, isControllerShell, endControllerShell } = await import('./pty-shell-sessions');
    const first = { has: vi.fn(() => true), end: vi.fn() };
    const second = { has: vi.fn(() => false), end: vi.fn() };
    registerControllerShells(first);
    expect(isControllerShell(id)).toBe(true);
    endControllerShell(id, -1);
    registerControllerShells(second);
    expect(isControllerShell(id)).toBe(false);
    endControllerShell(id, 0);
    expect(first.has).toHaveBeenCalledExactlyOnceWith(id);
    expect(first.end).toHaveBeenCalledExactlyOnceWith(id, -1);
    expect(second.has).toHaveBeenCalledExactlyOnceWith(id);
    expect(second.end).toHaveBeenCalledExactlyOnceWith(id, 0);
  });
});
