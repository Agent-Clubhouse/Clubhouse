import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';

const m = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => m.root, getVersion: () => '0.0.0' }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-requests', () => ({ dropGrantRequestsFor: vi.fn() }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: async () => false }));

import { clearAgentConfigCache, flushAllAgentConfigs, listDurable, takeDisposedRows } from './agent-config';
import { agentsBeforeArchivePath, ARCHIVE_AFTER_MS, archivableHelpers, archivedHelperIds, archiveHelpers, helperArchivePath, readHelperArchive } from './disposed-helper-archive';

const row = (id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig =>
  ({ id, name: id, color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', ...extra }) as DurableAgentConfig;
const OLD = '2026-11-01T00:00:00.000Z';
const gone = (id: string, extra: Partial<DurableAgentConfig> = {}) => row(id, { parentAgentId: 'lead', disposedAt: OLD, ...extra });

let project = '';
const agentsFile = () => path.join(project, '.clubhouse', 'agents.json');
const seed = (rows: unknown[]) => fs.writeFileSync(agentsFile(), JSON.stringify(rows, null, 2));
const saved = () => JSON.parse(fs.readFileSync(agentsFile(), 'utf-8')) as DurableAgentConfig[];
const archived = async () => (await readHelperArchive(project)).entries.map((entry) => entry.agent);

beforeEach(() => {
  m.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'helper-archive-')));
  project = path.join(m.root, 'project');
  fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
});
afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
  removeTestTempDirSync(m.root);
});

describe('archiving deleted helpers', () => {
  it('moves their whole records, keeps every other record as it was, and copies agents.json first', async () => {
    const rows = [row('lead', { orchestration: { orchestrate: true } } as never), gone('h1', { model: 'opus', branch: 'h1/work' }), row('live', { parentAgentId: 'lead' }), gone('h2')];
    seed(rows);
    const before = fs.readFileSync(agentsFile(), 'utf-8');
    expect(await archiveHelpers(project, ['h1', 'h2'])).toEqual(['h1', 'h2']);
    expect(saved()).toEqual([rows[0], rows[2]]);
    expect(await archived()).toEqual([rows[1], rows[3]]);
    expect(fs.readFileSync(agentsBeforeArchivePath(project), 'utf-8')).toBe(before);
    clearAgentConfigCache();
    expect((await listDurable(project)).map((agent) => agent.id)).toEqual(['lead', 'live']);
    if (process.platform !== 'win32') {
      for (const file of [helperArchivePath(project), agentsBeforeArchivePath(project)]) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('leaves an agent that isn’t deleted, whatever it is asked, and writes nothing then', async () => {
    seed([row('lead'), row('live', { parentAgentId: 'lead' })]);
    const before = fs.readFileSync(agentsFile(), 'utf-8');
    expect(await archiveHelpers(project, ['lead', 'live', 'unknown'])).toEqual([]);
    expect(fs.readFileSync(agentsFile(), 'utf-8')).toBe(before);
    expect(fs.existsSync(path.join(project, '.clubhouse', '.local'))).toBe(false);
  });

  it('adds to the archive, keeps the first copy of agents.json, and doesn’t add the same record twice', async () => {
    seed([row('lead'), gone('h1'), gone('h2')]);
    const first = fs.readFileSync(agentsFile(), 'utf-8');
    await archiveHelpers(project, ['h1']);
    await archiveHelpers(project, ['h2']);
    expect((await archived()).map((agent) => agent.id)).toEqual(['h1', 'h2']);
    expect(fs.readFileSync(agentsBeforeArchivePath(project), 'utf-8')).toBe(first);
    // As after "Restore saved backup".
    clearAgentConfigCache();
    seed([row('lead'), gone('h1'), gone('h2', { model: 'changed' })]);
    expect(await archiveHelpers(project, ['h1', 'h2'])).toEqual(['h1', 'h2']);
    expect((await archived()).map((agent) => [agent.id, agent.model])).toEqual([['h1', undefined], ['h2', undefined], ['h2', 'changed']]);
    expect(saved().map((agent) => agent.id)).toEqual(['lead']);
  });

  it('starts a new line after one a crash cut short, which takes nothing from the archive', async () => {
    seed([row('lead'), gone('h1')]);
    fs.mkdirSync(path.dirname(helperArchivePath(project)), { recursive: true });
    fs.writeFileSync(helperArchivePath(project), '{"archivedAt":"x","agent":{"id":"h');
    expect(await readHelperArchive(project)).toEqual({ entries: [], whole: true });
    // A second try that failed too, in the middle of its marker.
    fs.appendFileSync(helperArchivePath(project), '\n{"cu');
    expect(await archiveHelpers(project, ['h1'])).toEqual(['h1']);
    const { entries, whole } = await readHelperArchive(project);
    expect(entries.map((entry) => entry.agent.id)).toEqual(['h1']);
    expect(whole).toBe(true);
    // Only the line before a mark was cut short; one further up is damage.
    const text = fs.readFileSync(helperArchivePath(project), 'utf-8');
    fs.writeFileSync(helperArchivePath(project), `damaged\n${text}`);
    expect((await readHelperArchive(project)).whole).toBe(false);
  });

  it('knows its helpers’ ids and sessions, also after more are added, and refuses to say while a line can’t be used', async () => {
    const ids = async () => { const { ids, sessionIds } = await archivedHelperIds(project); return [[...ids], [...sessionIds]]; };
    expect(await ids()).toEqual([[], []]);
    seed([row('lead'), gone('h1', { lastSessionId: 's2', sessionHistory: [{ sessionId: 's1' }] } as never), gone('h2')]);
    await archiveHelpers(project, ['h1']);
    expect(await ids()).toEqual([['h1'], ['s2', 's1']]);
    await archiveHelpers(project, ['h2']);
    expect(await ids()).toEqual([['h1', 'h2'], ['s2', 's1']]);
    const text = fs.readFileSync(helperArchivePath(project), 'utf-8');
    fs.writeFileSync(helperArchivePath(project), `damaged\n${text}`);
    expect((await readHelperArchive(project)).whole).toBe(false);
    await expect(archivedHelperIds(project)).rejects.toThrow('can’t be read completely');
  });

  it('takes nothing out of agents.json when the archive can’t be written', async () => {
    seed([row('lead'), gone('h1')]);
    const before = fs.readFileSync(agentsFile(), 'utf-8');
    fs.mkdirSync(helperArchivePath(project), { recursive: true });
    await expect(archiveHelpers(project, ['h1'])).rejects.toThrow();
    await flushAllAgentConfigs();
    expect(fs.readFileSync(agentsFile(), 'utf-8')).toBe(before);
    expect((await listDurable(project)).map((agent) => agent.id)).toEqual(['lead', 'h1']);
  });

  it('takes nothing from a list that dropped records it couldn’t use', async () => {
    seed([row('lead'), gone('h1'), { broken: true }]);
    const save = vi.fn(async () => {});
    expect(await takeDisposedRows(project, new Set(['h1']), save)).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps a record that changed while it was being saved', async () => {
    seed([row('lead'), gone('h1'), gone('h2')]);
    const taken = await takeDisposedRows(project, new Set(['h1', 'h2']), async () => {
      const h1 = (await listDurable(project)).find((agent) => agent.id === 'h1')!;
      h1.model = 'changed';
    });
    expect(taken).toEqual(['h2']);
    expect(saved().map((agent) => agent.id)).toEqual(['lead', 'h1']);
  });
});

describe('which deleted helpers may be archived', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z');
  const at = (ago: number) => new Date(now - ago).toISOString();
  const pick = (projects: Record<string, DurableAgentConfig[]>, complete = true) =>
    Object.fromEntries(archivableHelpers(Object.entries(projects).map(([projectPath, agents]) => ({ projectPath, agents })), complete, now));

  it('those deleted a week ago or earlier, and never any other agent', () => {
    expect(pick({
      '/a': [
        row('durable'), row('sleeping', { parentAgentId: 'durable' }),
        gone('exactly', { disposedAt: at(ARCHIVE_AFTER_MS) }), gone('younger', { disposedAt: at(ARCHIVE_AFTER_MS - 1) }),
        gone('unclear', { disposedAt: 'some day' }), gone('future', { disposedAt: at(-1000) }),
      ],
      '/b': [row('only')],
    })).toEqual({ '/a': ['exactly'] });
  });

  it('not one that an agent that stays names as its orchestrator, up the whole line and across projects', () => {
    expect(pick({
      '/a': [gone('top'), gone('middle', { parentAgentId: 'top' }), gone('free')],
      '/b': [row('live', { parentAgentId: 'middle', parentProjectPath: '/a' })],
    })).toEqual({ '/a': ['free'] });
    // With its helpers old enough too, all of them go.
    expect(pick({ '/a': [gone('top')], '/b': [gone('low', { parentAgentId: 'top', parentProjectPath: '/a' })] })).toEqual({ '/a': ['top'], '/b': ['low'] });
  });

  it('nor one that orchestrated, while a project can’t be read', () => {
    const rows = [gone('led', { orchestration: { orchestrate: true } } as never), gone('plain')];
    expect(pick({ '/a': rows }, false)).toEqual({ '/a': ['plain'] });
    expect(pick({ '/a': rows })).toEqual({ '/a': ['led', 'plain'] });
  });
});
