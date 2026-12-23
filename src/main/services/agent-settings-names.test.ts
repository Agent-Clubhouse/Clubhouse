import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { appLog } from './log-service';
import {
  InvalidEntryNameError,
  InvalidEntryPathError,
  deleteSkill,
  deleteSourceAgentTemplate,
  deleteSourceSkill,
  listSourceAgentTemplates,
  listSourceSkills,
  readSourceMissionContent,
  writeSourceAgentTemplateContent,
  writeSourceSkillContent,
} from './agent-settings-service';

const SENTINEL_CONTENT = 'SENTINEL_SECRET_CONTENT_DO_NOT_DISCLOSE_OR_MODIFY';
const ALT_SENTINEL_CONTENT = 'ALT_SENTINEL_CONTENT_INSIDE_ROOT';

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (current: string, prefix: string): void => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        out[rel] = `symlink:${fs.readlinkSync(full)}`;
      } else if (st.isDirectory()) {
        out[rel] = 'dir';
        walk(full, rel);
      } else {
        out[rel] = `file:${fs.readFileSync(full, 'utf-8')}`;
      }
    }
  };
  walk(dir, '');
  return out;
}

function trySymlink(target: string, linkPath: string, type: 'file' | 'dir'): boolean {
  try {
    fs.symlinkSync(target, linkPath, type === 'dir' && process.platform === 'win32' ? 'junction' : type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

function assertNoPathOrContentLeak(
  error: unknown,
  forbiddenFragments: string[],
): void {
  const errText = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const logText = JSON.stringify(vi.mocked(appLog).mock.calls);
  for (const fragment of forbiddenFragments) {
    if (!fragment) continue;
    expect(errText).not.toContain(fragment);
    expect(logText).not.toContain(fragment);
  }
}

describe('agent-settings-service name validation and containment', () => {
  let tmpRoot: string;
  let worktree: string;
  let project: string;
  let outsideDir: string;
  let outsideSkillFile: string;
  let outsideReadmeFile: string;
  let outsideSentinelFile: string;
  let forbiddenFragments: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-settings-names-'));
    worktree = path.join(tmpRoot, 'worktree');
    project = path.join(tmpRoot, 'project');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    outsideSkillFile = path.join(outsideDir, 'SKILL.md');
    outsideReadmeFile = path.join(outsideDir, 'README.md');
    outsideSentinelFile = path.join(outsideDir, 'sentinel.txt');
    fs.writeFileSync(outsideSkillFile, SENTINEL_CONTENT, 'utf-8');
    fs.writeFileSync(outsideReadmeFile, SENTINEL_CONTENT, 'utf-8');
    fs.writeFileSync(outsideSentinelFile, SENTINEL_CONTENT, 'utf-8');

    const realTmpRoot = fs.realpathSync(tmpRoot);
    forbiddenFragments = [
      tmpRoot,
      realTmpRoot,
      outsideDir,
      worktree,
      project,
      SENTINEL_CONTENT,
      ALT_SENTINEL_CONTENT,
    ];
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('legitimate names and missing-but-legitimate writes', () => {
    it.each([
      'code-review',
      'my_skill.v2',
      'lint-2026',
      'A1_b-2.c',
      'plugin-my-plugin-lint',
      'plugin-buddy-system-reviewer',
      'plugin-p1-check.v1',
    ])('supports full local and source lifecycle for valid name "%s"', async (name) => {
      const local = path.join(worktree, '.claude', 'skills', name);
      fs.mkdirSync(local, { recursive: true });
      await deleteSkill(worktree, name);
      expect(fs.existsSync(local)).toBe(false);

      // Missing-but-legitimate writes create missing parent folders cleanly.
      const sourceSkill = path.join(project, '.clubhouse', 'skills', name);
      await writeSourceSkillContent(project, name, `# Source skill ${name}`);
      expect(fs.readFileSync(path.join(sourceSkill, 'SKILL.md'), 'utf-8')).toBe(`# Source skill ${name}`);
      expect((await listSourceSkills(project)).map((s) => s.name)).toContain(name);

      await writeSourceSkillContent(project, name, `# Updated ${name}`);
      expect(fs.readFileSync(path.join(sourceSkill, 'SKILL.md'), 'utf-8')).toBe(`# Updated ${name}`);

      await deleteSourceSkill(project, name);
      expect(fs.existsSync(sourceSkill)).toBe(false);

      const template = path.join(project, '.clubhouse', 'agent-templates', name);
      await writeSourceAgentTemplateContent(project, name, `# Template ${name}`);
      expect(fs.readFileSync(path.join(template, 'README.md'), 'utf-8')).toBe(`# Template ${name}`);
      expect((await listSourceAgentTemplates(project)).map((t) => t.name)).toContain(name);

      await deleteSourceAgentTemplate(project, name);
      expect(fs.existsSync(template)).toBe(false);
    });

    it('treats deleting an absent valid skill or template as a no-op', async () => {
      const before = snapshotTree(outsideDir);
      await expect(deleteSkill(worktree, 'nonexistent-skill')).resolves.toBeUndefined();
      await expect(deleteSourceSkill(project, 'nonexistent-skill')).resolves.toBeUndefined();
      await expect(deleteSourceAgentTemplate(project, 'nonexistent-template')).resolves.toBeUndefined();
      expect(snapshotTree(outsideDir)).toEqual(before);
    });
  });

  describe('invalid names (traversal, plugin-prefixed traversal, separators, drives, controls)', () => {
    const INVALID_NAMES: Array<[string, string]> = [
      ['empty string', ''],
      ['whitespace only', '   '],
      ['current dir dot', '.'],
      ['parent dir dotdot', '..'],
      ['relative parent traversal', '../../../outside'],
      ['nested traversal', 'a/../../../../outside'],
      ['plugin-prefixed traversal', 'plugin-demo-/../../../../outside'],
      ['plugin-prefixed backslash traversal', 'plugin-demo-\\..\\..\\..\\outside'],
      ['forward slash subpath', 'sub/skill'],
      ['Windows backslash subpath', 'sub\\skill'],
      ['Windows traversal', '..\\..\\..\\outside'],
      ['POSIX absolute path', '/etc/passwd'],
      ['Windows drive absolute path', 'C:\\Windows\\System32'],
      ['Windows drive relative path', 'C:relative'],
      ['Windows UNC path', '\\\\server\\share\\skill'],
      ['NUL byte control char', 'skill\0name'],
      ['newline control char', 'skill\nname'],
      ['carriage return control char', 'skill\rname'],
      ['unit separator control char', 'skill\x1fname'],
      ['DEL control char', 'skill\x7fname'],
      ['leading dot hidden entry', '.hidden'],
      ['trailing dot', 'skill.'],
      ['trailing space', 'skill '],
      ['Windows reserved CON', 'CON'],
      ['Windows reserved nul.txt', 'nul.txt'],
    ];

    it.each(INVALID_NAMES)('rejects %s across all local and source skill/template operations without touching outside tree', async (_label, badName) => {
      // Seed valid roots so traversal would have a real base if unchecked.
      fs.mkdirSync(path.join(worktree, '.claude', 'skills'), { recursive: true });
      fs.mkdirSync(path.join(project, '.clubhouse', 'skills'), { recursive: true });
      fs.mkdirSync(path.join(project, '.clubhouse', 'agent-templates'), { recursive: true });
      fs.mkdirSync(path.join(project, '.clubhouse', 'missions'), { recursive: true });

      const beforeOutside = snapshotTree(outsideDir);
      const beforeTmpRoot = snapshotTree(tmpRoot);

      const ops: Array<[() => Promise<unknown>, 'skill' | 'agent template']> = [
        [() => deleteSkill(worktree, badName), 'skill'],
        [() => writeSourceSkillContent(project, badName, 'OVERWRITTEN'), 'skill'],
        [() => deleteSourceSkill(project, badName), 'skill'],
        [() => writeSourceAgentTemplateContent(project, badName, 'OVERWRITTEN'), 'agent template'],
        [() => deleteSourceAgentTemplate(project, badName), 'agent template'],
      ];

      for (const [op, kind] of ops) {
        vi.clearAllMocks();
        let caught: unknown;
        try {
          await op();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(InvalidEntryNameError);
        expect(caught).toBeInstanceOf(Error);
        expect(caught).toMatchObject({
          name: 'InvalidEntryNameError',
          kind,
          message: `Invalid ${kind} name.`,
        });
        assertNoPathOrContentLeak(caught, forbiddenFragments);
        expect(snapshotTree(outsideDir)).toEqual(beforeOutside);
      }

      if (badName !== '') {
        vi.clearAllMocks();
        const missionResult = await readSourceMissionContent(project, badName);
        expect(missionResult).toBe('');
        expect(appLog).toHaveBeenCalledWith(
          'core:agent-settings',
          'warn',
          'Skipped invalid mission identifier',
          { meta: { reason: 'invalid_name' } },
        );
        assertNoPathOrContentLeak('', [...forbiddenFragments, badName]);
      }

      expect(snapshotTree(tmpRoot)).toEqual(beforeTmpRoot);
    });

    it('rejects escaping defaultSkillsPath and defaultAgentsPath from .clubhouse/settings.json', async () => {
      fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
      fs.writeFileSync(
        path.join(project, '.clubhouse', 'settings.json'),
        JSON.stringify({
          defaults: {},
          quickOverrides: {},
          defaultSkillsPath: '../../outside',
          defaultAgentsPath: '../../outside',
        }),
        'utf-8',
      );
      const beforeOutside = snapshotTree(outsideDir);

      const expectInvalidPath = async (
        promise: Promise<unknown>,
        kind: 'skill' | 'agent template',
      ): Promise<void> => {
        let caught: unknown;
        try {
          await promise;
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(InvalidEntryPathError);
        expect(caught).toBeInstanceOf(Error);
        expect(caught).toMatchObject({
          name: 'InvalidEntryPathError',
          kind,
          message: `Invalid ${kind} path.`,
        });
      };

      await expectInvalidPath(writeSourceSkillContent(project, 'any-skill', 'OVERWRITTEN'), 'skill');
      await expectInvalidPath(deleteSourceSkill(project, 'any-skill'), 'skill');
      await expectInvalidPath(writeSourceAgentTemplateContent(project, 'any-tmpl', 'OVERWRITTEN'), 'agent template');
      await expectInvalidPath(deleteSourceAgentTemplate(project, 'any-tmpl'), 'agent template');

      expect(await listSourceSkills(project)).toEqual([]);
      expect(await listSourceAgentTemplates(project)).toEqual([]);
      expect(snapshotTree(outsideDir)).toEqual(beforeOutside);
    });
  });

  describe('symlink containment (outward, inward, and ancestor symlinks)', () => {
    it('refuses outward leaf symlinks on write without touching outside sentinel', async () => {
      const sourceSkillDir = path.join(project, '.clubhouse', 'skills', 'outward-leaf');
      const sourceTmplDir = path.join(project, '.clubhouse', 'agent-templates', 'outward-leaf');
      fs.mkdirSync(sourceSkillDir, { recursive: true });
      fs.mkdirSync(sourceTmplDir, { recursive: true });

      if (
        !trySymlink(outsideSkillFile, path.join(sourceSkillDir, 'SKILL.md'), 'file')
        || !trySymlink(outsideReadmeFile, path.join(sourceTmplDir, 'README.md'), 'file')
      ) {
        return; // Skipped on Windows without symlink privileges.
      }

      const beforeOutside = snapshotTree(outsideDir);
      const ops: Array<() => Promise<unknown>> = [
        () => writeSourceSkillContent(project, 'outward-leaf', 'OVERWRITTEN'),
        () => writeSourceAgentTemplateContent(project, 'outward-leaf', 'OVERWRITTEN'),
      ];

      for (const op of ops) {
        vi.clearAllMocks();
        let caught: unknown;
        try {
          await op();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        assertNoPathOrContentLeak(caught, forbiddenFragments);
      }

      expect(snapshotTree(outsideDir)).toEqual(beforeOutside);
      expect(fs.readFileSync(outsideSkillFile, 'utf-8')).toBe(SENTINEL_CONTENT);
      expect(fs.readFileSync(outsideReadmeFile, 'utf-8')).toBe(SENTINEL_CONTENT);
    });

    it('refuses outward directory symlinks on write and delete and omits them from list', async () => {
      const localRoot = path.join(worktree, '.claude', 'skills');
      const sourceSkillRoot = path.join(project, '.clubhouse', 'skills');
      const sourceTmplRoot = path.join(project, '.clubhouse', 'agent-templates');
      fs.mkdirSync(localRoot, { recursive: true });
      fs.mkdirSync(sourceSkillRoot, { recursive: true });
      fs.mkdirSync(sourceTmplRoot, { recursive: true });

      if (
        !trySymlink(outsideDir, path.join(localRoot, 'linked-out'), 'dir')
        || !trySymlink(outsideDir, path.join(sourceSkillRoot, 'linked-out'), 'dir')
        || !trySymlink(outsideDir, path.join(sourceTmplRoot, 'linked-out'), 'dir')
      ) {
        return; // Skipped on Windows without symlink privileges.
      }

      const beforeOutside = snapshotTree(outsideDir);
      const ops: Array<() => Promise<unknown>> = [
        () => deleteSkill(worktree, 'linked-out'),
        () => writeSourceSkillContent(project, 'linked-out', 'OVERWRITTEN'),
        () => deleteSourceSkill(project, 'linked-out'),
        () => writeSourceAgentTemplateContent(project, 'linked-out', 'OVERWRITTEN'),
        () => deleteSourceAgentTemplate(project, 'linked-out'),
      ];

      for (const op of ops) {
        vi.clearAllMocks();
        let caught: unknown;
        try {
          await op();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        assertNoPathOrContentLeak(caught, forbiddenFragments);
      }

      expect((await listSourceSkills(project)).map((s) => s.name)).toEqual([]);
      expect((await listSourceAgentTemplates(project)).map((t) => t.name)).toEqual([]);
      expect(snapshotTree(outsideDir)).toEqual(beforeOutside);
    });

    it('refuses inward symlinks (dir and leaf pointing inside the same root) without modifying target', async () => {
      const localRoot = path.join(worktree, '.claude', 'skills');
      const sourceSkillRoot = path.join(project, '.clubhouse', 'skills');
      const sourceTmplRoot = path.join(project, '.clubhouse', 'agent-templates');

      const localTargetDir = path.join(localRoot, 'real-skill');
      const sourceTargetDir = path.join(sourceSkillRoot, 'real-skill');
      const sourceTmplTargetDir = path.join(sourceTmplRoot, 'real-tmpl');

      fs.mkdirSync(localTargetDir, { recursive: true });
      fs.mkdirSync(sourceTargetDir, { recursive: true });
      fs.mkdirSync(sourceTmplTargetDir, { recursive: true });
      const leafAliasDir = path.join(sourceSkillRoot, 'leaf-alias');
      fs.mkdirSync(leafAliasDir);

      fs.writeFileSync(path.join(localTargetDir, 'SKILL.md'), ALT_SENTINEL_CONTENT, 'utf-8');
      fs.writeFileSync(path.join(sourceTargetDir, 'SKILL.md'), ALT_SENTINEL_CONTENT, 'utf-8');
      fs.writeFileSync(path.join(sourceTmplTargetDir, 'README.md'), ALT_SENTINEL_CONTENT, 'utf-8');

      if (
        !trySymlink(localTargetDir, path.join(localRoot, 'dir-alias'), 'dir')
        || !trySymlink(sourceTargetDir, path.join(sourceSkillRoot, 'dir-alias'), 'dir')
        || !trySymlink(sourceTmplTargetDir, path.join(sourceTmplRoot, 'dir-alias'), 'dir')
        || !trySymlink(path.join(sourceTargetDir, 'SKILL.md'), path.join(leafAliasDir, 'SKILL.md'), 'file')
      ) {
        return; // Skipped on Windows without symlink privileges.
      }

      const ops: Array<() => Promise<unknown>> = [
        () => deleteSkill(worktree, 'dir-alias'),
        () => writeSourceSkillContent(project, 'dir-alias', 'OVERWRITTEN'),
        () => writeSourceSkillContent(project, 'leaf-alias', 'OVERWRITTEN'),
        () => deleteSourceSkill(project, 'dir-alias'),
        () => writeSourceAgentTemplateContent(project, 'dir-alias', 'OVERWRITTEN'),
        () => deleteSourceAgentTemplate(project, 'dir-alias'),
      ];

      for (const op of ops) {
        vi.clearAllMocks();
        let caught: unknown;
        try {
          await op();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        assertNoPathOrContentLeak(caught, forbiddenFragments);
      }

      expect(fs.readFileSync(path.join(localTargetDir, 'SKILL.md'), 'utf-8')).toBe(ALT_SENTINEL_CONTENT);
      expect(fs.readFileSync(path.join(sourceTargetDir, 'SKILL.md'), 'utf-8')).toBe(ALT_SENTINEL_CONTENT);
      expect(fs.readFileSync(path.join(sourceTmplTargetDir, 'README.md'), 'utf-8')).toBe(ALT_SENTINEL_CONTENT);
      expect((await listSourceSkills(project)).map((s) => s.name).sort()).toEqual(['leaf-alias', 'real-skill']);
      expect((await listSourceAgentTemplates(project)).map((t) => t.name)).toEqual(['real-tmpl']);
    });

    it('refuses symlinked intended root (.claude/skills, .clubhouse/skills, .clubhouse/agent-templates)', async () => {
      const outsideNested = path.join(outsideDir, 'target-entry');
      fs.mkdirSync(outsideNested, { recursive: true });
      fs.writeFileSync(path.join(outsideNested, 'SKILL.md'), SENTINEL_CONTENT, 'utf-8');
      fs.writeFileSync(path.join(outsideNested, 'README.md'), SENTINEL_CONTENT, 'utf-8');

      fs.mkdirSync(path.join(worktree, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });

      if (
        !trySymlink(outsideDir, path.join(worktree, '.claude', 'skills'), 'dir')
        || !trySymlink(outsideDir, path.join(project, '.clubhouse', 'skills'), 'dir')
        || !trySymlink(outsideDir, path.join(project, '.clubhouse', 'agent-templates'), 'dir')
      ) {
        return; // Skipped on Windows without symlink privileges.
      }

      const beforeOutside = snapshotTree(outsideDir);
      const ops: Array<() => Promise<unknown>> = [
        () => deleteSkill(worktree, 'target-entry'),
        () => writeSourceSkillContent(project, 'target-entry', 'OVERWRITTEN'),
        () => deleteSourceSkill(project, 'target-entry'),
        () => writeSourceAgentTemplateContent(project, 'target-entry', 'OVERWRITTEN'),
        () => deleteSourceAgentTemplate(project, 'target-entry'),
      ];

      for (const op of ops) {
        vi.clearAllMocks();
        let caught: unknown;
        try {
          await op();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        assertNoPathOrContentLeak(caught, forbiddenFragments);
      }

      expect(await listSourceSkills(project)).toEqual([]);
      expect(await listSourceAgentTemplates(project)).toEqual([]);
      expect(snapshotTree(outsideDir)).toEqual(beforeOutside);
    });

    it('refuses symlinked intermediate ancestor (.claude, .clubhouse) and symlinked base directory', async () => {
      const outsideNested = path.join(outsideDir, 'skills', 'target-entry');
      fs.mkdirSync(outsideNested, { recursive: true });
      fs.writeFileSync(path.join(outsideNested, 'SKILL.md'), SENTINEL_CONTENT, 'utf-8');

      const outsideTmpl = path.join(outsideDir, 'agent-templates', 'target-entry');
      fs.mkdirSync(outsideTmpl, { recursive: true });
      fs.writeFileSync(path.join(outsideTmpl, 'README.md'), SENTINEL_CONTENT, 'utf-8');

      const symlinkWorktree = path.join(tmpRoot, 'symlink-worktree');
      const symlinkProject = path.join(tmpRoot, 'symlink-project');

      if (
        !trySymlink(outsideDir, path.join(worktree, '.claude'), 'dir')
        || !trySymlink(outsideDir, path.join(project, '.clubhouse'), 'dir')
        || !trySymlink(outsideDir, symlinkWorktree, 'dir')
        || !trySymlink(outsideDir, symlinkProject, 'dir')
      ) {
        return; // Skipped on Windows without symlink privileges.
      }

      const beforeOutside = snapshotTree(outsideDir);
      const ops: Array<() => Promise<unknown>> = [
        () => deleteSkill(worktree, 'target-entry'),
        () => writeSourceSkillContent(project, 'target-entry', 'OVERWRITTEN'),
        () => deleteSourceSkill(project, 'target-entry'),
        () => writeSourceAgentTemplateContent(project, 'target-entry', 'OVERWRITTEN'),
        () => deleteSourceAgentTemplate(project, 'target-entry'),
        () => writeSourceSkillContent(symlinkProject, 'new-skill', 'OVERWRITTEN'),
      ];

      for (const op of ops) {
        vi.clearAllMocks();
        let caught: unknown;
        try {
          await op();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        assertNoPathOrContentLeak(caught, forbiddenFragments);
      }

      expect(await listSourceSkills(project)).toEqual([]);
      expect(await listSourceAgentTemplates(project)).toEqual([]);
      expect(snapshotTree(outsideDir)).toEqual(beforeOutside);
    });

    it('returns empty string with sanitized warning for symlinked mission leaf or mission root without disclosing content', async () => {
      const outsideMissionFile = path.join(outsideDir, 'secret-mission.md');
      fs.writeFileSync(outsideMissionFile, SENTINEL_CONTENT, 'utf-8');

      // Case 1: symlinked mission leaf file inside real .clubhouse/missions
      const missionsDir = path.join(project, '.clubhouse', 'missions');
      fs.mkdirSync(missionsDir, { recursive: true });
      if (!trySymlink(outsideMissionFile, path.join(missionsDir, 'linked-mission.md'), 'file')) {
        return; // Skipped on Windows without symlink privileges.
      }

      const beforeOutside = snapshotTree(outsideDir);
      vi.clearAllMocks();
      expect(await readSourceMissionContent(project, 'linked-mission')).toBe('');
      expect(appLog).toHaveBeenCalledWith(
        'core:agent-settings',
        'warn',
        'Skipped invalid mission path',
        { meta: { reason: 'invalid_path' } },
      );
      assertNoPathOrContentLeak('', [...forbiddenFragments, 'linked-mission']);

      // Case 2: symlinked .clubhouse/missions root pointing to outsideDir
      const project2 = path.join(tmpRoot, 'project-symlink-missions-root');
      fs.mkdirSync(path.join(project2, '.clubhouse'), { recursive: true });
      if (!trySymlink(outsideDir, path.join(project2, '.clubhouse', 'missions'), 'dir')) {
        return; // Skipped on Windows without symlink privileges.
      }

      vi.clearAllMocks();
      expect(await readSourceMissionContent(project2, 'secret-mission')).toBe('');
      expect(appLog).toHaveBeenCalledWith(
        'core:agent-settings',
        'warn',
        'Skipped invalid mission path',
        { meta: { reason: 'invalid_path' } },
      );
      assertNoPathOrContentLeak('', [...forbiddenFragments, 'secret-mission']);
      expect(snapshotTree(outsideDir)).toEqual(beforeOutside);
    });
  });
});
