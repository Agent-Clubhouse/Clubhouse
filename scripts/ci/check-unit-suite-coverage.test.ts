import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import defaultConfig, { createUnitTestConfig } from '../../vitest.config';
import windowsUnitConfig from '../../vitest.windows-unit.config';
import { assertPartition, expectedHeavy } from './check-unit-suite-coverage.mjs';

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
  if (projectName === 'main') {
    return (file.startsWith('src/main/') || file.startsWith('scripts/')) && file.endsWith('.test.ts');
  }
  if (projectName === 'integration') {
    return file.startsWith('test/') && file.endsWith('.test.ts');
  }
  if (projectName === 'renderer') {
    return file.startsWith('src/renderer/') && (file.endsWith('.test.ts') || file.endsWith('.test.tsx'));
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
  it('keeps the static default export identical to test mode with all five projects', () => {
    const defProjects = projectMap(defaultConfig);
    const testProjects = projectMap(createUnitTestConfig('test'));
    expect([...defProjects.keys()]).toEqual(['main', 'renderer', 'shared', 'preload', 'integration']);
    expect([...testProjects.keys()]).toEqual([...defProjects.keys()]);
    for (const [name, proj] of defProjects) {
      expect(testProjects.get(name)?.test).toEqual(proj.test);
      expect(testProjects.get(name)?.resolve).toEqual(proj.resolve);
    }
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

  it('keeps Validate wired to unit-pool and every heavy Windows suite', () => {
    const unitJob = workflowJob('unit-and-component');
    expect(unitJob).toContain('--config vitest.windows-unit.config.ts --mode unit-pool');
    expect(unitJob).toContain('--shard=${{ matrix.shard }}/2');

    const heavyJob = workflowJob('unit-heavy-windows');
    const matrix = /\n\s+suite: \[([^\]]*)\]/.exec(heavyJob)?.[1];
    expect(matrix?.split(',').map((s) => s.trim())).toEqual(Object.keys(expectedHeavy));
    expect(heavyJob).toContain('--config vitest.windows-unit.config.ts --mode unit-heavy-${{ matrix.suite }}');
  });

  it('assertPartition accepts an exact partition and rejects overlaps or omissions', () => {
    expect(() => assertPartition(['a', 'b', 'c'], [['a', 'c'], ['b']], 'exact')).not.toThrow();
    expect(() => assertPartition(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']], 'overlap')).toThrow(/overlaps/);
    expect(() => assertPartition(['a', 'b', 'c'], [['a'], ['b']], 'missing')).toThrow(/cover every current project\/file/);
  });
});
