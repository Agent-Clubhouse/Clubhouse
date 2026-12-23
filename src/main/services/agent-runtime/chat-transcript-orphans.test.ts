/** The one-time removal of transcripts whose agent no longer exists (#4485), on real files in a temp folder. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CHAT_CONTRACT_VERSION } from '../../../shared/chat';

const m = vi.hoisted(() => ({ root: '', rmFails: '' }));
vi.mock('electron', () => ({ app: { getPath: (name: string) => (name === 'home' ? `${m.root}/home` : `${m.root}/userData`), isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, promises: await import('fs/promises') };
});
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
import { applyFinishedQuickAgentChange, flushFinishedQuickAgentsForTests, getFinishedQuickAgents, hydrateFinishedQuickAgents, resetFinishedQuickAgentsForTests } from '../finished-quick-agents-store';
import { resetAllSettingsStoresForTests } from '../settings-store';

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
const finishedFile = () => path.join(userData(), 'finished-quick-agents.json');
const finishedRecord = (id: string) => ({ id, projectId: 'p0', name: id, mission: 'm', summary: null, filesModified: [], exitCode: 0, completedAt: 1 });

/** The saved finished quick agents, as a restart would find them. */
function writeFinished(content: unknown = { version: 1, migrated: true, projects: { p0: [finishedRecord(FINISHED)] } }): void {
  fs.mkdirSync(userData(), { recursive: true });
  fs.writeFileSync(finishedFile(), typeof content === 'string' ? content : JSON.stringify(content));
  restartStores();
}

function restartStores(): void {
  resetAllSettingsStoresForTests();
  resetFinishedQuickAgentsForTests();
}

const started = (name: string, cwd: unknown, sessionId = 's1', seq = 2) => JSON.stringify({
  v: CHAT_CONTRACT_VERSION, agentId: name, sessionId, ts: 1, seq, type: 'session_started', data: { driver: 'claude-sdk', provider: 'claude-code', cwd, resumed: true },
}) + '\n';

beforeEach(() => {
  m.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-orphans-')));
  m.rmFails = '';
  project = path.join(m.root, 'project');
  second = path.join(m.root, 'second');
  writeAgents(project, [LIVE, SLEEPING, DISPOSED]);
  writeAgents(second, [OTHER_PROJECT]);
  writeAgents(path.join(home(), '.clubhouse-dev', 'dispatcher'), [DISPATCHER]);
  writeProjects([project, second]);
  writeFinished();
  fs.mkdirSync(chatTranscriptRoot(), { recursive: true });
  for (const id of [LIVE, SLEEPING, DISPOSED, FINISHED, RUNNING, REMOTE]) transcript(id, project);
  transcript(OTHER_PROJECT, second);
  transcript(DISPATCHER, path.join(home(), '.clubhouse-dev', 'dispatcher'));
  transcript(HELPER_GONE, worktree(project, 'helper'));
  transcript(QUICK_GONE, project);
  fs.writeFileSync(transcriptPath(HELPER_GONE), started(HELPER_GONE, worktree(project, 'helper')));
  agentRegistry.register(RUNNING, { projectPath: project, orchestrator: 'claude-code', runtime: 'chat' });
});

afterEach(async () => {
  await flushFinishedQuickAgentsForTests();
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

  it('keeps those of a deleted helper whose record was archived, and skips when the archive can\'t be read whole', async () => {
    const archive = path.join(project, '.clubhouse', '.local', 'deleted-helpers.jsonl');
    const line = (id: string) => `${JSON.stringify({ archivedAt: '2026-01-10T00:00:00.000Z', agent: { id, name: id } })}\n`;
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.writeFileSync(archive, `{"archivedAt"\n${line(HELPER_GONE)}`);
    await expectSkipped();
    fs.writeFileSync(archive, line(HELPER_GONE));
    await expectRun([QUICK_GONE]);
    expect(fs.existsSync(folder(HELPER_GONE))).toBe(true);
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
    ['finished quick agents not loaded yet', () => writeFinished({ version: 1, migrated: false, projects: {} })],
    ['an agents.json link that leads nowhere', () => {
      fs.rmSync(path.join(second, '.clubhouse', 'agents.json'));
      fs.symlinkSync(path.join(m.root, 'unmounted'), path.join(second, '.clubhouse', 'agents.json'), 'junction');
    }],
    ['a .clubhouse link that leads nowhere', () => {
      fs.rmSync(path.join(second, '.clubhouse'), { recursive: true });
      fs.symlinkSync(path.join(m.root, 'unmounted'), path.join(second, '.clubhouse'), 'junction');
    }],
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

  /** A removed project that still lists `name`, as a place a later session ran. */
  function removedProject(name: string): string {
    const root = path.join(m.root, `removed-${name}`);
    writeAgents(root, [name]);
    return root;
  }

  const elsewhere: Array<[string, (name: string) => void]> = [
    ['resumed later in the same session file', (name) => fs.appendFileSync(transcriptPath(name, 's1'), started(name, removedProject(name)))],
    ['resumed far into a long session file', (name) => {
      const filler = JSON.stringify({ type: 'notice', data: { text: 'é'.repeat(200_000) } }) + '\n';
      fs.appendFileSync(transcriptPath(name, 's1'), filler + filler + started(name, removedProject(name)));
    }],
    ['a legacy log naming another folder', (name) => fs.writeFileSync(transcriptPath(name), started(name, removedProject(name)))],
    ['a line that isn\'t whole', (name) => fs.appendFileSync(transcriptPath(name, 's1'), '{"v":2,"agentId":"' + name + '","sess\n')],
    ['a session start without its folder', (name) => fs.appendFileSync(transcriptPath(name, 's1'), started(name, undefined))],
    ['a session file with no start', (name) => fs.writeFileSync(transcriptPath(name, 's2'), '{"type":"session_state"}\n')],
    ['a legacy log that isn\'t whole', (name) => fs.writeFileSync(transcriptPath(name), '{"v":2,')],
    ['a legacy log that isn\'t a file', (name) => fs.symlinkSync(path.join(m.root, 'unmounted'), transcriptPath(name), 'junction')],
  ];

  it.each(elsewhere)('keeps a transcript with %s', async (_name, change) => {
    const id = 'durable_30_moved';
    transcript(id, project);
    change(id);
    await expectRun([HELPER_GONE, QUICK_GONE]);
    expect(fs.existsSync(folder(id))).toBe(true);
  });

  it('removes a long transcript once every folder it ran in confirms it', async () => {
    const id = 'durable_31_long';
    transcript(id, project);
    const filler = JSON.stringify({ type: 'notice', data: { text: 'é'.repeat(200_000) } }) + '\n';
    fs.appendFileSync(transcriptPath(id, 's1'), filler + filler + started(id, second));
    await expectRun([HELPER_GONE, QUICK_GONE, id]);
  });

  const ownLists: Array<[string, (tree: string) => void]> = [
    ['doesn\'t parse', (tree) => { writeAgents(tree, []); fs.writeFileSync(path.join(tree, '.clubhouse', 'agents.json'), '{'); }],
    ['can\'t be read', (tree) => fs.mkdirSync(path.join(tree, '.clubhouse', 'agents.json'), { recursive: true })],
    ['is behind a link that leads nowhere', (tree) => { fs.mkdirSync(tree, { recursive: true }); fs.symlinkSync(path.join(m.root, 'unmounted'), path.join(tree, '.clubhouse'), 'junction'); }],
    ['is in a worktree linked from an unreachable place', (tree) => { fs.mkdirSync(path.dirname(tree), { recursive: true }); fs.symlinkSync(path.join(m.root, 'unmounted'), tree, 'junction'); }],
    ['names the agent', (tree) => writeAgents(tree, ['durable_32_nested'])],
  ];

  it.each(ownLists)('keeps a worktree transcript when the worktree\'s own list %s', async (_name, make) => {
    const id = 'durable_32_nested';
    const tree = worktree(project, 'nested');
    transcript(id, tree);
    make(tree);
    await expectRun([HELPER_GONE, QUICK_GONE]);
    expect(fs.existsSync(folder(id))).toBe(true);
  });

  it('removes a worktree transcript when the worktree is there with no list of its own', async () => {
    const id = 'durable_33_tree';
    fs.mkdirSync(worktree(project, 'tree'), { recursive: true });
    transcript(id, worktree(project, 'tree'));
    await expectRun([HELPER_GONE, QUICK_GONE, id]);
  });

  const notWhole: Array<[string, () => void | Promise<void>]> = [
    ['a record was dropped on load', () => writeFinished({ version: 1, migrated: true, projects: { p0: [finishedRecord(FINISHED), { id: QUICK_GONE }] } })],
    ['a dropped record was since saved over', async () => {
      writeFinished({ version: 1, migrated: true, projects: { p0: [finishedRecord(FINISHED), { id: QUICK_GONE }] } });
      applyFinishedQuickAgentChange({ type: 'add', record: finishedRecord('quick_40_new') });
      await flushFinishedQuickAgentsForTests();
      restartStores();
    }],
    ['an unreadable file was replaced with defaults', async () => {
      writeFinished('{');
      getFinishedQuickAgents();
      hydrateFinishedQuickAgents({});
      await flushFinishedQuickAgentsForTests();
      restartStores();
    }],
    ['the saved version is unknown', () => writeFinished({ version: 2, migrated: true, projects: {} })],
    ['a list isn\'t a list', () => writeFinished({ version: 1, migrated: true, projects: { p0: 'x' } })],
  ];

  it.each(notWhole)('keeps every quick agent\'s transcript when %s', async (_name, damage) => {
    await damage();
    const result = await sweepOrphanChatTranscripts();
    expect(result.status === 'ran' && result.removed).toEqual([HELPER_GONE]);
    expect(fs.existsSync(folder(QUICK_GONE))).toBe(true);
    expect(fs.existsSync(folder(FINISHED))).toBe(true);
  });

  /** Another build sharing this profile saves its lists; this process keeps its own copy. */
  const saveElsewhere = (ids: string[]) => fs.writeFileSync(finishedFile(),
    JSON.stringify({ version: 1, migrated: true, projects: { p0: ids.map(finishedRecord) } }));

  it('keeps a quick agent listed in the saved file but not in this process\'s copy', async () => {
    expect(getFinishedQuickAgents().p0.map((r) => r.id)).toEqual([FINISHED]);
    saveElsewhere([FINISHED, QUICK_GONE]);
    await expectRun([HELPER_GONE]);
    expect(fs.existsSync(folder(QUICK_GONE))).toBe(true);
  });

  it('keeps a quick agent listed only in this process\'s copy', async () => {
    getFinishedQuickAgents();
    saveElsewhere([QUICK_GONE]);
    await expectRun([HELPER_GONE]);
    expect(fs.existsSync(folder(FINISHED))).toBe(true);
    expect(fs.existsSync(folder(QUICK_GONE))).toBe(true);
  });

  it.each([
    ['names it', () => saveElsewhere([FINISHED, QUICK_GONE])],
    ['can\'t be read', () => fs.writeFileSync(finishedFile(), '{')],
  ])('keeps a quick agent when the saved file %s by the time it would be removed', async (_name, change) => {
    vi.mocked(appLog).mockImplementation((_ns, _level, message) => {
      if (message === 'Chat transcripts to remove') change();
    });
    await expectRun([HELPER_GONE]);
    expect(fs.existsSync(folder(QUICK_GONE))).toBe(true);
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
