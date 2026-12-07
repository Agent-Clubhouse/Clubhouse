// Validate runs the Claude SDK and telemetry chunk guards in exactly one Linux
// job per run: the unit shards, or the copilot-sdk-chunk leg (#4725).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const WORKFLOW = read('.github/workflows/validate.yml');
const GUARDS = [
  { file: 'scripts/check-claude-sdk-chunk.test.ts', suite: 'Claude Agent SDK chunk' },
  { file: 'scripts/check-telemetry-chunk-size.test.ts', suite: 'telemetry chunk size' },
];

function workflowJob(id: string): string {
  const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
  expect(start, id).toBeGreaterThan(-1);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
}

function capture(text: string, pattern: RegExp): string[] {
  const match = pattern.exec(text);
  expect(match, String(pattern)).not.toBeNull();
  return (match as RegExpExecArray).slice(1);
}

const unitJob = workflowJob('unit-and-component');
const chunkJob = workflowJob('copilot-sdk-chunk');
const [skipCondition, namePattern] = capture(unitJob, /\$\{\{ ([^}]*?) && '--testNamePattern="([^"]+)"' \|\| '' \}\}/);
const [jobCondition] = capture(chunkJob, /\n {4}if: \$\{\{ (.*) \}\}\n/);
const [stepCondition, stepCommand] = capture(chunkJob, /- id: chunk-guards\n.*\n {8}if: \$\{\{ (.*) \}\}\n {8}run: (.*)\n/);

interface Run { event: string; e2e: 'true' | 'false'; os: 'Linux' | 'Windows' | 'macOS' }

// The operators and functions these conditions use mean the same in JavaScript.
function evaluate(expression: string, run: Run, osBuild = ['ubuntu-latest', 'windows-2022']): boolean {
  const context = {
    runner: { os: run.os },
    github: { event_name: run.event },
    needs: { changes: { result: 'success', outputs: { e2e: run.e2e, os_build: JSON.stringify(osBuild) } } },
    steps: { install: { outcome: 'success' } },
    cancelled: () => false,
    contains: (list: string[], item: string) => list.includes(item),
    fromJSON: (text: string) => JSON.parse(text) as unknown,
  };
  return Boolean(new Function(...Object.keys(context), `return (${expression});`)(...Object.values(context)));
}

const runs: Run[] = ['pull_request', 'push', 'workflow_dispatch', 'schedule'].flatMap(event =>
  (['true', 'false'] as const).flatMap(e2e =>
    (['Linux', 'Windows', 'macOS'] as const).map(os => ({ event, e2e, os }))));

describe('chunk guard routing in Validate', () => {
  it.each(runs)('$event, e2e=$e2e, $os: the shards skip only when the chunk leg runs the guards', run => {
    const moved = run.os === 'Linux' && run.e2e === 'true' && run.event !== 'schedule';
    expect(evaluate(skipCondition, run)).toBe(moved);
    expect(evaluate(jobCondition, run) && evaluate(stepCondition, run)).toBe(moved);
  });

  it('keeps the guards in the shards if the build matrix ever loses Linux', () => {
    const run: Run = { event: 'push', e2e: 'true', os: 'Linux' };
    expect(evaluate(skipCondition, run, ['windows-2022'])).toBe(false);
    expect(chunkJob).toContain('os: ${{ fromJSON(needs.changes.outputs.os_build) }}');
    // The plan always lists Linux first in the build matrix.
    expect(workflowJob('changes')).toContain('"os_build=[\\"ubuntu-latest\\"${WIN_BUILD}${MAC}]"');
  });

  it('skips exactly the two guard suites by their top-level describe name', () => {
    const pattern = new RegExp(namePattern);
    for (const { file, suite } of GUARDS) {
      const source = read(file);
      // One top-level suite holding every test, or part of the file would run twice.
      expect(source.match(/^(?:describe|it|test)\b/gm), file).toEqual(['describe']);
      expect(source, file).toContain(`describe.skipIf(!enabled)('${suite}'`);
      const titles = [...source.matchAll(/^ {2}it\('([^']+)'/gm)].map(match => match[1]);
      expect(titles.length, file).toBeGreaterThan(0);
      // Vitest matches the pattern against `suite > test`.
      for (const title of titles) expect(`${suite} > ${title}`).not.toMatch(pattern);
    }
    for (const name of [
      'Copilot SDK chunk leak rules > accepts a clean build',
      'telemetry chunk size limits > rounds up',
      'outer > telemetry chunk size > nested',
      'chunk guard routing in Validate > anything',
    ]) expect(name).toMatch(pattern);
  });

  it('has no other suite that the name filter would silently skip', () => {
    const titles = GUARDS.map(guard => guard.suite).join('|');
    const found = execFileSync('git', ['grep', '-lE', `describe[^'"\`]*['"\`](${titles})['"\`]`, '--', '*.test.ts', '*.test.tsx'], { cwd: ROOT, encoding: 'utf8' });
    expect(found.trim().split('\n').sort()).toEqual(GUARDS.map(guard => guard.file));
  });

  it('runs both files whole in the chunk leg, after its own check, with JUnit evidence', () => {
    expect(stepCommand).toBe(`npm test -- ${GUARDS.map(guard => guard.file).join(' ')} --reporter=default --reporter=junit --outputFile.junit=test-results.xml`);
    expect(chunkJob).toContain('- id: install\n        run: npm ci --foreground-scripts\n');
    expect(stepCondition).toContain("!cancelled() && steps.install.outcome == 'success'");
    expect(chunkJob.indexOf('- id: chunk-guards')).toBeGreaterThan(chunkJob.indexOf('check-copilot-sdk-chunk.mjs --static-only'));
    expect(chunkJob).toContain("if: ${{ (success() || failure()) && steps.chunk-guards.outcome != 'skipped' }}");
    expect(chunkJob).toContain('name: test-results-${{ matrix.os }}-chunk-guards\n          path: test-results.xml');
    expect(chunkJob).not.toContain('continue-on-error');
  });
});
