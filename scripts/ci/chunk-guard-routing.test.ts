// Validate runs the Claude SDK, telemetry and voice chunk guards in one Linux job per
// run: the unit shards, or the Copilot SDK chunk leg (#4725), which checks the
// main bundle Build app made (#5453).
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { removeTestTempDir } from '../../test/temp-dir';
import { chunkGuardEnabled } from '../chunk-guard-enabled';
import { classify } from './classify-changes.mjs';

const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const WORKFLOW = read('.github/workflows/validate.yml');
const OVERRIDE = 'CLUBHOUSE_CHECK_CLAUDE_SDK_CHUNK';
const FACTS_FROM_BUILD = "CLUBHOUSE_MAIN_BUNDLE_FACTS: ${{ steps.facts.outcome == 'success' && format('{0}/main-bundle-facts/main-bundle-facts.json', runner.temp) || '' }}";

describe('chunkGuardEnabled', () => {
  it.each(['linux', 'win32', 'darwin'])('on %s keeps the default and override unless delegated', platform => {
    expect(chunkGuardEnabled(OVERRIDE, platform, {})).toBe(platform === 'linux');
    expect(chunkGuardEnabled(OVERRIDE, platform, { [OVERRIDE]: '1' })).toBe(true);
    for (const off of ['', '0', undefined]) {
      expect(chunkGuardEnabled(OVERRIDE, platform, { CLUBHOUSE_CHUNK_GUARDS_DELEGATED: off })).toBe(platform === 'linux');
    }
    // Delegated wins over the override, so a shard can't run a guard a second time.
    expect(chunkGuardEnabled(OVERRIDE, platform, { CLUBHOUSE_CHUNK_GUARDS_DELEGATED: '1', [OVERRIDE]: '1' })).toBe(false);
  });

  it.each([
    ['scripts/check-claude-sdk-chunk.test.ts', OVERRIDE],
    ['scripts/check-telemetry-chunk-size.test.ts', 'CLUBHOUSE_CHECK_TELEMETRY_CHUNKS'],
    ['scripts/check-voice-chunk.test.ts', 'CLUBHOUSE_CHECK_VOICE_CHUNK'],
  ])('decides whether %s runs', (file, override) => {
    expect(read(file)).toContain(`const enabled = chunkGuardEnabled('${override}');\n\ndescribe.skipIf(!enabled)(`);
  });
});

describe('chunk guard delegation in the Plan step', () => {
  const outFunction = /^ {10}(out\(\) \{.*\})$/m.exec(WORKFLOW)?.[1];
  const begin = WORKFLOW.indexOf('# BEGIN chunk guard delegation');
  const end = WORKFLOW.indexOf('# END chunk guard delegation');
  const block = WORKFLOW.slice(begin, end).split('\n').map(line => line.replace(/^ {10}/, '')).join('\n');
  const source = `e2e=${classify(['src/main/index.ts']).e2e}`;
  const unitOnly = `e2e=${classify(['src/main/index.test.ts']).e2e}`;

  it.skipIf(process.platform === 'win32').each([
    ['pull_request', source, 'true'],
    ['push', source, 'true'],
    ['workflow_dispatch', 'e2e=true', 'true'],
    ['schedule', 'e2e=true', 'true'],
    ['pull_request', unitOnly, 'false'],
    ['push', unitOnly, 'false'],
    ['push', '', 'false'],
  ])('%s with "%s" delegates: %s', async (event, planned, delegated) => {
    expect(begin).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(begin);
    expect(outFunction).toBeDefined();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chunk-guard-plan-'));
    try {
      const output = path.join(dir, 'output');
      writeFileSync(output, `${planned}\n`);
      const result = spawnSync('bash', ['-c', `set -euo pipefail\n${outFunction}\n${block}`], {
        encoding: 'utf8',
        env: { EVENT: event, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), PATH: process.env.PATH },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, 'utf8')).toBe(`${planned}\nchunk_guards_delegated=${delegated}\n`);
    } finally {
      await removeTestTempDir(dir);
    }
  });
});

describe('chunk guard wiring in Validate', () => {
  function workflowJob(id: string): string {
    const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
    expect(start, id).toBeGreaterThan(-1);
    const header = /\n {2}[a-z0-9-]+:\n/g;
    header.lastIndex = start + 1;
    return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
  }

  it('flags only the Linux unit step, and only on the Plan output', () => {
    expect(workflowJob('changes')).toContain('chunk_guards_delegated: ${{ steps.plan.outputs.chunk_guards_delegated }}');
    expect(workflowJob('unit-and-component')).toContain("- id: unit\n        env:\n");
    expect(workflowJob('unit-and-component')).toContain("CLUBHOUSE_CHUNK_GUARDS_DELEGATED: ${{ runner.os == 'Linux' && needs.changes.outputs.chunk_guards_delegated == 'true' && '1' || '' }}\n        run: npm test -- ");
    expect(WORKFLOW.match(/CLUBHOUSE_CHUNK_GUARDS_DELEGATED:/g)).toHaveLength(1);
  });

  it('runs all three files in the Linux chunk leg on the same output, with JUnit evidence', () => {
    const job = workflowJob('copilot-sdk-chunk');
    expect(job).toContain("needs.changes.outputs.e2e == 'true' }}");
    expect(job).toContain('os: ${{ fromJSON(needs.changes.outputs.os_build) }}');
    expect(job).toContain('- id: install\n        run: npm ci --foreground-scripts\n');
    expect(job).toContain(`if: \${{ !cancelled() && steps.install.outcome == 'success' && runner.os == 'Linux' && needs.changes.outputs.chunk_guards_delegated == 'true' }}\n        env:\n          ${FACTS_FROM_BUILD}\n        run: npm test -- scripts/check-claude-sdk-chunk.test.ts scripts/check-telemetry-chunk-size.test.ts scripts/check-voice-chunk.test.ts --reporter=default --reporter=junit --outputFile.junit=test-results.xml\n`);
    expect(job.indexOf('- id: chunk-guards')).toBeGreaterThan(job.indexOf('check-copilot-sdk-chunk.mjs --static-only'));
    expect(job).toContain("if: ${{ (success() || failure()) && steps.chunk-guards.outcome != 'skipped' }}");
    expect(job).toContain('name: test-results-${{ matrix.os }}-chunk-guards\n          path: test-results.xml');
    expect(job).not.toContain('continue-on-error');
  });

  it('checks the bundle Build app made, and still runs when a build leg failed', () => {
    const job = workflowJob('copilot-sdk-chunk');
    expect(job).toContain('needs: [changes, build]\n    if: ${{ !cancelled() && ');
    expect(job).not.toContain("needs.build.result == 'success' && needs.changes");
    // The download runs wherever the Claude and telemetry step does, a failed
    // koffi check included, and only a successful one sets the variable.
    expect(job).toContain("id: facts\n        if: ${{ !cancelled() && steps.install.outcome == 'success' && needs.build.result == 'success' }}\n        uses: actions/download-artifact@v8\n        with:\n          name: main-bundle-facts-${{ matrix.os }}\n          path: ${{ runner.temp }}/main-bundle-facts\n");
    expect(job).toContain(`- run: node scripts/check-copilot-sdk-chunk.mjs --static-only\n        env:\n`);
    expect(job.split(FACTS_FROM_BUILD)).toHaveLength(3);
  });

  it('has Build app write the facts outside .webpack and upload them', () => {
    const job = workflowJob('build');
    const emit = 'CLUBHOUSE_EMIT_MAIN_BUNDLE_FACTS: ${{ runner.temp }}/main-bundle-facts.json\n';
    // One for the Linux/Windows package step, one for the macOS one.
    expect(job.split(emit)).toHaveLength(3);
    expect(job).toContain('name: main-bundle-facts-${{ matrix.os }}\n          path: ${{ runner.temp }}/main-bundle-facts.json\n');
  });

  it.each(['release.yml', 'stable-candidate.yml'])('never asks %s for the facts', file => {
    expect(read(`.github/workflows/${file}`)).not.toContain('MAIN_BUNDLE_FACTS');
  });
});
