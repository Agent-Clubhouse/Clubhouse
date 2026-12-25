import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import defaultConfig, { createUnitTestConfig, ioProjectInclude, ioSocketFiles, rendererNodeFiles } from '../../vitest.config';
import windowsUnitConfig from '../../vitest.windows-unit.config';
import {
  assertIoFamilyInventory,
  assertPartition,
  expectedHeavy,
  hasRealGitEvidence,
  IO_SOCKET_FILES,
  listRepoTestFiles,
  selectProjectFiles,
} from './check-unit-suite-coverage.mjs';
import { classifyVitestProject, PROJECT_ORDER } from './unit-slow-files-report.mjs';

interface ProjectEntry {
  test: {
    name: string;
    include?: string[];
    exclude?: string[];
    setupFiles?: string[];
    environment?: string;
    testTimeout?: number;
    hookTimeout?: number;
  };
  resolve?: {
    alias?: Record<string, string>;
  };
}

interface UnitConfigShape {
  test?: {
    projects?: ProjectEntry[];
  };
}

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

function projectsOf(config: unknown): ProjectEntry[] {
  const projects = (config as UnitConfigShape).test?.projects;
  expect(Array.isArray(projects)).toBe(true);
  return projects ?? [];
}

function projectMap(config: unknown): Map<string, ProjectEntry> {
  return new Map(projectsOf(config).map((project) => [project.test.name, project]));
}

function heavyKeysFromConfig(mode: string): string[] {
  return projectsOf(createUnitTestConfig(mode))
    .flatMap((project) => (project.test.include ?? []).map((file) => `${project.test.name}:${file}`))
    .sort();
}

function matchesProjectDefault(projectName: string, file: string): boolean {
  if (projectName === 'io') {
    return file.startsWith('src/main/') && (file.endsWith('.git.test.ts') || IO_SOCKET_FILES.includes(file));
  }
  if (projectName === 'main') {
    return (
      (file.startsWith('src/main/') || file.startsWith('scripts/'))
      && file.endsWith('.test.ts')
      && !(file.startsWith('src/main/') && file.endsWith('.git.test.ts'))
      && !IO_SOCKET_FILES.includes(file)
    );
  }
  if (projectName === 'integration') {
    return file.startsWith('test/') && file.endsWith('.test.ts');
  }
  if (projectName === 'renderer') {
    return file.startsWith('src/renderer/') && (file.endsWith('.test.ts') || file.endsWith('.test.tsx'))
      && !rendererNodeFiles.includes(file);
  }
  if (projectName === 'renderer-node') {
    return rendererNodeFiles.includes(file);
  }
  if (projectName === 'shared') {
    return file.startsWith('src/shared/') && file.endsWith('.test.ts');
  }
  if (projectName === 'preload') {
    return file.startsWith('src/preload/') && file.endsWith('.test.ts');
  }
  return false;
}

function workflowJob(id: string): string {
  const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
  expect(start, id).toBeGreaterThan(-1);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
}

describe('Windows unit shard selection and inventory fixture (#4526)', () => {
  it('keeps the static default export identical to test mode with all projects including io and renderer-node', () => {
    const defProjects = projectMap(defaultConfig);
    const testProjects = projectMap(createUnitTestConfig('test'));
    expect([...defProjects.keys()]).toEqual(['main', 'io', 'renderer', 'renderer-node', 'shared', 'preload', 'integration']);
    expect([...testProjects.keys()]).toEqual([...defProjects.keys()]);
    for (const [name, proj] of defProjects) {
      expect(testProjects.get(name)?.test).toEqual(proj.test);
      expect(testProjects.get(name)?.resolve).toEqual(proj.resolve);
    }
  });

  it('gives io exact parity with main aliases/setup while preserving integration real ws', () => {
    const defProjects = projectMap(defaultConfig);
    const mainProj = defProjects.get('main');
    const ioProj = defProjects.get('io');
    const integrationProj = defProjects.get('integration');
    expect(mainProj).toBeDefined();
    expect(ioProj).toBeDefined();
    expect(integrationProj).toBeDefined();
    if (!mainProj || !ioProj || !integrationProj) return;

    expect(ioProj.test.include).toEqual(ioProjectInclude);
    expect(ioProj.test.environment).toBe(mainProj.test.environment);
    expect(ioProj.test.setupFiles).toEqual(mainProj.test.setupFiles);
    expect(ioProj.test.testTimeout).toBe(mainProj.test.testTimeout);
    expect(ioProj.test.hookTimeout).toBe(mainProj.test.hookTimeout);
    expect(ioProj.resolve?.alias).toEqual(mainProj.resolve?.alias);
    expect(ioProj.resolve?.alias?.ws).toBeDefined();
    expect(mainProj.resolve?.alias?.ws).toBeDefined();
    // integration must continue resolving real `ws` and keep its own setup boundary.
    expect(integrationProj.resolve?.alias?.ws).toBeUndefined();
    expect(integrationProj.test.setupFiles).toBeUndefined();
  });

  it('delegates vitest.windows-unit.config.ts modes directly to createUnitTestConfig', () => {
    const resolveWrapper = windowsUnitConfig as (env: { command: 'serve'; mode: string }) => ReturnType<typeof createUnitTestConfig>;
    for (const mode of ['test', 'unit-pool', 'unit-heavy-transfer', 'unit-heavy-producer']) {
      const fromWrapper = projectsOf(resolveWrapper({ command: 'serve', mode }));
      const fromBuilder = projectsOf(createUnitTestConfig(mode));
      expect(fromWrapper.map((p) => p.test), mode).toEqual(fromBuilder.map((p) => p.test));
      expect(fromWrapper.map((p) => p.resolve), mode).toEqual(fromBuilder.map((p) => p.resolve));
    }
  });

  it('keeps expectedHeavy sorted, disjoint, existing on disk, and in exact sync with vitest.config.ts', () => {
    const suites = Object.entries(expectedHeavy);
    expect(suites.length).toBeGreaterThan(0);

    const seen = new Set<string>();
    for (const [suite, expected] of suites) {
      expect(expected.length, suite).toBeGreaterThan(0);
      expect(expected, `${suite} must be UTF-16 sorted`).toEqual([...expected].sort());
      expect(heavyKeysFromConfig(`unit-heavy-${suite}`), suite).toEqual(expected);

      for (const entry of expected) {
        expect(seen.has(entry), `duplicate heavy entry ${entry}`).toBe(false);
        seen.add(entry);
        const sep = entry.indexOf(':');
        expect(sep).toBeGreaterThan(0);
        const projectName = entry.slice(0, sep);
        const file = entry.slice(sep + 1);
        expect(matchesProjectDefault(projectName, file), `${entry} must belong to its original project`).toBe(true);
        expect(existsSync(path.join(ROOT, file)), `${file} must exist on disk`).toBe(true);
      }
    }
  });

  it('excludes every heavy file from its original project in unit-pool and adds no extra exclusions', () => {
    const defProjects = projectMap(defaultConfig);
    const poolProjects = projectMap(createUnitTestConfig('unit-pool'));
    expect([...poolProjects.keys()]).toEqual([...defProjects.keys()]);

    const expectedByProject = new Map<string, string[]>();
    for (const entry of Object.values(expectedHeavy).flat()) {
      const sep = entry.indexOf(':');
      const projectName = entry.slice(0, sep);
      const file = entry.slice(sep + 1);
      const list = expectedByProject.get(projectName) ?? [];
      list.push(file);
      expectedByProject.set(projectName, list);
    }

    for (const [name, defProj] of defProjects) {
      const poolProj = poolProjects.get(name);
      expect(poolProj, name).toBeDefined();
      if (!poolProj) continue;
      expect(poolProj.test.include, name).toEqual(defProj.test.include);
      const defaultExclude = new Set(defProj.test.exclude ?? []);
      const addedExcludes = (poolProj.test.exclude ?? []).filter((pattern) => !defaultExclude.has(pattern)).sort();
      const expectedExcludes = (expectedByProject.get(name) ?? []).sort();
      expect(addedExcludes, `${name} unit-pool exclusions`).toEqual(expectedExcludes);
    }
  });

  it('preserves aliases, setupFiles, environment and timeouts across every mode', () => {
    const defProjects = projectMap(defaultConfig);
    for (const mode of ['unit-pool', 'unit-heavy-transfer', 'unit-heavy-producer']) {
      for (const proj of projectsOf(createUnitTestConfig(mode))) {
        const base = defProjects.get(proj.test.name);
        expect(base, `${mode}:${proj.test.name}`).toBeDefined();
        if (!base) continue;
        expect(proj.test.environment, `${mode}:${proj.test.name} environment`).toBe(base.test.environment);
        expect(proj.test.setupFiles, `${mode}:${proj.test.name} setupFiles`).toEqual(base.test.setupFiles);
        expect(proj.test.testTimeout, `${mode}:${proj.test.name} testTimeout`).toBe(base.test.testTimeout);
        expect(proj.test.hookTimeout, `${mode}:${proj.test.name} hookTimeout`).toBe(base.test.hookTimeout);
        expect(proj.resolve?.alias, `${mode}:${proj.test.name} alias`).toEqual(base.resolve?.alias);
      }
    }
  });

  it('partitions all tracked test files exactly once across default, unit-pool, and heavy modes and validates the covered io real-git family', () => {
    const repoTestFiles = listRepoTestFiles(ROOT);
    const defaultKeys = selectProjectFiles(projectsOf(defaultConfig), repoTestFiles);
    const poolKeys = selectProjectFiles(projectsOf(createUnitTestConfig('unit-pool')), repoTestFiles);
    const transferKeys = selectProjectFiles(projectsOf(createUnitTestConfig('unit-heavy-transfer')), repoTestFiles);
    const producerKeys = selectProjectFiles(projectsOf(createUnitTestConfig('unit-heavy-producer')), repoTestFiles);

    expect(defaultKeys.length).toBe(repoTestFiles.length);
    assertPartition(defaultKeys, [poolKeys, transferKeys, producerKeys], 'Windows pool + heavy partition');

    const ioFiles = assertIoFamilyInventory(defaultKeys, {
      allTestFiles: repoTestFiles,
      readSource: (file) => readFileSync(path.join(ROOT, file), 'utf8'),
      socketFiles: IO_SOCKET_FILES,
    });
    expect(ioFiles).toContain('src/main/services/agent-runtime/checkpoint-tracker.git.test.ts');
    expect(ioFiles).toContain('src/main/services/agent-runtime/checkpoints.git.test.ts');
    expect(ioFiles).toContain('src/main/services/agent-runtime/checkpoints.session-config.git.test.ts');
    expect(ioFiles).not.toContain('src/main/services/agent-runtime/checkpoint-fixture-lifetime.test.ts');
    expect(ioFiles).toContain('src/main/services/git-watcher.git.test.ts');
    expect(ioFiles).toContain('src/main/services/handoff-host-transfer.git.test.ts');
    expect(ioFiles).toContain('src/main/services/handoff-git-receive.git.test.ts');
    expect(ioFiles).toContain('src/main/services/handoff-secret-snapshot.git.test.ts');
    expect(ioFiles).toContain('src/main/services/handoff-snapshot-stream.git.test.ts');
    expect(ioFiles).toContain('src/main/services/agent-creation-defaults.git.test.ts');
    expect(ioFiles).toContain('src/main/services/agent-creation-gitignore.git.test.ts');
    expect(ioFiles).not.toContain('src/main/services/agent-creation.test.ts');
    expect(defaultKeys).toContain('io:src/main/services/agent-creation-defaults.git.test.ts');
    expect(defaultKeys).toContain('io:src/main/services/agent-creation-gitignore.git.test.ts');
    expect(defaultKeys).toContain('main:src/main/services/agent-creation.test.ts');
    expect(poolKeys).toContain('io:src/main/services/agent-creation-defaults.git.test.ts');
    expect(poolKeys).toContain('main:src/main/services/agent-creation.test.ts');
    expect(poolKeys).not.toContain('io:src/main/services/agent-runtime/checkpoints.git.test.ts');
    expect(poolKeys).not.toContain('io:src/main/services/git-watcher.git.test.ts');
    expect(poolKeys).not.toContain('io:src/main/services/handoff-host-transfer.git.test.ts');
    expect(poolKeys).not.toContain('io:src/main/services/handoff-git-receive.git.test.ts');
    expect(poolKeys).toContain('io:src/main/services/agent-runtime/checkpoint-tracker.git.test.ts');
    expect(poolKeys).toContain('io:src/main/services/agent-runtime/checkpoints.session-config.git.test.ts');
    expect(poolKeys).toContain('main:src/main/services/agent-runtime/checkpoint-fixture-lifetime.test.ts');
    expect(poolKeys).toContain('io:src/main/services/handoff-secret-snapshot.git.test.ts');
    expect(poolKeys).toContain('io:src/main/services/handoff-snapshot-stream.git.test.ts');
    expect(transferKeys).toContain('io:src/main/services/agent-runtime/checkpoints.git.test.ts');
    expect(transferKeys).toContain('io:src/main/services/handoff-host-transfer.git.test.ts');
    expect(producerKeys).toContain('io:src/main/services/git-watcher.git.test.ts');
    expect(producerKeys).toContain('io:src/main/services/handoff-git-receive.git.test.ts');
  });

  it('classifies exactly the eighteen reviewed real-socket suites into io once each and keeps them in the Windows pool (#4526)', () => {
    const reviewed = [
      'src/main/services/annex-host-availability-route.test.ts',
      'src/main/services/annex-server-agent-display.test.ts',
      'src/main/services/annex-server-canvas-group-routes.test.ts',
      'src/main/services/annex-server-controller-terminals.test.ts',
      'src/main/services/annex-server-file-system-routes.test.ts',
      'src/main/services/annex-server-group-project.test.ts',
      'src/main/services/annex-server-host-operations.test.ts',
      'src/main/services/annex-server-management-parity-routes.test.ts',
      'src/main/services/annex-server-parity-routes.test.ts',
      'src/main/services/annex-server-pinned-peer-identity.test.ts',
      'src/main/services/annex-server-snapshot-content.test.ts',
      'src/main/services/annex-server-snapshot-frames.test.ts',
      'src/main/services/cli-endpoint.test.ts',
      'src/main/services/clubhouse-mcp/bridge-env-auth.test.ts',
      'src/main/services/clubhouse-mcp/bridge-server.test.ts',
      'src/main/services/hook-server.test.ts',
      'src/main/services/html-preview-network.test.ts',
      'src/main/telemetry/telemetry-egress.test.ts',
    ];
    // One list feeds the Vitest config, this guard and the slow-file report.
    expect(IO_SOCKET_FILES).toEqual(reviewed);
    expect(ioSocketFiles).toEqual(IO_SOCKET_FILES);
    expect(ioProjectInclude).toEqual(['src/main/**/*.git.test.ts', ...IO_SOCKET_FILES]);

    const repoTestFiles = listRepoTestFiles(ROOT);
    const defaultKeys = selectProjectFiles(projectsOf(defaultConfig), repoTestFiles);
    const poolKeys = selectProjectFiles(projectsOf(createUnitTestConfig('unit-pool')), repoTestFiles);
    const transferKeys = selectProjectFiles(projectsOf(createUnitTestConfig('unit-heavy-transfer')), repoTestFiles);
    const producerKeys = selectProjectFiles(projectsOf(createUnitTestConfig('unit-heavy-producer')), repoTestFiles);
    const heavyKeys = Object.values(expectedHeavy).flat();
    for (const file of reviewed) {
      expect(existsSync(path.join(ROOT, file)), `${file} must exist on disk`).toBe(true);
      // Exactly once in standard discovery, and only as io: never also in main.
      expect(defaultKeys.filter((key) => key.endsWith(`:${file}`)), file).toEqual([`io:${file}`]);
      expect(poolKeys.filter((key) => key.endsWith(`:${file}`)), file).toEqual([`io:${file}`]);
      expect(classifyVitestProject(file), file).toBe('io');
      // These suites are not isolated heavy files: the pooled shards keep them, the heavy jobs do not.
      expect(heavyKeys.some((key) => key.endsWith(`:${file}`)), file).toBe(false);
      expect(transferKeys.some((key) => key.endsWith(`:${file}`)), file).toBe(false);
      expect(producerKeys.some((key) => key.endsWith(`:${file}`)), file).toBe(false);
    }
    const ioKeys = defaultKeys.filter((key) => key.startsWith('io:'));
    expect(ioKeys.filter((key) => !key.endsWith('.git.test.ts')).map((key) => key.slice(3))).toEqual(reviewed);
  });

  it('rejects an omitted, misplaced, stray or malformed real-socket io file without loosening the git guard (#4526)', () => {
    const socket = ['src/main/services/cli-endpoint.test.ts', 'src/main/services/hook-server.test.ts'];
    const gitFile = 'src/main/services/git-watcher.git.test.ts';
    const readSource = (file: string) => (
      file === gitFile ? "import { execFileSync } from 'child_process';\nexecFileSync('git', ['status']);" : "import { describe } from 'vitest';"
    );
    const valid = [`io:${gitFile}`, ...socket.map((file) => `io:${file}`), 'main:src/main/services/annex-server.test.ts'];
    const allTestFiles = [gitFile, ...socket, 'src/main/services/annex-server.test.ts'];

    // Listed files need no real-git evidence and are returned with the git files.
    expect(assertIoFamilyInventory(valid, { allTestFiles, readSource, socketFiles: socket })).toEqual([socket[0], gitFile, socket[1]]);

    // Omission: a listed file is not in io at all.
    expect(() => assertIoFamilyInventory(valid.filter((key) => key !== `io:${socket[1]}`), { readSource, socketFiles: socket }))
      .toThrow(/Covered socket file .* was omitted from project io/);
    // Misclassification: a listed file landed in main.
    expect(() => assertIoFamilyInventory([`io:${gitFile}`, `io:${socket[0]}`, `main:${socket[1]}`], { readSource, socketFiles: socket }))
      .toThrow(/Covered socket file .* must belong to project io, found in main/);
    // Overlap: a listed file selected by both projects.
    expect(() => assertIoFamilyInventory([...valid, `main:${socket[0]}`], { readSource, socketFiles: socket }))
      .toThrow(/Duplicate project assignment/);
    // Stray: an io file that is neither git-family nor listed, with or without the list.
    expect(() => assertIoFamilyInventory([...valid, 'io:src/main/services/annex-server.test.ts'].filter((key) => key !== 'main:src/main/services/annex-server.test.ts'), { readSource, socketFiles: socket }))
      .toThrow(/without matching covered family/);
    expect(() => assertIoFamilyInventory(valid, { readSource }))
      .toThrow(/without matching covered family/);
    // A non-listed io file with no real-git evidence is still rejected (the list does not exempt it).
    expect(() => assertIoFamilyInventory([`io:${gitFile}`, ...socket.map((file) => `io:${file}`), 'io:src/main/services/mocked-only.git.test.ts'], { readSource, socketFiles: socket }))
      .toThrow(/does not show real git execution evidence/);
    // Malformed list: duplicate, unsorted, git-suffixed, outside src/main, or not on disk.
    expect(() => assertIoFamilyInventory(valid, { readSource, socketFiles: [socket[0], socket[0]] })).toThrow(/duplicate paths/);
    expect(() => assertIoFamilyInventory(valid, { readSource, socketFiles: [socket[1], socket[0]] })).toThrow(/UTF-16 sorted/);
    expect(() => assertIoFamilyInventory(valid, { readSource, socketFiles: [gitFile] })).toThrow(/outside the \*\.git\.test\.ts family/);
    expect(() => assertIoFamilyInventory(valid, { readSource, socketFiles: ['test/annex-v2/fake-member.test.ts'] })).toThrow(/must be a src\/main/);
    expect(() => assertIoFamilyInventory([...valid, 'io:src/main/services/gone.test.ts'], { allTestFiles, readSource, socketFiles: [...socket, 'src/main/services/gone.test.ts'].sort() }))
      .toThrow(/does not exist as a test file/);
  });

  it('rejects planted omissions, misclassifications, overlaps, and non-git strays in the io inventory guard', () => {
    const validEntries = [
      'io:src/main/services/agent-runtime/checkpoints.git.test.ts',
      'io:src/main/services/git-watcher.git.test.ts',
      'io:src/main/services/handoff-host-transfer.git.test.ts',
      'main:src/main/services/agent-runtime/checkpoint-fixture-lifetime.test.ts',
      'main:src/main/services/annex-server.test.ts',
      'main:src/main/services/handoff-host.test.ts',
    ];
    const sources: Record<string, string> = {
      'src/main/services/agent-runtime/checkpoints.git.test.ts': "import { execFileSync } from 'child_process';\nexecFileSync('git', ['init']);",
      'src/main/services/agent-runtime/checkpoint-fixture-lifetime.test.ts': "import { describe } from 'vitest';\nimport { CheckpointFixtureLifetime } from '../../../../test/checkpoint-fixture-lifetime';",
      'src/main/services/git-watcher.git.test.ts': "import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['status']);",
      'src/main/services/handoff-host-transfer.git.test.ts': "import { execFile } from 'child_process';\npromisify(execFile)('git', ['init']);",
      'src/main/services/handoff-apply.git.test.ts': "import { execFile } from 'child_process';\nconst exec = promisify(execFile);\nexec('git', ['status']);",
      'src/main/services/handoff-host.test.ts': "import { describe } from 'vitest';\nconst note = \"execFileSync('git', ['status'])\";",
      'src/main/services/annex-server.test.ts': "import { describe } from 'vitest';",
    };
    const readRealGit = (file: string) => sources[file] ?? "import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['status']);";

    expect(
      assertIoFamilyInventory(validEntries, {
        allTestFiles: [
          'src/main/services/agent-runtime/checkpoints.git.test.ts',
          'src/main/services/agent-runtime/checkpoint-fixture-lifetime.test.ts',
          'src/main/services/git-watcher.git.test.ts',
          'src/main/services/handoff-host-transfer.git.test.ts',
          'src/main/services/annex-server.test.ts',
          'src/main/services/handoff-host.test.ts',
        ],
        readSource: readRealGit,
      }),
    ).toEqual([
      'src/main/services/agent-runtime/checkpoints.git.test.ts',
      'src/main/services/git-watcher.git.test.ts',
      'src/main/services/handoff-host-transfer.git.test.ts',
    ]);

    // Positive controls: direct execFileSync, promisify(execFile), promisified exec, and test/git-fixture imports.
    expect(hasRealGitEvidence(sources['src/main/services/agent-runtime/checkpoints.git.test.ts'])).toBe(true);
    expect(hasRealGitEvidence(sources['src/main/services/git-watcher.git.test.ts'])).toBe(true);
    expect(hasRealGitEvidence(sources['src/main/services/handoff-host-transfer.git.test.ts'])).toBe(true);
    expect(hasRealGitEvidence(sources['src/main/services/handoff-apply.git.test.ts'])).toBe(true);
    expect(hasRealGitEvidence("import { copyGitFixture } from '../../../test/git-fixture';")).toBe(true);

    // Negative controls: fake-producer checkpoint sibling, string literals without child_process/fixture import, and non-git binaries must not match.
    expect(hasRealGitEvidence(sources['src/main/services/agent-runtime/checkpoint-fixture-lifetime.test.ts'])).toBe(false);
    expect(hasRealGitEvidence(sources['src/main/services/handoff-host.test.ts'])).toBe(false);
    expect(hasRealGitEvidence("import { execFile } from 'child_process';\nconst exec = promisify(execFile);\nexec('icacls.exe', ['/grant']);")).toBe(false);

    // Planted omission: covered *.git.test.ts file exists on disk but is omitted from io discovery.
    expect(() => assertIoFamilyInventory(validEntries, {
      allTestFiles: [
        'src/main/services/agent-runtime/checkpoints.git.test.ts',
        'src/main/services/agent-runtime/checkpoint-fixture-lifetime.test.ts',
        'src/main/services/git-watcher.git.test.ts',
        'src/main/services/handoff-host-transfer.git.test.ts',
        'src/main/services/annex-server.test.ts',
        'src/main/services/handoff-host.test.ts',
        'scripts/ci/unclassified.git.test.ts',
      ],
      readSource: readRealGit,
    })).toThrow(/omitted from project io/);

    // Planted misclassification: covered *.git.test.ts file landed in main instead of io.
    expect(() => assertIoFamilyInventory([
      'io:src/main/services/git-watcher.git.test.ts',
      'main:src/main/services/leaked.git.test.ts',
    ], { readSource: readRealGit })).toThrow(/must belong to project io/);

    // Planted family-scoped leak: real-git handoff-*.test.ts file left in main instead of *.git.test.ts in io.
    expect(() => assertIoFamilyInventory([
      'io:src/main/services/git-watcher.git.test.ts',
      'main:src/main/services/handoff-leaked.test.ts',
    ], {
      readSource: (file) => (
        file === 'src/main/services/handoff-leaked.test.ts'
          ? "import { execFile } from 'child_process';\nconst exec = promisify(execFile);\nawait exec('git', ['init']);"
          : readRealGit(file)
      ),
    })).toThrow(/Real-git handoff suite .* must be classified as \*\.git\.test\.ts in project io/);

    // Planted family-scoped leak: real-git agent-runtime/checkpoint*.test.ts file left in main instead of *.git.test.ts in io.
    expect(() => assertIoFamilyInventory([
      'io:src/main/services/git-watcher.git.test.ts',
      'main:src/main/services/agent-runtime/checkpoint-leaked.test.ts',
    ], {
      readSource: (file) => (
        file === 'src/main/services/agent-runtime/checkpoint-leaked.test.ts'
          ? "import { execFileSync } from 'child_process';\nexecFileSync('git', ['status']);"
          : readRealGit(file)
      ),
    })).toThrow(/Real-git checkpoint suite .* must be classified as \*\.git\.test\.ts in project io/);

    // Planted family-scoped leak: real-git agent-creation*.test.ts file left in main instead of *.git.test.ts in io.
    expect(() => assertIoFamilyInventory([
      'io:src/main/services/git-watcher.git.test.ts',
      'main:src/main/services/agent-creation-leaked.test.ts',
    ], {
      readSource: (file) => (
        file === 'src/main/services/agent-creation-leaked.test.ts'
          ? "import { execFileSync } from 'child_process';\nexecFileSync('git', ['init']);"
          : readRealGit(file)
      ),
    })).toThrow(/Real-git agent-creation suite .* must be classified as \*\.git\.test\.ts in project io/);

    // Family controls: the mocked sibling (child_process import + mock, no real git call), a sibling that only
    // mentions git in text, and a similarly named file outside the family must stay in main without failing.
    const agentCreationControls: Record<string, string> = {
      'src/main/services/agent-creation.test.ts': "import { vi } from 'vitest';\nvi.mock('child_process', () => ({\n  execFile: vi.fn((_file: string, args: string[], opts: object, cb: () => void) => cb()),\n}));\nimport { execFile } from 'child_process';\nexpect(vi.mocked(execFile).mock.calls[0][0]).toBe('git');",
      'src/main/services/agent-creation-notes.test.ts': "const note = \"execFileSync('git', ['worktree', 'add'])\";\nconst other = 'git init';",
      'src/main/services/agent-creation-service-extra.test.ts': "import { vi } from 'vitest';\nvi.mock('child_process');\nconst msg = 'git worktree add failed';",
      'src/main/services/agent-creations.test.ts': "import { execFileSync } from 'child_process';\nexecFileSync('git', ['init']);",
    };
    expect(assertIoFamilyInventory([
      'io:src/main/services/agent-creation-defaults.git.test.ts',
      ...Object.keys(agentCreationControls).map((file) => `main:${file}`),
    ], {
      readSource: (file) => agentCreationControls[file] ?? readRealGit(file),
    })).toEqual(['src/main/services/agent-creation-defaults.git.test.ts']);
    expect(hasRealGitEvidence(agentCreationControls['src/main/services/agent-creation.test.ts'])).toBe(false);

    // Scoped-guard control: real-git suites outside the covered handoff/checkpoint families are not swept globally.
    expect(assertIoFamilyInventory([
      'io:src/main/services/git-watcher.git.test.ts',
      'main:src/main/services/agent-runtime/unrelated.test.ts',
    ], {
      readSource: (file) => (
        file === 'src/main/services/agent-runtime/unrelated.test.ts'
          ? "import { execFileSync } from 'child_process';\nexecFileSync('git', ['status']);"
          : readRealGit(file)
      ),
    })).toEqual(['src/main/services/git-watcher.git.test.ts']);

    // Planted overlap: file discovered by both main and io.
    expect(() => assertIoFamilyInventory([
      'io:src/main/services/git-watcher.git.test.ts',
      'main:src/main/services/git-watcher.git.test.ts',
    ], { readSource: readRealGit })).toThrow(/Duplicate project assignment/);

    // Planted stray: non-covered filename placed in io.
    expect(() => assertIoFamilyInventory([
      'io:src/main/services/pure-unit.test.ts',
    ], { readSource: readRealGit })).toThrow(/without matching covered family/);

    // Planted fake-I/O file in io: matches filename suffix but does not spawn real git.
    expect(() => assertIoFamilyInventory([
      'io:src/main/services/mocked-only.git.test.ts',
    ], { readSource: () => "vi.mock('child_process');" })).toThrow(/does not show real git execution evidence/);

    // Planted string-literal fake-I/O file in io: mentions git exec in text without importing child_process/git-fixture.
    expect(() => assertIoFamilyInventory([
      'io:src/main/services/string-only.git.test.ts',
    ], { readSource: () => "const example = \"execFileSync('git', ['status'])\";" })).toThrow(/does not show real git execution evidence/);

    // End-to-end planted config omission: excluding a covered file from io must fail the guard.
    const plantedFiles = ['src/main/services/git-watcher.git.test.ts', 'src/main/services/planted-omission.git.test.ts'];
    const brokenIoProjects = projectsOf(defaultConfig).map((proj) => (
      proj.test.name === 'io'
        ? { ...proj, test: { ...proj.test, exclude: [...(proj.test.exclude ?? []), 'src/main/services/planted-omission.git.test.ts'] } }
        : proj
    ));
    expect(() => assertIoFamilyInventory(selectProjectFiles(brokenIoProjects, plantedFiles), {
      allTestFiles: plantedFiles,
      readSource: readRealGit,
    })).toThrow(/omitted from project io/);
  });

  it('keeps Validate wired to unit-pool and every heavy Windows suite', () => {
    const unitJob = workflowJob('unit-and-component');
    expect(unitJob).toContain('--config vitest.windows-unit.config.ts --mode unit-pool');
    expect(unitJob).toContain("--shard=${{ matrix.shard }}/${{ matrix.os == 'ubuntu-latest' && 4 || 2 }}");
    expect(unitJob).toContain('shard: [1, 2, 3, 4]');
    for (const os of ['windows-latest', 'macos-latest']) {
      for (const shard of [3, 4]) {
        expect(unitJob).toContain(`- { os: ${os}, shard: ${shard} }`);
      }
    }
    expect(unitJob).not.toContain('{ os: ubuntu-latest, shard:');

    const heavyJob = workflowJob('unit-heavy-windows');
    const matrix = /\n\s+suite: \[([^\]]*)\]/.exec(heavyJob)?.[1];
    expect(matrix?.split(',').map((s) => s.trim())).toEqual(Object.keys(expectedHeavy));
    expect(heavyJob).toContain('--config vitest.windows-unit.config.ts --mode unit-heavy-${{ matrix.suite }}');
  });

  it('keeps npm run test:unit covering main, io, and shared and keeps nightly reporter project attribution in sync', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    const testUnit = pkg.scripts?.['test:unit'] ?? '';
    const selectedProjects = [...testUnit.matchAll(/--project\s+([a-z0-9_-]+)/g)].map((m) => m[1]);
    const configuredProjects = new Set(projectMap(defaultConfig).keys());
    expect(selectedProjects).toEqual(['main', 'io', 'shared']);
    for (const name of selectedProjects) {
      expect(configuredProjects.has(name), `test:unit references unknown project ${name}`).toBe(true);
    }

    expect(PROJECT_ORDER).toEqual([...projectMap(defaultConfig).keys(), 'unknown']);
    const repoTestFiles = listRepoTestFiles(ROOT);
    const defaultKeys = selectProjectFiles(projectsOf(defaultConfig), repoTestFiles);
    const reporterKeys = repoTestFiles.map((file) => `${classifyVitestProject(file)}:${file}`).sort();
    expect(reporterKeys).toEqual(defaultKeys);

    const testComponents = pkg.scripts?.['test:components'] ?? '';
    const componentProjects = [...testComponents.matchAll(/--project\s+([a-z0-9_-]+)/g)].map((m) => m[1]);
    expect(componentProjects).toEqual(['renderer', 'renderer-node']);
  });

  it('keeps renderer-node-suites.json sorted, duplicate-free, existing, and disjoint from jsdom renderer suites', () => {
    expect(rendererNodeFiles.length).toBeGreaterThan(0);
    expect([...rendererNodeFiles].sort()).toEqual(rendererNodeFiles);
    expect(new Set(rendererNodeFiles).size).toBe(rendererNodeFiles.length);
    for (const file of rendererNodeFiles) {
      expect(file, `${file} must be a renderer .test.ts suite`).toMatch(/^src\/renderer\/.*\.test\.ts$/);
      expect(file).not.toContain('plugin-api-version-contracts');
      expect(existsSync(path.join(ROOT, file)), `${file} must exist on disk`).toBe(true);
      expect(classifyVitestProject(file), file).toBe('renderer-node');
    }
  });

  it('assertPartition accepts an exact partition and rejects overlaps or omissions', () => {
    expect(() => assertPartition(['a', 'b', 'c'], [['a', 'c'], ['b']], 'exact')).not.toThrow();
    expect(() => assertPartition(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']], 'overlap')).toThrow(/overlaps/);
    expect(() => assertPartition(['a', 'b', 'c'], [['a'], ['b']], 'missing')).toThrow(/cover every current project\/file/);
  });
});
