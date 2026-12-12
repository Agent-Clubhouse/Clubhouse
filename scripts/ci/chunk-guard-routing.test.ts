// Validate runs the Claude SDK, telemetry and voice chunk guards in one Linux job per
// run in the Main bundle chunk guards leg, using Build app facts (#5453) or
// one shared production main preparation on unit-only routes (#5452).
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
    ['pull_request', unitOnly, 'true'],
    ['push', unitOnly, 'true'],
    ['push', '', 'true'],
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
    expect(job).toContain("(needs.changes.outputs.e2e == 'true' || needs.changes.outputs.chunk_guards_delegated == 'true') }}");
    expect(job).toContain(`os: \${{ fromJSON(needs.changes.outputs.e2e == 'true' && needs.changes.outputs.os_build || '["ubuntu-latest"]') }}`);
    expect(job).toContain('- id: install\n        run: npm ci --foreground-scripts\n');
    expect(job).toContain(`if: \${{ !cancelled() && steps.install.outcome == 'success' && runner.os == 'Linux' && needs.changes.outputs.chunk_guards_delegated == 'true' }}`);
    expect(job).toContain('CLUBHOUSE_MAIN_BUNDLE_FACTS: ${{ runner.temp }}/main-bundle-facts/main-bundle-facts.json');
    expect(job).toContain("PREPARE_MAIN_BUNDLE: ${{ needs.build.result != 'success' }}");
    expect(job).toContain('if ! timeout --kill-after=5s 290s node scripts/main-bundle-facts.js --write "$CLUBHOUSE_MAIN_BUNDLE_FACTS"; then');
    expect(job).toContain('npm test -- scripts/check-claude-sdk-chunk.test.ts scripts/check-telemetry-chunk-size.test.ts scripts/check-voice-chunk.test.ts --reporter=default --reporter=junit --outputFile.junit=test-results.xml\n');
    expect(job.match(/node scripts\/main-bundle-facts.js --write/g)).toHaveLength(1);
    expect(job.match(/npm test -- scripts\/check-claude-sdk-chunk.test.ts/g)).toHaveLength(1);
    expect(job.indexOf('- id: chunk-guards')).toBeGreaterThan(job.indexOf('check-copilot-sdk-chunk.mjs --static-only'));
    expect(job).toContain("if: ${{ (success() || failure()) && steps.chunk-guards.outcome != 'skipped' }}");
    expect(job).toContain('name: test-results-${{ matrix.os }}-chunk-guards\n          path: test-results.xml');
    expect(job).not.toContain('continue-on-error');
    expect(job).toContain('name: Main bundle chunk guards (${{ matrix.os }})');
  });

  it('checks the bundle Build app made, and still runs when a build leg failed', () => {
    const job = workflowJob('copilot-sdk-chunk');
    expect(job).toContain('needs: [changes, build]\n    if: ${{ !cancelled() && ');
    expect(job).not.toContain("needs.build.result == 'success' && needs.changes");
    // A successful Build app supplies the facts. A failed download remains a
    // failure and the three Linux guards require that path, without rebuilding.
    expect(job).toContain("id: facts\n        if: ${{ !cancelled() && steps.install.outcome == 'success' && needs.build.result == 'success' }}\n        uses: actions/download-artifact@v8\n        with:\n          name: main-bundle-facts-${{ matrix.os }}\n          path: ${{ runner.temp }}/main-bundle-facts\n");
    expect(job).toContain(`- run: node scripts/check-copilot-sdk-chunk.mjs --static-only\n        if: \${{ needs.changes.outputs.e2e == 'true' }}\n        env:\n`);
    expect(job).toContain(`- name: Check koffi used its prebuilt binary\n        if: \${{ needs.changes.outputs.e2e == 'true' }}`);
    // Copilot retains its old download/fallback semantics. The three Linux
    // guards always require the shared path, even after preparation failed.
    expect(job.split(FACTS_FROM_BUILD)).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32').each([
    ['unit-only', true, '', 'success', 0, ['deadline', 'build', 'guards']],
    ['Build app facts', false, '{"ready":true}', 'success', 0, ['guards']],
    ['missing download', false, '', 'success', 1, ['guards']],
    ['malformed download', false, 'broken', 'success', 1, ['guards']],
    ['failed preparation', true, '{"ready":true}', 'failure', 1, ['deadline', 'build', 'guards']],
    ['preparation deadline', true, '', 'timeout', 1, ['deadline', 'guards']],
    ['preparation failure with stale facts', true, '{"ready":true}', 'timeout', 1, ['deadline', 'guards']],
  ] as const)('executes the actual %s guard step with one preparation and no silent fallback', async (_route, prepare, seed, outcome, status, calls) => {
    const job = workflowJob('copilot-sdk-chunk');
    const step = job.slice(job.indexOf('      - id: chunk-guards'));
    const script = /        run: \|\n([\s\S]*?)\n      # Named/.exec(step)?.[1];
    expect(script).toBeDefined();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'shared-main-route-'));
    try {
      const facts = path.join(dir, 'facts.json');
      const log = path.join(dir, 'calls');
      if (seed) writeFileSync(facts, seed);
      const shim = (name: string, body: string) => writeFileSync(path.join(dir, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
      shim('timeout', `echo deadline >> "$CALLS"
[ "$1" = '--kill-after=5s' ] && [ "$2" = '290s' ]
shift 2
if [ "$BUILD_OUTCOME" = timeout ]; then exit 124; fi
exec "$@"`);
      shim('node', `echo build >> "$CALLS"
[ "$*" = "scripts/main-bundle-facts.js --write $CLUBHOUSE_MAIN_BUNDLE_FACTS" ]
rm -f "$CLUBHOUSE_MAIN_BUNDLE_FACTS"
if [ "$BUILD_OUTCOME" = failure ]; then exit 1; fi
printf '%s' '{"ready":true}' > "$CLUBHOUSE_MAIN_BUNDLE_FACTS"`);
      shim('npm', `echo guards >> "$CALLS"
[ "$*" = 'test -- scripts/check-claude-sdk-chunk.test.ts scripts/check-telemetry-chunk-size.test.ts scripts/check-voice-chunk.test.ts --reporter=default --reporter=junit --outputFile.junit=test-results.xml' ]
[ -f "$CLUBHOUSE_MAIN_BUNDLE_FACTS" ] && [ "$(cat "$CLUBHOUSE_MAIN_BUNDLE_FACTS")" = '{"ready":true}' ]`);
      const result = spawnSync('bash', ['-c', `set -euo pipefail\n${script?.split('\n').map(line => line.slice(10)).join('\n')}`], {
        encoding: 'utf8', cwd: ROOT,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PREPARE_MAIN_BUNDLE: String(prepare), CLUBHOUSE_MAIN_BUNDLE_FACTS: facts, BUILD_OUTCOME: String(outcome), CALLS: log },
      });
      expect(result.status, result.stderr).toBe(status);
      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(calls);
    } finally {
      await removeTestTempDir(dir);
    }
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
