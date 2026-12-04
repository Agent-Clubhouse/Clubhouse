/** The one-time removal of transcripts whose agent no longer exists (#4485), on real files in a temp folder. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CHAT_CONTRACT_VERSION } from '../../../shared/chat';

const m = vi.hoisted(() => ({ root: '', finishedReady: true, finished: {} as Record<string, Array<{ id: string }>>, rmFails: '' }));
vi.mock('electron', () => ({ app: { getPath: (name: string) => (name === 'home' ? `${m.root}/home` : `${m.root}/userData`), isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../finished-quick-agents-store', () => ({ isFinishedQuickAgentsReady: () => m.finishedReady, getFinishedQuickAgents: () => m.finished, moveFinishedQuickAgents: vi.fn() }));
vi.mock('fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('fs/promises')>();
  return { ...actual, rm: async (...args: Parameters<typeof actual.rm>) => {
    if (m.rmFails && String(args[0]).endsWith(m.rmFails)) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return actual.rm(...args);
  } };
});

import { sweepOrphanChatTranscripts } from './chat-transcript-orphans';
import { chatTranscriptRoot, listChatSessions, resetTranscriptCache, transcriptPath } from './chat-transcript';
import { agentRegistry } from '../agent-registry';
import { appLog } from '../log-service';

const LIVE = 'durable_1_live';
const SLEEPING = 'durable_2_sleeping';
const DISPOSED = 'durable_3_disposed';
const FINISHED = 'quick_4_finished';
const DISPATCHER = 'durable_5_dispatcher';
const RUNNING = 'quick_6_running';
const OTHER_PROJECT = 'durable_7_second';
const HELPER_GONE = 'durable_8_helpergone';
const QUICK_GONE = 'quick_9_gone';
/** Another computer's agent, as Annex names it. */
const REMOTE = 'remote%7C%7Csatellite%7C%7Cdurable_10_remote';

let project = '';
let second = '';
const userData = () => path.join(m.root, 'userData');
const home = () => path.join(m.root, 'home');
const marker = () => path.join(userData(), 'chat-transcript-cleanup.json');
const folder = (name: string) => path.join(chatTranscriptRoot(), name);

function writeAgents(root: string, ids: string[]): void {
  fs.mkdirSync(path.join(root, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(root, '.clubhouse', 'agents.json'), JSON.stringify(ids.map((id) => ({
    id, name: id, color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', ...(id === DISPOSED && { disposedAt: '2026-01-02T00:00:00.000Z' }),
  }))));
}

function writeProjects(paths: string[]): void {
  fs.mkdirSync(path.join(home(), '.clubhouse-dev'), { recursive: true });
  fs.writeFileSync(path.join(home(), '.clubhouse-dev', 'projects.json'),
    JSON.stringify({ version: 1, projects: paths.map((p, i) => ({ id: `p${i}`, name: `p${i}`, path: p })) }));
}

/** A transcript folder whose one session ran in `cwd`; no `cwd` means no session start. */
function transcript(name: string, cwd: string | undefined): void {
  const dir = folder(name);
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  const base = { v: CHAT_CONTRACT_VERSION, agentId: name, sessionId: 's1', ts: 1 };
  const lines = [
    { ...base, seq: 1, type: 'session_state', data: { state: 'starting' } },
    ...(cwd === undefined ? [] : [{ ...base, seq: 2, type: 'session_started', data: { driver: 'claude-sdk', provider: 'claude-code', cwd, resumed: false } }]),
  ];
  fs.writeFileSync(path.join(dir, 's1.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'index.json'), '{}');
}

const worktree = (root: string, name: string) => path.join(root, '.clubhouse', 'agents', name);

beforeEach(() => {
  m.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-orphans-')));
  m.finishedReady = true;
  m.finished = { p0: [{ id: FINISHED }] };
  m.rmFails = '';
  project = path.join(m.root, 'project');
  second = path.join(m.root, 'second');
  writeAgents(project, [LIVE, SLEEPING, DISPOSED]);
  writeAgents(second, [OTHER_PROJECT]);
  writeAgents(path.join(home(), '.clubhouse-dev', 'dispatcher'), [DISPATCHER]);
  writeProjects([project, second]);
  fs.mkdirSync(chatTranscriptRoot(), { recursive: true });
  for (const id of [LIVE, SLEEPING, DISPOSED, FINISHED, RUNNING, REMOTE]) transcript(id, project);
  transcript(OTHER_PROJECT, second);
  transcript(DISPATCHER, path.join(home(), '.clubhouse-dev', 'dispatcher'));
  transcript(HELPER_GONE, worktree(project, 'helper'));
  transcript(QUICK_GONE, project);
  fs.writeFileSync(transcriptPath(HELPER_GONE), 'legacy\n');
  agentRegistry.register(RUNNING, { projectPath: project, orchestrator: 'claude-code', runtime: 'chat' });
});

afterEach(() => {
  agentRegistry.untrack(RUNNING);
  resetTranscriptCache();
  fs.rmSync(m.root, { recursive: true, force: true });
});

const all = () => fs.readdirSync(chatTranscriptRoot()).sort();

async function expectRun(removed: string[]) {
  const result = await sweepOrphanChatTranscripts();
  expect(result.status).toBe('ran');
  expect(result.status === 'ran' && [...result.removed].sort()).toEqual([...removed].sort());
  return result;
}

async function expectSkipped() {
  const before = all();
  expect((await sweepOrphanChatTranscripts()).status).toBe('skipped');
  expect(all()).toEqual(before);
  expect(fs.existsSync(marker())).toBe(false);
}

describe('orphan transcript cleanup', () => {
  it('removes only folders of agents that no longer exist, and records that it ran', async () => {
    fs.mkdirSync(folder('notes'));
    fs.writeFileSync(path.join(userData(), 'agent-logs', 'headless.jsonl'), 'keep\n');
    const before = all();
    const result = await expectRun([HELPER_GONE, QUICK_GONE]);
    expect(all()).toEqual(before.filter((name) => name !== HELPER_GONE && name !== QUICK_GONE));
    // Folders only: legacy logs and everything else in agent-logs stay.
    expect(fs.existsSync(transcriptPath(HELPER_GONE))).toBe(true);
    expect(fs.existsSync(path.join(userData(), 'agent-logs', 'headless.jsonl'))).toBe(true);
    expect(result.status === 'ran' && result.removedBytes).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(marker(), 'utf-8')).removed.sort()).toEqual([HELPER_GONE, QUICK_GONE].sort());
  });

  it('logs the count and ids before anything is removed, and no content', async () => {
    const present: boolean[] = [];
    vi.mocked(appLog).mockImplementation((_ns, _level, message) => {
      if (message === 'Chat transcripts to remove') present.push(fs.existsSync(folder(HELPER_GONE)) && fs.existsSync(folder(QUICK_GONE)));
    });
    await expectRun([HELPER_GONE, QUICK_GONE]);
    expect(present).toEqual([true]);
    expect(appLog).toHaveBeenCalledWith('core:chat', 'info', 'Removing chat transcripts of agents that no longer exist',
      { meta: { count: 2, bytes: expect.any(Number), keptUnconfirmed: expect.any(Number) } });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('session_state');
  });

  it('does nothing on a second start', async () => {
    await expectRun([HELPER_GONE, QUICK_GONE]);
    transcript('durable_11_later', project);
    resetTranscriptCache();
    expect(await sweepOrphanChatTranscripts()).toEqual({ status: 'already_done' });
    expect(fs.existsSync(folder('durable_11_later'))).toBe(true);
  });

  const unreadable: Array<[string, () => void]> = [
    ['a project folder that is missing, as on an unmounted drive', () => fs.rmSync(second, { recursive: true })],
    ['agents.json that can\'t be read', () => {
      fs.rmSync(path.join(second, '.clubhouse', 'agents.json'));
      fs.mkdirSync(path.join(second, '.clubhouse', 'agents.json'));
    }],
    ['agents.json that doesn\'t parse', () => fs.writeFileSync(path.join(second, '.clubhouse', 'agents.json'), '[{"id":')],
    ['an agent row without an id', () => fs.writeFileSync(path.join(second, '.clubhouse', 'agents.json'), '[{"name":"x"}]')],
    ['a backup without its agents.json', () => fs.renameSync(path.join(second, '.clubhouse', 'agents.json'), path.join(second, '.clubhouse', 'agents.json.bak'))],
    ['a project list that doesn\'t parse', () => fs.writeFileSync(path.join(home(), '.clubhouse-dev', 'projects.json'), '{')],
    ['Dispatcher agents that don\'t parse', () => fs.writeFileSync(path.join(home(), '.clubhouse-dev', 'dispatcher', '.clubhouse', 'agents.json'), '{')],
    ['finished quick agents not loaded yet', () => { m.finishedReady = false; }],
  ];

  it.each(unreadable)('removes nothing with %s', async (_name, damage) => {
    damage();
    await expectSkipped();
  });

  it('runs at a later start once the project can be read again', async () => {
    const away = `${second}.away`;
    fs.renameSync(second, away);
    await expectSkipped();
    fs.renameSync(away, second);
    await expectRun([HELPER_GONE, QUICK_GONE]);
  });

  it('keeps the agents of a project removed from Clubhouse', async () => {
    writeProjects([project]);
    await expectRun([HELPER_GONE, QUICK_GONE]);
    expect(fs.existsSync(folder(OTHER_PROJECT))).toBe(true);
  });

  it('keeps a folder when where it ran can\'t confirm the agent is gone', async () => {
    const bare = path.join(m.root, 'bare');
    fs.mkdirSync(bare);
    transcript('durable_12_nocwd', undefined);
    transcript('durable_13_missing', path.join(m.root, 'unmounted', 'project'));
    transcript('durable_14_noconfig', bare);
    transcript('durable_15_relative', 'project');
    const before = all();
    await expectRun([HELPER_GONE, QUICK_GONE]);
    expect(all()).toEqual(before.filter((name) => name !== HELPER_GONE && name !== QUICK_GONE));
  });

  it('keeps folders that hold anything but transcripts', async () => {
    for (const name of ['durable_16_extra', 'durable_17_sub', 'durable_18_media']) transcript(name, project);
    fs.writeFileSync(path.join(folder('durable_16_extra'), 'notes.txt'), 'mine');
    fs.mkdirSync(path.join(folder('durable_17_sub'), 'saved'));
    fs.writeFileSync(path.join(folder('durable_18_media'), 'media', 'photo.png'), 'mine');
    await expectRun([HELPER_GONE, QUICK_GONE]);
    expect(all()).toEqual(expect.arrayContaining(['durable_16_extra', 'durable_17_sub', 'durable_18_media']));
  });

  it('refuses linked folders and names that aren\'t an agent\'s', async () => {
    const outside = path.join(m.root, 'outside');
    transcript('durable_19_target', project);
    fs.renameSync(folder('durable_19_target'), outside);
    fs.symlinkSync(outside, folder('durable_20_link'), 'junction');
    for (const name of ['durable_21_x%2F%2E%2E', 'durable_x', 'agent-1', `${HELPER_GONE}.migrating-x`]) transcript(name, project);
    await expectRun([HELPER_GONE, QUICK_GONE]);
    expect(fs.existsSync(path.join(outside, 's1.jsonl'))).toBe(true);
    expect(fs.lstatSync(folder('durable_20_link')).isSymbolicLink()).toBe(true);
    expect(all()).toEqual(expect.arrayContaining(['durable_21_x%2F%2E%2E', 'durable_x', 'agent-1', `${HELPER_GONE}.migrating-x`]));
  });

  it('keeps a transcript this run has already opened', async () => {
    await listChatSessions(QUICK_GONE);
    await expectRun([HELPER_GONE]);
    expect(fs.existsSync(folder(QUICK_GONE))).toBe(true);
  });

  it('tries again at the next start when a folder couldn\'t be removed', async () => {
    m.rmFails = QUICK_GONE;
    const result = await expectRun([HELPER_GONE]);
    expect(result.status === 'ran' && result.failed).toBe(1);
    expect(fs.existsSync(marker())).toBe(false);
    m.rmFails = '';
    await expectRun([QUICK_GONE]);
    expect(fs.existsSync(marker())).toBe(true);
  });
});
