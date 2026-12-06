import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';

const files = vi.hoisted(() => new Map<string, string>());

vi.mock('./context-window', () => ({ contextWindowCheck: vi.fn(async () => ({ state: 'ok' })) }));
vi.mock('child_process', () => ({
  execSync: vi.fn(),
  exec: vi.fn((_c: string, _o: unknown, cb: (...a: unknown[]) => void) => { cb(null, '', ''); return {}; }),
  execFile: vi.fn((_f: string, _a: string[], _o: unknown, cb: (...a: unknown[]) => void) => { cb(null, '', ''); return {}; }),
}));
vi.mock('fs', () => ({
  existsSync: vi.fn((p: string) => files.has(p)),
  readFileSync: vi.fn((p: string) => files.get(p) ?? ''),
  writeFileSync: vi.fn((p: string, c: string) => { files.set(p, c); }),
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  rmSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  unlinkSync: vi.fn(),
  watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })),
  promises: {
    readFile: vi.fn(async (p: string) => files.get(p) ?? '{}'),
    writeFile: vi.fn(async (p: string, c: string) => { files.set(p, c); }),
    mkdir: vi.fn(async () => undefined),
    readdir: vi.fn(async () => []),
    rm: vi.fn(async () => undefined),
    unlink: vi.fn(async () => undefined),
    access: vi.fn(async () => undefined),
  },
}));
vi.mock('fs/promises', () => ({
  readFile: vi.fn(async (p: string) => {
    const value = files.get(p);
    if (value === undefined) {
      const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return value;
  }),
  writeFile: vi.fn(async (p: string, c: string) => { files.set(p, c); }),
  rename: vi.fn(async (from: string, to: string) => {
    const value = files.get(from);
    if (value !== undefined) {
      files.set(to, value);
      files.delete(from);
    }
  }),
  appendFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
  unlink: vi.fn(async () => undefined),
  stat: vi.fn(async () => ({ dev: 1n, ino: 1n, size: 100n, mtimeMs: 1000n })),
  copyFile: vi.fn(async () => undefined),
}));
vi.mock('./fs-utils', () => ({ pathExists: vi.fn(async (p: string) => files.has(p)) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => true) }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));

import * as path from 'path';
import {
  clearAgentConfigCache,
  flushAgentConfig,
  getDurableConfig,
  updateDurableConfig,
} from './agent-config';

const PROJECT = '/tmp/proj-auto-routing';
const AGENTS_FILE = path.join(PROJECT, '.clubhouse', 'agents.json');

function seedAgent(agent: DurableAgentConfig & Record<string, unknown>): void {
  files.set(AGENTS_FILE, JSON.stringify([agent], null, 2));
}

describe('agent-config durable autoRouting persistence (#4766)', () => {
  beforeEach(() => {
    files.clear();
    clearAgentConfigCache();
  });

  it('persists autoRouting without overwriting or deleting saved fields or saved legacy values', async () => {
    seedAgent({
      id: 'agent-1',
      name: 'Orchestrator',
      color: 'indigo',
      createdAt: '2026-01-01T00:00:00.000Z',
      orchestrator: 'claude-code',
      model: 'opus',
      effort: 'high',
      contextWindow: '1m',
      freeAgentMode: true,
      persona: 'legacy-persona',
      mission: 'legacy-mission',
      clubhouseModeOverride: true,
    });

    await updateDurableConfig(PROJECT, 'agent-1', {
      autoRouting: {
        enabled: true,
        providerOrder: ['claude-code', 'codex-cli'],
        level: 'hard',
        providerLevels: { 'codex-cli': 'maximum' },
      },
    });
    await flushAgentConfig(PROJECT);

    const saved = await getDurableConfig(PROJECT, 'agent-1');
    expect(saved).toMatchObject({
      orchestrator: 'claude-code',
      model: 'opus',
      effort: 'high',
      contextWindow: '1m',
      freeAgentMode: true,
      persona: 'legacy-persona',
      mission: 'legacy-mission',
      clubhouseModeOverride: true,
      autoRouting: {
        enabled: true,
        providerOrder: ['claude-code', 'codex-cli'],
        level: 'hard',
        providerLevels: { 'codex-cli': 'maximum' },
      },
    });

    // Clearing autoRouting via null leaves all other saved and legacy values untouched.
    await updateDurableConfig(PROJECT, 'agent-1', { autoRouting: null });
    await flushAgentConfig(PROJECT);

    const afterClear = await getDurableConfig(PROJECT, 'agent-1');
    expect(afterClear?.autoRouting).toBeUndefined();
    expect(afterClear).toMatchObject({
      orchestrator: 'claude-code',
      model: 'opus',
      effort: 'high',
      contextWindow: '1m',
      freeAgentMode: true,
      persona: 'legacy-persona',
      mission: 'legacy-mission',
      clubhouseModeOverride: true,
    });
  });

  it('rejects invalid autoRouting updates before mutating the saved agent config', async () => {
    seedAgent({
      id: 'agent-1',
      name: 'Orchestrator',
      color: 'indigo',
      createdAt: '2026-01-01T00:00:00.000Z',
      orchestrator: 'claude-code',
      model: 'opus',
    });

    await expect(updateDurableConfig(PROJECT, 'agent-1', {
      autoRouting: { enabled: true, providerOrder: ['not-a-provider'] },
    })).rejects.toThrow(/providerOrder/);

    const unchanged = await getDurableConfig(PROJECT, 'agent-1');
    expect(unchanged?.autoRouting).toBeUndefined();
    expect(unchanged?.orchestrator).toBe('claude-code');
    expect(unchanged?.model).toBe('opus');
  });

  it('preserves autoRouting when other durable settings change', async () => {
    seedAgent({
      id: 'agent-1',
      name: 'Orchestrator',
      color: 'indigo',
      createdAt: '2026-01-01T00:00:00.000Z',
      orchestrator: 'claude-code',
      autoRouting: { enabled: true, providerOrder: ['claude-code', 'codex-cli'], level: 'medium' },
    });

    await updateDurableConfig(PROJECT, 'agent-1', { model: 'sonnet' });
    await flushAgentConfig(PROJECT);

    const saved = await getDurableConfig(PROJECT, 'agent-1');
    expect(saved?.model).toBe('sonnet');
    expect(saved?.autoRouting).toEqual({
      enabled: true,
      providerOrder: ['claude-code', 'codex-cli'],
      level: 'medium',
    });
  });
});
