import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as path from 'path';

// Typed results for local durable-config updates (#5335): every variant from the real write path.

vi.mock('./context-window', () => ({ contextWindowCheck: vi.fn(async () => ({ state: 'refused', message: 'Not offered for this model' })) }));
vi.mock('child_process', () => ({
  exec: vi.fn((_cmd: string, _opts: unknown, cb: (...args: unknown[]) => void) => { cb(null, '', ''); return {}; }),
  execFile: vi.fn((_file: string, _args: string[], _opts: unknown, cb: (...args: unknown[]) => void) => { cb(null, '', ''); return {}; }),
}));
vi.mock('fs', () => ({
  existsSync: vi.fn(), readFileSync: vi.fn(), writeFileSync: vi.fn(), appendFileSync: vi.fn(), mkdirSync: vi.fn(),
  rmSync: vi.fn(), readdirSync: vi.fn(() => []), unlinkSync: vi.fn(),
  watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })),
  promises: { readFile: vi.fn(async () => '{}'), writeFile: vi.fn(async () => undefined), mkdir: vi.fn(async () => undefined), readdir: vi.fn(async () => []), rm: vi.fn(async () => undefined), unlink: vi.fn(async () => undefined), access: vi.fn(async () => undefined) },
}));
vi.mock('fs/promises', () => ({
  readFile: vi.fn(), writeFile: vi.fn(), appendFile: vi.fn(), mkdir: vi.fn(), rm: vi.fn(),
  readdir: vi.fn(() => []), unlink: vi.fn(), stat: vi.fn(), copyFile: vi.fn(), rename: vi.fn(),
}));
vi.mock('./fs-utils', () => ({ pathExists: vi.fn() }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));

import * as fsp from 'fs/promises';
import { pathExists } from './fs-utils';
import { clearAgentConfigCache, durableConfigFailure, DurableConfigValidationError, getDurableConfig, updateDurableConfig, updateDurableConfigResult } from './agent-config';

const PROJECT_PATH = '/test/project';
const AGENTS = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
const errno = (message: string, code: string) => Object.assign(new Error(message), { code });

let disk: Record<string, string>;
const saved = () => JSON.parse(disk[AGENTS])[0];

beforeEach(() => {
  vi.clearAllMocks();
  clearAgentConfigCache();
  disk = { [AGENTS]: JSON.stringify([{ id: 'a1', name: 'agent-1', color: 'indigo', createdAt: '2024-01-01', access: 'ask', model: 'opus' }]) };
  vi.mocked(pathExists).mockImplementation(async (p) => String(p).endsWith('agents.json'));
  vi.mocked(fsp.readFile).mockImplementation((async (p: string) => {
    if (disk[String(p)] === undefined) throw errno('ENOENT', 'ENOENT');
    return disk[String(p)];
  }) as never);
  vi.mocked(fsp.writeFile).mockImplementation((async (p: string, data: string) => { disk[String(p)] = String(data); }) as never);
  vi.mocked(fsp.rename).mockImplementation((async (from: string, to: string) => { disk[String(to)] = disk[String(from)]; delete disk[String(from)]; }) as never);
  vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
  vi.mocked(fsp.copyFile).mockResolvedValue(undefined);
});

describe('updateDurableConfigResult (#5335)', () => {
  it('says flushed when the save waited for agents.json, and the file has it', async () => {
    expect(await updateDurableConfigResult(PROJECT_PATH, 'a1', { access: 'auto' })).toEqual({ ok: true, persistence: 'flushed' });
    expect(saved().access).toBe('auto');
  });

  it('says cached when the cache took it and the disk write is still scheduled', async () => {
    expect(await updateDurableConfigResult(PROJECT_PATH, 'a1', { mission: 'ship it' })).toEqual({ ok: true, persistence: 'cached' });
    expect(saved().mission).toBeUndefined();
    expect((await getDurableConfig(PROJECT_PATH, 'a1'))?.mission).toBe('ship it');
    clearAgentConfigCache();
  });

  it('says not_written for an agent that is not in the project, as the plain call resolves', async () => {
    expect(await updateDurableConfigResult(PROJECT_PATH, 'gone', { mission: 'x' })).toEqual({ ok: true, persistence: 'not_written' });
    await expect(updateDurableConfig(PROJECT_PATH, 'gone', { mission: 'x' })).resolves.toBe('not_written');
  });

  it.each([
    [{ effort: 'Not A Level' }, 'effort', 'effort must be an effort level such as low, medium or high'],
    [{ sandbox: 'nowhere' }, 'sandbox', 'Unknown sandbox policy'],
    [{ approvalPolicy: 'whenever' }, 'approvalPolicy', 'Unknown approval policy'],
    [{ helperTemplateId: 'x'.repeat(200) }, 'helperTemplateId', 'helperTemplateId must be a template id'],
    [{ autoRouting: { enabled: 'yes' } }, 'autoRouting', expect.any(String)],
    [{ contextWindow: 'huge' }, 'contextWindow', 'Not offered for this model'],
  ])('names the field of a validation error: %o', async (updates, field, message) => {
    const before = disk[AGENTS];
    expect(await updateDurableConfigResult(PROJECT_PATH, 'a1', updates as never)).toEqual({ ok: false, kind: 'validation', field, message });
    expect(disk[AGENTS]).toBe(before);
    // The plain call still rejects with the same message.
    if (typeof message === 'string') await expect(updateDurableConfig(PROJECT_PATH, 'a1', updates as never)).rejects.toThrow(message);
  });

  it('reports a write that reached the cache but failed to flush, and main keeps the old value', async () => {
    vi.mocked(fsp.writeFile).mockRejectedValue(errno('EBUSY: resource busy', 'EBUSY'));
    expect(await updateDurableConfigResult(PROJECT_PATH, 'a1', { access: 'auto' })).toEqual({
      ok: false, kind: 'operational', cause: 'lock', code: 'EBUSY', stage: 'flush', message: 'EBUSY: resource busy',
    });
    expect((await getDurableConfig(PROJECT_PATH, 'a1'))?.access).toBe('ask');
    expect(saved().access).toBe('ask');
    clearAgentConfigCache();
  });

  it('reports an I/O failure before the cache took anything', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(errno('EACCES: permission denied', 'EACCES'));
    const result = await updateDurableConfigResult(PROJECT_PATH, 'a1', { mission: 'x' });
    expect(result).toMatchObject({ ok: false, kind: 'operational', cause: 'io', code: 'EACCES' });
    // Reads happen before the write path records a stage, so it doesn't claim one.
    expect(result).toMatchObject({ stage: 'unknown' });
  });

  it('does not classify a flush failure without an error code', async () => {
    vi.mocked(fsp.writeFile).mockRejectedValue(new Error('synthetic disk full'));
    expect(await updateDurableConfigResult(PROJECT_PATH, 'a1', { access: 'auto' })).toEqual({ ok: false, kind: 'unclassified', message: 'synthetic disk full' });
    clearAgentConfigCache();
  });
});

describe('durableConfigFailure', () => {
  it('classifies only from the error itself', () => {
    expect(durableConfigFailure(new DurableConfigValidationError('model', 'bad model'))).toEqual({ ok: false, kind: 'validation', field: 'model', message: 'bad model' });
    expect(durableConfigFailure(errno('no space', 'ENOSPC'))).toEqual({ ok: false, kind: 'operational', cause: 'io', code: 'ENOSPC', stage: 'unknown', message: 'no space' });
    expect(durableConfigFailure(errno('try again', 'EAGAIN'))).toMatchObject({ cause: 'lock' });
    expect(durableConfigFailure(errno('odd', 'not-a-code'))).toEqual({ ok: false, kind: 'unclassified', message: 'odd' });
    expect(durableConfigFailure('plain')).toEqual({ ok: false, kind: 'unclassified', message: 'plain' });
  });

  it('keeps the plain Error name, so rejected messages read as before', () => {
    expect(String(new DurableConfigValidationError('effort', 'nope'))).toBe('Error: nope');
  });
});
