import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';

const fixture = vi.hoisted(() => ({
  root: '', home: '', file: '', replacement: '', replace: false, replaced: false,
  boundary: 'open' as 'open' | 'stat', observed: false, advanceTime: false, timeChanged: false,
}));

vi.mock('electron', async original => {
  const actual = await original<typeof import('electron')>();
  return { ...actual, app: { ...actual.app, isPackaged: false, getPath: () => fixture.home } };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  const initialIdentity = 2n ** 60n;
  const initialTime = 1_700_000_000_000_000_000n;
  const witness = (stat: fs.Stats | fs.BigIntStats, identity: bigint) => {
    const bigint = typeof stat.ino === 'bigint';
    const time = initialTime + (fixture.timeChanged ? 100n : 0n);
    return Object.assign(stat, {
      dev: bigint ? 1n : 1,
      ino: bigint ? identity : Number(identity),
      mtimeMs: bigint ? time / 1_000_000n : Number(time) / 1_000_000,
      ...(bigint && { mtimeNs: time }),
    });
  };
  const before = (boundary: 'open' | 'stat', target: unknown) => {
    if (target !== fixture.file || boundary !== fixture.boundary) return;
    fixture.observed = true;
    if (fixture.replace && !fixture.replaced) {
      fs.renameSync(fixture.replacement, fixture.file);
      fixture.replaced = true;
    }
  };
  const named = (operation: typeof actual.stat | typeof actual.lstat, boundary?: 'stat') => new Proxy(operation, {
    async apply(target, receiver, args) {
      if (boundary) before(boundary, args[0]);
      const stat: fs.Stats | fs.BigIntStats = await Reflect.apply(target, receiver, args);
      return args[0] === fixture.file ? witness(stat, initialIdentity + (fixture.replaced ? 1n : 0n)) : stat;
    },
  });
  return {
    ...actual,
    lstat: vi.fn(named(actual.lstat)),
    stat: vi.fn(named(actual.stat, 'stat')),
    open: vi.fn(new Proxy(actual.open, {
      async apply(target, receiver, args) {
        before('open', args[0]);
        const handle: import('fs/promises').FileHandle = await Reflect.apply(target, receiver, args);
        if (args[0] === fixture.file) {
          const identity = initialIdentity + (fixture.replaced ? 1n : 0n);
          let reads = 0;
          handle.stat = new Proxy(handle.stat, {
            async apply(statTarget, statReceiver, statArgs) {
              const stat: fs.Stats | fs.BigIntStats = await Reflect.apply(statTarget, statReceiver, statArgs);
              if (++reads > 1 && fixture.advanceTime) fixture.timeChanged = true;
              return witness(stat, identity);
            },
          });
        }
        return handle;
      },
    })),
  };
});

import { _keepTextBesideAntigravityBlockForTesting as keepText } from './managed-agents/delivery';
import { ANTIGRAVITY_BLOCK_BEGIN, ANTIGRAVITY_BLOCK_END, planAntigravityInstructions } from './managed-agents/antigravity-instructions';
import { readProjectMcpIdsForSettings } from './agent-settings-service';

beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-file-identities-'));
  fixture.home = path.join(fixture.root, 'app'); fs.mkdirSync(fixture.home);
  fixture.file = ''; fixture.replacement = ''; fixture.replace = fixture.replaced = false;
  fixture.boundary = 'open'; fixture.observed = fixture.advanceTime = fixture.timeChanged = false;
});
afterEach(async () => { await removeTestTempDir(fixture.root); });

function selected(kind: 'codex' | 'antigravity' | 'mcp') {
  const directory = path.join(fixture.root, kind === 'mcp' ? '.clubhouse' : 'worktree');
  fs.mkdirSync(directory);
  fixture.file = path.join(directory, kind === 'mcp' ? 'settings.json' : 'AGENTS.md');
  fixture.replacement = path.join(directory, 'replacement');
  fixture.boundary = kind === 'mcp' ? 'stat' : 'open';
  const body = kind === 'mcp' ? JSON.stringify({ defaultMcps: ['configured'] })
    : `# Custom text\n${ANTIGRAVITY_BLOCK_BEGIN}\nOld managed text\n${ANTIGRAVITY_BLOCK_END}\n`;
  fs.writeFileSync(fixture.file, body); fs.writeFileSync(fixture.replacement, body);
  return { directory, body };
}

describe.each(['codex', 'antigravity', 'mcp'] as const)('%s exact file identity', kind => {
  it.each([false, true])('keeps the same file and distinguishes a replacement (replaced=%s)', async replaced => {
    const { directory, body } = selected(kind); fixture.replace = replaced;
    expect(Number(2n ** 60n)).toBe(Number(2n ** 60n + 1n));
    if (kind === 'mcp') {
      expect(await readProjectMcpIdsForSettings(fixture.root)).toMatchObject(replaced
        ? { state: 'uncertain', effective: null } : { state: 'ok', effective: ['configured'] });
    } else if (kind === 'codex') {
      const result = keepText('fixture', directory);
      if (replaced) await expect(result).rejects.toMatchObject({ code: 'antigravity_instructions_unsafe' });
      else await expect(result).resolves.toBeUndefined();
    } else {
      const result = planAntigravityInstructions(directory, 'New managed text');
      if (replaced) await expect(result).rejects.toMatchObject({ code: 'antigravity_instructions_unsafe' });
      else await expect(result).resolves.toMatchObject({ file: fixture.file, expected: Buffer.from(body), mode: fs.statSync(fixture.file).mode & 0o777 });
    }
    expect(fixture.observed).toBe(true); expect(fixture.replaced).toBe(replaced);
    expect(fs.readFileSync(fixture.file, 'utf8')).toBe(body);
  });
});

it.each([false, true])('compares exact metadata times within one millisecond (changed=%s)', async changed => {
  selected('mcp'); fixture.advanceTime = changed;
  expect(Number(1_700_000_000_000_000_000n)).toBe(Number(1_700_000_000_000_000_100n));
  expect(await readProjectMcpIdsForSettings(fixture.root)).toMatchObject(changed
    ? { state: 'uncertain', effective: null } : { state: 'ok', effective: ['configured'] });
  expect(fixture.timeChanged).toBe(changed);
});
