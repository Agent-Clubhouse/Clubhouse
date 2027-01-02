/** Issue #4473 Stage 5: agent-config resolves agent-icons through base-dir with no direct electron import. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const state = vi.hoisted(() => ({ baseDir: '' }));
const getBaseDirPathMock = vi.hoisted(() => vi.fn(() => state.baseDir));

vi.mock('./base-dir', () => ({ getBaseDirPath: getBaseDirPathMock }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { app } from 'electron';
import { clearAgentConfigCache, saveAgentIcon, updateDurable } from './agent-config';

const SERVICES_DIR = __dirname;
const AGENT_STORE_MODULES = [
  'agent-config.ts',
  'agent-config-store.ts',
  'agent-config-queries.ts',
  'agent-config-reader.ts',
  'agent-config-flush.ts',
  'agent-config-watch.ts',
  'agent-config-cache.ts',
  'agents-file.ts',
  'agent-ids.ts',
  'agent-icon-files.ts',
  'icon-folder.ts',
  'icon-cleanup.ts',
];

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lJkAAAAASUVORK5CYII=', 'base64');
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString('base64')}`;

describe('agent-config icon directory via base-dir (#4473 Stage 5)', () => {
  let root: string;
  let projectPath: string;
  let agentsFile: string;
  let decoyIconsDir: string;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-icon-dir-')));
    state.baseDir = path.join(root, 'custom-base');
    projectPath = path.join(root, 'project');
    agentsFile = path.join(projectPath, '.clubhouse', 'agents.json');
    decoyIconsDir = path.join(app.getPath('home'), app.isPackaged ? '.clubhouse' : '.clubhouse-dev', 'agent-icons');
    fs.mkdirSync(path.dirname(agentsFile), { recursive: true });
    fs.mkdirSync(path.join(state.baseDir, 'agent-icons'), { recursive: true });
    getBaseDirPathMock.mockClear();
  });

  afterEach(() => {
    clearAgentConfigCache();
    removeTestTempDirSync(root);
    fs.rmSync(path.join(decoyIconsDir, 'a1.old.png'), { force: true });
  });

  it('has zero direct electron imports in agent-config.ts and the agents store modules', () => {
    const electronImportPattern = /(?:from\s+['"]electron['"]|import\s*\(\s*['"]electron['"]\s*\)|require\s*\(\s*['"]electron['"]\s*\))/;
    for (const file of AGENT_STORE_MODULES) {
      const source = fs.readFileSync(path.join(SERVICES_DIR, file), 'utf8');
      expect(source, `${file} should not directly import electron`).not.toMatch(electronImportPattern);
    }
  });

  it('stages and cleans up agent icons under getBaseDirPath()/agent-icons instead of electron.app home', async () => {
    const baseIconsDir = path.join(state.baseDir, 'agent-icons');
    const oldIcon = 'a1.old.png';
    const oldIconFile = path.join(baseIconsDir, oldIcon);
    fs.writeFileSync(oldIconFile, PNG_1X1);

    // Put a decoy with the same filename under electron's home path to prove cleanup never targets it.
    fs.mkdirSync(decoyIconsDir, { recursive: true });
    const decoyIconFile = path.join(decoyIconsDir, oldIcon);
    fs.writeFileSync(decoyIconFile, PNG_1X1);

    fs.writeFileSync(agentsFile, JSON.stringify([{ id: 'a1', name: 'Agent', color: 'indigo', icon: oldIcon }]));

    const firstSaved = await saveAgentIcon(projectPath, 'a1', PNG_DATA_URL);
    expect(fs.existsSync(path.join(baseIconsDir, firstSaved))).toBe(true);
    // Still referenced by agents.json.bak after the first replacement.
    expect(fs.existsSync(oldIconFile)).toBe(true);
    expect(getBaseDirPathMock).toHaveBeenCalled();

    // Clearing the icon rotates agents.json.bak to firstSaved, leaving oldIcon unreferenced in both files.
    await updateDurable(projectPath, 'a1', { icon: null });
    expect(fs.existsSync(oldIconFile)).toBe(false);
    expect(fs.existsSync(path.join(baseIconsDir, firstSaved))).toBe(true);
    expect(fs.existsSync(decoyIconFile)).toBe(true);
  });

  it('does not query base-dir on non-icon identity updates', async () => {
    fs.writeFileSync(agentsFile, JSON.stringify([{ id: 'a1', name: 'Old', color: 'indigo' }]));
    await updateDurable(projectPath, 'a1', { name: 'New', color: 'emerald' });
    expect(getBaseDirPathMock).not.toHaveBeenCalled();
  });
});
