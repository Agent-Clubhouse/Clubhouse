import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  debug: false,
  unreadable: false,
  base: '',
  running: null as string | null,
  helperEntries: [] as Array<{ projectPath: string; config: Record<string, unknown>; controllerHelper?: true }>,
  scribes: [] as Array<Record<string, unknown>>,
  scribeCounts: new Map<string, { rawEventCount: number; episodeCount: number; openFindingsCount: number }>(),
  scribeEpisodes: new Map<string, Array<Record<string, unknown>>>(),
  getCountsCalls: 0,
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn((ch: string, fn: (...args: unknown[]) => unknown) => { h.handlers.set(ch, fn); }) },
}));
vi.mock('../services/experimental-settings', () => ({
  getSettings: () => (h.debug ? { dispatcherDebug: true } : {}),
  savedSettingsUnreadable: () => h.unreadable,
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/dispatcher/dispatcher-service', () => ({
  getDispatcherRoleAgent: (role: string) => (role === 'work' ? { agentId: 'work-id', savedProvider: 'claude-code' } : null),
}));
vi.mock('../services/agent-registry', () => ({
  agentRegistry: {
    get: (id: string) => {
      if (id === 'work-id' && h.running) return { orchestrator: h.running };
      if (id === 'ctrl-helper-live' || id === 'scribe-pass-live') return { orchestrator: 'codex-cli' };
      return undefined;
    },
    conversationStartedAt: (id: string) => {
      if (id === 'work-id' && h.running) return 4242;
      if (id === 'ctrl-helper-live' || id === 'scribe-pass-live') return 5000;
      return null;
    },
  },
}));
vi.mock('../services/helper-index', () => ({
  listHelpersEverywhere: vi.fn(async () => h.helperEntries),
}));
vi.mock('../services/scribe/scribe-store', () => ({
  getScribeStore: () => ({
    listScribes: async () => h.scribes,
    getScribe: async (id: string) => h.scribes.find((s) => s.id === id) ?? null,
    getOpenFindingsCount: async (id: string) => h.scribeCounts.get(id)?.openFindingsCount ?? 0,
    getScribeRecordCounts: async (id: string) => {
      h.getCountsCalls++;
      return h.scribeCounts.get(id) ?? { rawEventCount: 0, episodeCount: 0, openFindingsCount: 0 };
    },
    readEpisodes: async ({ scribeId }: { scribeId?: string }) => ({
      items: (scribeId ? h.scribeEpisodes.get(scribeId) : []) ?? [],
      hasMore: false,
      nextOffset: null,
      truncated: false,
    }),
  }),
}));
vi.mock('../services/dispatcher/dispatcher-paths', async () => {
  const p = await vi.importActual<typeof import('path')>('path');
  return {
    getDispatcherPath: () => p.join(h.base, 'dispatcher'),
    getDispatcherChatPath: () => p.join(h.base, 'dispatcher-chat'),
    getDispatcherMemoryPath: () => p.join(h.base, 'dispatcher', 'memory'),
  };
});
vi.mock('../orchestrators', async () => {
  const p = await vi.importActual<typeof import('path')>('path');
  return {
    getAllProviders: () => [
      { id: 'claude-code', instructionsPathOf: (d: string) => p.join(d, 'CLAUDE.md'), conventions: { configDir: '.claude', skillsDir: 'skills' } },
      { id: 'codex-cli', instructionsPathOf: (d: string) => p.join(d, 'AGENTS.md'), conventions: { configDir: '.codex', skillsDir: 'skills', skillsRoot: '.agents/skills' } },
    ],
  };
});

import { IPC } from '../../shared/ipc-channels';
import { appLog } from '../services/log-service';
import { registerDispatcherInspectorHandlers } from './dispatcher-inspector-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';

const CHANNELS: Array<[string, unknown[]]> = [
  [IPC.DISPATCHER.INSPECT_INSTRUCTIONS, []],
  [IPC.DISPATCHER.INSPECT_SKILLS, []],
  [IPC.DISPATCHER.INSPECT_SKILL, ['work', 'check-ins']],
  [IPC.DISPATCHER.INSPECT_MEMORY_INDEX, []],
  [IPC.DISPATCHER.INSPECT_MEMORY_PAGE, ['topics/secret.md']],
  [IPC.DISPATCHER.INSPECT_MEMORY_ACCESS, []],
  [IPC.DISPATCHER.INSPECT_HELPERS, []],
  [IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL, ['watch-main']],
];

const SECRET = 'private memory text';

function call(channel: string, ...args: unknown[]): Promise<unknown> {
  return Promise.resolve(h.handlers.get(channel)!(createMockHostEvent(), ...args));
}

beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  h.handlers.clear();
  h.debug = false;
  h.unreadable = false;
  h.running = null;
  h.getCountsCalls = 0;
  h.helperEntries = [
    {
      projectPath: 'dispatcher-helpers',
      controllerHelper: true,
      config: {
        id: 'ctrl-helper-live',
        name: 'triage-ci',
        color: 'cyan',
        createdAt: '2026-12-05T10:00:00.000Z',
        parentAgentId: 'work-id',
        controllerHelper: true,
        orchestrator: 'codex-cli',
        model: 'gpt-5-mini',
        effort: 'medium',
      },
    },
    {
      projectPath: 'dispatcher-helpers',
      controllerHelper: true,
      config: {
        id: 'scribe-pass-live',
        name: 'scribe-watch-main-p2',
        color: 'cyan',
        createdAt: '2026-12-05T10:05:00.000Z',
        parentAgentId: 'work-id',
        controllerHelper: true,
        scribe: true,
        orchestrator: 'codex-cli',
        model: 'gpt-5-mini',
        effort: 'low',
      },
    },
  ];
  h.scribes = [
    {
      id: 'watch-main',
      title: 'Overnight watch',
      status: 'active',
      helperAgentId: 'scribe-pass-live',
      cursor: 14,
      lastPass: 2,
      workingNotes: SECRET,
      brief: SECRET,
      goals: ['Spot stalled agents'],
      spend: { inputTokens: 1200, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 300, reasoningTokens: null, turns: 2 },
      createdAt: 1000,
      updatedAt: 2000,
      expiresAt: '2026-12-06T12:00:00.000Z',
      provider: 'codex-cli',
      model: 'gpt-5-mini',
      effort: 'low',
    },
  ];
  h.scribeCounts = new Map([['watch-main', { rawEventCount: 19, episodeCount: 2, openFindingsCount: 1 }]]);
  h.scribeEpisodes = new Map([[
    'watch-main',
    [{
      id: 'ep_2',
      schemaVersion: 1,
      scribeId: 'watch-main',
      pass: 2,
      ts: 1900,
      cursorFrom: 8,
      cursorTo: 14,
      summary: 'Observed two healthy turns.',
      observedCounts: { turns: 2 },
      openThreads: [],
      evidenceRefs: [],
      findingIds: ['f_1'],
      spend: { inputTokens: 600, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 150, reasoningTokens: null, turns: 1 },
    }],
  ]]);
  h.base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-inspector-ipc-')));
  const work = path.join(h.base, 'dispatcher');
  fs.mkdirSync(path.join(work, 'memory', 'topics'), { recursive: true });
  fs.mkdirSync(path.join(work, '.claude', 'skills', 'check-ins'), { recursive: true });
  fs.mkdirSync(path.join(h.base, 'dispatcher-chat'));
  fs.writeFileSync(path.join(work, 'CLAUDE.md'), SECRET);
  fs.writeFileSync(path.join(work, '.claude', 'skills', 'check-ins', 'SKILL.md'), SECRET);
  fs.writeFileSync(path.join(work, 'memory', 'index.md'), SECRET);
  fs.writeFileSync(path.join(work, 'memory', 'topics', 'secret.md'), SECRET);
  fs.writeFileSync(path.join(work, 'memory-access.json'), JSON.stringify({ version: 1, pages: { 'topics/secret.md': { reads: 1, writes: 0, lastRead: 5 } } }));
  registerDispatcherInspectorHandlers();
});

afterEach(() => {
  fs.rmSync(h.base, { recursive: true, force: true });
});

describe('Dispatcher inspector IPC', () => {
  it('registers every channel', () => {
    expect([...h.handlers.keys()].sort()).toEqual([...CHANNELS.map(([c]) => c), IPC.DISPATCHER.HELPER_SUMMARIES].sort());
  });

  it('lists the Helpers row\'s controller helpers with debug off: the normal sidebar\'s, not the inspector\'s (helper ownership)', async () => {
    h.debug = false;
    await expect(call(IPC.DISPATCHER.HELPER_SUMMARIES)).resolves.toEqual(expect.any(Array));
  });

  it.each(CHANNELS)('%s refuses with debug off, before looking at its arguments', async (channel, args) => {
    await expect(call(channel, ...args)).rejects.toThrow('dispatcher_inspector:debug_off');
    await expect(call(channel, { bad: true }, 7)).rejects.toThrow('dispatcher_inspector:debug_off');
  });

  it.each(CHANNELS)('%s refuses while the settings file cannot be read', async (channel, args) => {
    h.debug = true;
    h.unreadable = true;
    await expect(call(channel, ...args)).rejects.toThrow('dispatcher_inspector:debug_off');
  });

  it('answers with debug on', async () => {
    h.debug = true;
    const instructions = await call(IPC.DISPATCHER.INSPECT_INSTRUCTIONS) as { sessions: unknown; files: Array<{ provider: string; role: string; active: boolean; content?: string }> };
    expect(instructions.sessions).toEqual({
      work: { saved: 'claude-code', running: null, startedAt: null },
      chat: { saved: null, running: null, startedAt: null },
    });
    expect(instructions.files.find((f) => f.role === 'work' && f.provider === 'claude-code')).toMatchObject({ active: true, content: SECRET });
    expect(instructions.files.find((f) => f.role === 'work' && f.provider === 'codex-cli')).toMatchObject({ active: false, exists: false });
    await expect(call(IPC.DISPATCHER.INSPECT_SKILL, 'work', 'check-ins')).resolves.toMatchObject({ content: SECRET });
    await expect(call(IPC.DISPATCHER.INSPECT_MEMORY_PAGE, 'topics/secret.md')).resolves.toMatchObject({ text: SECRET });
    await expect(call(IPC.DISPATCHER.INSPECT_MEMORY_ACCESS)).resolves.toMatchObject({ total: 1 });
    const helpersResult = await call(IPC.DISPATCHER.INSPECT_HELPERS) as {
      helpers: Array<Record<string, unknown>>;
      scribes: Array<Record<string, unknown>>;
    };
    expect(helpersResult).toMatchObject({
      helpers: [expect.objectContaining({ agentId: 'ctrl-helper-live', name: 'triage-ci', status: 'running' })],
      scribes: [expect.objectContaining({
        scribeId: 'watch-main',
        title: 'Overnight watch',
        running: true,
        activeHelperAgentId: 'scribe-pass-live',
        cursor: 14,
        openFindingsCount: 1,
      })],
    });
    // Polled INSPECT_HELPERS must not invoke full raw/episode JSONL count scans.
    expect(h.getCountsCalls).toBe(0);
    expect(helpersResult.scribes[0].rawEventCount).toBeUndefined();
    expect(helpersResult.scribes[0].episodeCount).toBeUndefined();

    await expect(call(IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL, 'watch-main')).resolves.toMatchObject({
      scribe: expect.objectContaining({
        scribeId: 'watch-main',
        brief: SECRET,
        workingNotes: SECRET,
        rawEventCount: 19,
        episodeCount: 2,
      }),
      recentEpisodes: [expect.objectContaining({ id: 'ep_2', pass: 2 })],
      passHelpers: [expect.objectContaining({ agentId: 'scribe-pass-live', pass: 2, status: 'running' })],
    });
    expect(h.getCountsCalls).toBe(1);
  });

  it('caps accumulated disposed scribe pass helpers newest first in INSPECT_SCRIBE_DETAIL', async () => {
    h.debug = true;
    for (let i = 1; i <= 115; i++) {
      const minute = String(i % 60).padStart(2, '0');
      const hour = String(1 + Math.floor(i / 60)).padStart(2, '0');
      h.helperEntries.push({
        projectPath: 'dispatcher-helpers',
        controllerHelper: true,
        config: {
          id: `old-pass-${i}`,
          name: `scribe-watch-main-p${i}`,
          color: 'cyan',
          createdAt: `2026-12-05T${hour}:${minute}:00.000Z`,
          disposedAt: `2026-12-05T${hour}:${minute}:30.000Z`,
          parentAgentId: 'work-id',
          controllerHelper: true,
          scribe: true,
        },
      });
    }
    const detail = await call(IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL, 'watch-main') as {
      passHelpers: Array<{ agentId: string; pass: number | null; status: string }>;
      passHelpersTruncated?: boolean;
    };
    expect(detail.passHelpers).toHaveLength(100);
    expect(detail.passHelpersTruncated).toBe(true);
    expect(detail.passHelpers[0]).toMatchObject({ agentId: 'scribe-pass-live', status: 'running' });
    expect(detail.passHelpers[1]).toMatchObject({ agentId: 'old-pass-115', pass: 115 });
  });

  it('returns the running CLI and its registration time as the session start', async () => {
    h.debug = true;
    h.running = 'codex-cli';
    const access = await call(IPC.DISPATCHER.INSPECT_MEMORY_ACCESS) as { sessions: Record<string, unknown> };
    expect(access.sessions.work).toEqual({ saved: 'claude-code', running: 'codex-cli', startedAt: 4242 });
    const instructions = await call(IPC.DISPATCHER.INSPECT_INSTRUCTIONS) as { files: Array<{ provider: string; role: string; active: boolean; saved: boolean }> };
    expect(instructions.files.find((f) => f.role === 'work' && f.provider === 'codex-cli')).toMatchObject({ active: true, saved: false });
    expect(instructions.files.find((f) => f.role === 'work' && f.provider === 'claude-code')).toMatchObject({ active: false, saved: true });
  });

  it('rejects with a code only and logs no content, path or page name', async () => {
    h.debug = true;
    await expect(call(IPC.DISPATCHER.INSPECT_MEMORY_PAGE, 'topics/absent-private-name.md')).rejects.toThrow(/^dispatcher_inspector:missing$/);
    await expect(call(IPC.DISPATCHER.INSPECT_SKILL, 'work', '../x')).rejects.toThrow(/^dispatcher_inspector:invalid_request$/);
    await expect(call(IPC.DISPATCHER.INSPECT_SKILL, 'chat', 'check-ins')).rejects.toThrow(/^dispatcher_inspector:no_agent$/);
    await expect(call(IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL, '../bad-private-scribe')).rejects.toThrow(/^dispatcher_inspector:invalid_request$/);
    await expect(call(IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL, 'absent-private-scribe')).rejects.toThrow(/^dispatcher_inspector:missing$/);
    for (const [channel, args] of CHANNELS) await call(channel, ...args).catch(() => undefined);
    const logged = JSON.stringify(vi.mocked(appLog).mock.calls);
    expect(logged).toContain('"code":"missing"');
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain('absent-private-name');
    expect(logged).not.toContain('absent-private-scribe');
    expect(logged).not.toContain('bad-private-scribe');
    expect(logged).not.toContain(h.base);
  });
});
