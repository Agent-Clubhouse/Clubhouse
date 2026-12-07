import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, fn);
    }),
  },
}));

const localMocks = vi.hoisted(() => ({
  describeLegacyDefaults: vi.fn(async () => ({ hasValues: true, source: 'local' })),
  previewImportAsParts: vi.fn(async () => ({ parts: [], notes: ['local'] })),
  importAsParts: vi.fn(async () => ({ created: [], existing: [], notes: ['local'] })),
  previewCopyIntoAgent: vi.fn(async () => ({ agentName: 'local', cli: 'Claude Code', changes: [], blocked: null })),
  copyIntoAgent: vi.fn(async () => ({ agentName: 'local', cli: 'Claude Code', changes: [], blocked: null })),
  previewCopyIntoNewAgent: vi.fn(async () => ({ agentName: 'new-local', cli: 'Claude Code', changes: [], blocked: null })),
}));

const remoteMocks = vi.hoisted(() => ({
  describe: vi.fn(async () => ({ hasValues: true, source: 'remote' })),
  previewImport: vi.fn(async () => ({ parts: [], notes: ['remote'] })),
  importAsParts: vi.fn(async () => ({ created: [], existing: [], notes: ['remote'] })),
  previewCopy: vi.fn(async () => ({ agentName: 'remote', cli: 'Claude Code', changes: [], blocked: null })),
  copyIntoAgent: vi.fn(async () => ({ agentName: 'remote', cli: 'Claude Code', changes: [], blocked: null })),
  previewCopyNew: vi.fn(async () => ({ agentName: 'new-remote', cli: 'Claude Code', changes: [], blocked: null })),
}));

vi.mock('../services/legacy-defaults', () => localMocks);
vi.mock('../services/annex-client', () => ({
  remoteLegacyDefaults: remoteMocks,
}));

import { registerLegacyDefaultsHandlers } from './legacy-defaults-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';

const EVENT = createMockHostEvent();

describe('legacy-defaults IPC handlers', () => {
  beforeEach(() => {
    installTestHostEntryUrl();
    handlers.clear();
    vi.clearAllMocks();
    registerLegacyDefaultsHandlers();
  });

  it('delegates local project paths directly to local legacy-defaults service', async () => {
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.DESCRIBE)!(EVENT, '/abs/proj')).resolves.toEqual({ hasValues: true, source: 'local' });
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.PREVIEW_IMPORT)!(EVENT, '/abs/proj')).resolves.toEqual({ parts: [], notes: ['local'] });
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.IMPORT)!(EVENT, '/abs/proj')).resolves.toEqual({ created: [], existing: [], notes: ['local'] });
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.PREVIEW_COPY)!(EVENT, '/abs/proj', 'a1')).resolves.toMatchObject({ agentName: 'local' });
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.COPY)!(EVENT, '/abs/proj', 'a1')).resolves.toMatchObject({ agentName: 'local' });
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.PREVIEW_COPY_NEW)!(EVENT, '/abs/proj', 'keen-heron', 'codex-cli')).resolves.toMatchObject({ agentName: 'new-local' });

    expect(localMocks.describeLegacyDefaults).toHaveBeenCalledWith('/abs/proj');
    expect(localMocks.previewImportAsParts).toHaveBeenCalledWith('/abs/proj');
    expect(localMocks.importAsParts).toHaveBeenCalledWith('/abs/proj');
    expect(localMocks.previewCopyIntoAgent).toHaveBeenCalledWith('/abs/proj', 'a1');
    expect(localMocks.copyIntoAgent).toHaveBeenCalledWith('/abs/proj', 'a1');
    expect(localMocks.previewCopyIntoNewAgent).toHaveBeenCalledWith('/abs/proj', 'keen-heron', 'codex-cli');
    expect(remoteMocks.describe).not.toHaveBeenCalled();
  });

  it('proxies remote project refs over Annex for all 6 legacy-defaults channels without trailing undefined', async () => {
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.DESCRIBE)!(EVENT, 'remote||sat-1||proj-1')).resolves.toEqual({ hasValues: true, source: 'remote' });
    expect(remoteMocks.describe).toHaveBeenCalledWith('sat-1', 'proj-1');

    await expect(handlers.get(IPC.LEGACY_DEFAULTS.PREVIEW_IMPORT)!(EVENT, 'remote||sat-1||proj-1')).resolves.toEqual({ parts: [], notes: ['remote'] });
    expect(remoteMocks.previewImport).toHaveBeenCalledWith('sat-1', 'proj-1');

    await expect(handlers.get(IPC.LEGACY_DEFAULTS.IMPORT)!(EVENT, 'remote||sat-1||proj-1')).resolves.toEqual({ created: [], existing: [], notes: ['remote'] });
    expect(remoteMocks.importAsParts).toHaveBeenCalledWith('sat-1', 'proj-1');

    // Accepts both raw and namespaced agentId for the same machine
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.PREVIEW_COPY)!(EVENT, 'remote||sat-1||proj-1', 'durable-1')).resolves.toMatchObject({ agentName: 'remote' });
    expect(remoteMocks.previewCopy).toHaveBeenLastCalledWith('sat-1', 'proj-1', 'durable-1');

    await expect(handlers.get(IPC.LEGACY_DEFAULTS.PREVIEW_COPY)!(EVENT, 'remote||sat-1||proj-1', 'remote||sat-1||durable-2')).resolves.toMatchObject({ agentName: 'remote' });
    expect(remoteMocks.previewCopy).toHaveBeenLastCalledWith('sat-1', 'proj-1', 'durable-2');

    await expect(handlers.get(IPC.LEGACY_DEFAULTS.COPY)!(EVENT, 'remote||sat-1||proj-1', 'durable-1')).resolves.toMatchObject({ agentName: 'remote' });
    expect(remoteMocks.copyIntoAgent).toHaveBeenLastCalledWith('sat-1', 'proj-1', 'durable-1');

    // Preview copy new omits orchestrator when undefined (no trailing undefined)
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.PREVIEW_COPY_NEW)!(EVENT, 'remote||sat-1||proj-1', 'keen-heron')).resolves.toMatchObject({ agentName: 'new-remote' });
    expect(remoteMocks.previewCopyNew).toHaveBeenLastCalledWith('sat-1', 'proj-1', 'keen-heron');
    expect(remoteMocks.previewCopyNew.mock.calls[0]).toHaveLength(3);

    await expect(handlers.get(IPC.LEGACY_DEFAULTS.PREVIEW_COPY_NEW)!(EVENT, 'remote||sat-1||proj-1', 'keen-heron', 'codex-cli')).resolves.toMatchObject({ agentName: 'new-remote' });
    expect(remoteMocks.previewCopyNew).toHaveBeenLastCalledWith('sat-1', 'proj-1', 'keen-heron', 'codex-cli');
    expect(remoteMocks.previewCopyNew.mock.calls[1]).toHaveLength(4);

    // Rejects mismatched machine or traversal IDs
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.COPY)!(EVENT, 'remote||sat-1||proj-1', 'remote||sat-2||durable-1')).rejects.toThrow('Invalid remote agent');
    await expect(handlers.get(IPC.LEGACY_DEFAULTS.DESCRIBE)!(EVENT, 'remote||sat-1||../etc')).rejects.toThrow('Invalid remote project');

    expect(localMocks.describeLegacyDefaults).not.toHaveBeenCalled();
    expect(localMocks.previewImportAsParts).not.toHaveBeenCalled();
    expect(localMocks.importAsParts).not.toHaveBeenCalled();
    expect(localMocks.previewCopyIntoAgent).not.toHaveBeenCalled();
    expect(localMocks.copyIntoAgent).not.toHaveBeenCalled();
    expect(localMocks.previewCopyIntoNewAgent).not.toHaveBeenCalled();
  });
});
