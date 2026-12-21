import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'path';
import { E2E_DIR, e2eFiles, loadConfig, shardWrapperCases } from './e2e-shard-test-helpers';
import { chatShardProblems } from '../e2e/chat-shards.mjs';
import { ANNEX_SHARD_ENV, ANNEX_SHARDS, E2E_SHARD_ENV, E2E_SHARDS, listShardTestMatch } from '../e2e/e2e-shards.mjs';

// Windows checkouts have CRLF line endings.
const WORKFLOW = readFileSync(path.resolve(E2E_DIR, '..', '.github', 'workflows', 'validate.yml'), 'utf8').replace(/\r\n/g, '\n');

/** The config's testIgnore globs are `**\/name` or `**\/dir/**`. */
function ignoredBy(spec: string, glob: string): boolean {
  const rest = glob.replace(/^\*\*\//, '');
  if (rest.endsWith('/**')) return `/${spec}`.includes(`/${rest.slice(0, -3)}/`);
  return spec === rest || spec.endsWith(`/${rest}`);
}

/** The job's block in validate.yml, up to the next job's header. */
function workflowJob(id: string): string {
  const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
  expect(start, id).toBeGreaterThan(-1);
  const header = /\n {2}[a-z0-9-]+:\n/g;
  header.lastIndex = start + 1;
  return WORKFLOW.slice(start, header.exec(WORKFLOW)?.index);
}

const E2E_JOB_ENV = { PLAYWRIGHT_IGNORE_ANNEX: '1', PLAYWRIGHT_IGNORE_CHAT_RICH: '1', CLUBHOUSE_E2E_LAYOUT: undefined, PLAYWRIGHT_CHAT_SHARD: undefined };

describe('E2E and Annex E2E shard lists (#2843)', () => {
  it('put every spec the sharded E2E job runs in exactly one shard', async () => {
    const config = await loadConfig({ ...E2E_JOB_ENV, [E2E_SHARD_ENV]: undefined, [ANNEX_SHARD_ENV]: undefined });
    const ignore = config.testIgnore ?? [];
    const runs = e2eFiles('.spec.ts').filter((spec) => !ignore.some((glob) => ignoredBy(spec, glob)));
    expect(runs.length).toBeGreaterThan(10);
    expect(chatShardProblems(runs, E2E_SHARDS)).toEqual([]);
  });

  it('put every Annex spec in exactly one shard', () => {
    const annex = e2eFiles('.spec.ts').filter((spec) => spec.startsWith('annex-v2/'));
    expect(annex.length).toBeGreaterThan(0);
    expect(chatShardProblems(annex, ANNEX_SHARDS)).toEqual([]);
    expect(Object.values(ANNEX_SHARDS).flat().filter((spec) => spec === 'annex-v2/large-save.spec.ts')).toHaveLength(1);
  });

  it('run one list per shard in each job, and every list', () => {
    for (const [id, env, shards] of [['e2e', E2E_SHARD_ENV, E2E_SHARDS], ['e2e-annex', ANNEX_SHARD_ENV, ANNEX_SHARDS]] as const) {
      const job = workflowJob(id);
      expect(job, id).toContain(`${env}: \${{ matrix.shard }}`);
      expect(job, id).not.toMatch(/--shard/);
      // The config refuses a second shard variable; keep the job from setting one.
      for (const other of ['CLUBHOUSE_E2E_LAYOUT', 'PLAYWRIGHT_CHAT_SHARD', 'PLAYWRIGHT_CLASSIC_SHARD', E2E_SHARD_ENV, ANNEX_SHARD_ENV].filter((v) => v !== env)) {
        expect(job, `${id} sets ${other}`).not.toContain(other);
      }
      const matrix = /\n\s+shard: \[([^\]]*)\]/.exec(job)?.[1];
      expect(matrix?.split(',').map((x) => x.trim()), id).toEqual(Object.keys(shards));
      expect(job, `${id} denominator`).toContain(`\${{ matrix.shard }}/${Object.keys(shards).length})`);
    }
  });

  it('turn the job\'s shard into its list in the config', async () => {
    const e2e = await loadConfig({ ...E2E_JOB_ENV, [E2E_SHARD_ENV]: '2', [ANNEX_SHARD_ENV]: undefined });
    expect(e2e.testMatch).toEqual(E2E_SHARDS[2].map((spec) => `**/${spec}`));
    for (const shard of ['1', '2', '3', '4', '5', '6'] as const) {
      const annex = await loadConfig({ ...E2E_JOB_ENV, PLAYWRIGHT_IGNORE_ANNEX: undefined, PLAYWRIGHT_IGNORE_CHAT_RICH: undefined, [E2E_SHARD_ENV]: undefined, [ANNEX_SHARD_ENV]: shard });
      expect(annex.testMatch).toEqual(ANNEX_SHARDS[shard].map((spec) => `**/${spec}`));
      expect(annex.testIgnore ?? []).not.toContain('**/annex-v2/**');
    }
  });

  it('refuse two shard variables at once, rather than let one win', async () => {
    await expect(loadConfig({ ...E2E_JOB_ENV, PLAYWRIGHT_CHAT_SHARD: '1', [E2E_SHARD_ENV]: '1', [ANNEX_SHARD_ENV]: undefined })).rejects.toThrow(/Set one of PLAYWRIGHT_CHAT_SHARD, PLAYWRIGHT_E2E_SHARD/);
  });

  it('turn a shard into globs, and refuse one that does not exist or is empty', () => {
    shardWrapperCases((shard, lists) => listShardTestMatch('X', shard, lists), '3', '2', /X is 3, and e2e\/e2e-shards.mjs has shards 1/, /has no specs/);
  });

  it('read the testIgnore globs the way the config writes them', () => {
    expect(ignoredBy('annex-v2/lifecycle.spec.ts', '**/annex-v2/**')).toBe(true);
    expect(ignoredBy('chat-rich/reading.spec.ts', '**/annex-v2/**')).toBe(false);
    expect(ignoredBy('dispatcher.spec.ts', '**/dispatcher.spec.ts')).toBe(true);
    expect(ignoredBy('dispatcher-card.spec.ts', '**/dispatcher.spec.ts')).toBe(false);
  });
});
