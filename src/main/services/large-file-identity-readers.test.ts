/** Portable fixtures model the NTFS Number precision case with synthetic ids and equal lengths/times. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import type { OrchestratorProvider } from '../orchestrators/types';
import { removeTestTempDir } from '../../../test/temp-dir';

type Representation = 'exact' | 'number' | 'mixed' | 'missing' | 'zero-dev' | 'zero-ino';
const fixture = vi.hoisted(() => ({
  root: '', home: '', file: '', replacement: '', replace: false, replaced: false,
  boundary: 'open' as 'open' | 'stat', observed: false, advanceTime: false, timeChanged: false, refuseOverwrite: false,
  difference: 'ino' as 'dev' | 'ino', representation: 'exact' as Representation, publications: 0,
}));

vi.mock('electron', async original => {
  const actual = await original<typeof import('electron')>();
  return { ...actual, app: { ...actual.app, isPackaged: false, getPath: () => fixture.home } };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn<typeof actual.renameSync>((from, to) => {
    if (fixture.refuseOverwrite && to === fixture.file && actual.existsSync(to)) throw Object.assign(new Error('fixture open destination'), { code: 'EACCES' });
    actual.renameSync(from, to);
  }) };
});
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  const syntheticIdentity = 2n ** 60n, syntheticTime = 1_700_000_000_000_000_000n;
  const identity = () => ({
    dev: syntheticIdentity + (fixture.replaced && fixture.difference === 'dev' ? 1n : 0n),
    ino: syntheticIdentity + (fixture.replaced && fixture.difference === 'ino' ? 1n : 0n),
  });
  const witness = (stat: fs.Stats | fs.BigIntStats, id: { dev: bigint; ino: bigint }) => {
    const bigint = typeof stat.ino === 'bigint', form = fixture.representation;
    const time = syntheticTime + (fixture.timeChanged ? 100n : 0n);
    const dev = form === 'zero-dev' ? 0n : id.dev, ino = form === 'zero-ino' ? 0n : id.ino;
    return Object.assign(stat, {
      dev: form === 'number' || form === 'mixed' || !bigint ? Number(dev) : dev,
      ino: form === 'missing' ? undefined : form === 'mixed' ? ino : form === 'number' || !bigint ? Number(ino) : ino,
      mtimeMs: bigint ? time / 1_000_000n : Number(time) / 1_000_000,
      ...(bigint && { mtimeNs: time }),
    });
  };
  const before = (boundary: 'open' | 'stat', target: unknown) => {
    if (target !== fixture.file || boundary !== fixture.boundary) return;
    fixture.observed = true;
    if (fixture.replace && !fixture.replaced) {
      // Move the held original to an unused name first. Overwriting an open
      // destination is refused on Windows before the fixture can replace it.
      fs.renameSync(fixture.file, `${fixture.file}.held`);
      fs.renameSync(fixture.replacement, fixture.file);
      fixture.replaced = true;
    }
  };
  const named = (operation: typeof actual.stat | typeof actual.lstat, boundary?: 'stat') => new Proxy(operation, {
    async apply(target, receiver, args) {
      if (boundary) before(boundary, args[0]);
      const stat: fs.Stats | fs.BigIntStats = await Reflect.apply(target, receiver, args);
      return args[0] === fixture.file ? witness(stat, identity()) : stat;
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
          const pinned = identity(); let reads = 0;
          handle.stat = new Proxy(handle.stat, {
            async apply(statTarget, statReceiver, statArgs) {
              const stat: fs.Stats | fs.BigIntStats = await Reflect.apply(statTarget, statReceiver, statArgs);
              if (++reads > 1 && fixture.advanceTime) fixture.timeChanged = true;
              return witness(stat, pinned);
            },
          });
        }
        return handle;
      },
    })),
    rename: vi.fn(new Proxy(actual.rename, {
      async apply(target, receiver, args) {
        if (args[1] === fixture.file) fixture.publications++;
        return Reflect.apply(target, receiver, args);
      },
    })),
  };
});

import { deliverManagedSetup } from './managed-agents/delivery';
import { ANTIGRAVITY_BLOCK_BEGIN, ANTIGRAVITY_BLOCK_END, commitAntigravityInstructions, planAntigravityInstructions } from './managed-agents/antigravity-instructions';
import { createAssetCatalogStore } from './asset-catalog/store';
import { createManagedAgentsService } from './managed-agents/service';
import { createManagedStateStore } from './managed-agents/state-store';
import { _resetSettingsAuditForTesting, withSettingsSurface } from './settings-audit';
import { readProjectMcpIdsForSettings } from './agent-settings-service';

type Reader = 'codex' | 'antigravity' | 'mcp';
beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-file-identities-'));
  fixture.home = path.join(fixture.root, 'app'); fs.mkdirSync(fixture.home);
  fixture.file = ''; fixture.replacement = ''; fixture.replace = fixture.replaced = false;
  fixture.boundary = 'open'; fixture.observed = fixture.advanceTime = fixture.timeChanged = fixture.refuseOverwrite = false;
  fixture.difference = 'ino'; fixture.representation = 'exact'; fixture.publications = 0;
  _resetSettingsAuditForTesting(false);
});
afterEach(async () => { _resetSettingsAuditForTesting(false); await removeTestTempDir(fixture.root); });

function selected(kind: Reader) {
  const directory = path.join(fixture.root, kind === 'mcp' ? '.clubhouse' : 'worktree'); fs.mkdirSync(directory);
  fixture.file = path.join(directory, kind === 'mcp' ? 'settings.json' : 'AGENTS.md');
  fixture.replacement = path.join(directory, 'replacement'); fixture.boundary = kind === 'mcp' ? 'stat' : 'open';
  const body = kind === 'mcp' ? JSON.stringify({ defaultMcps: ['configured'] })
    : `# Custom text\n${ANTIGRAVITY_BLOCK_BEGIN}\nOld managed text\n${ANTIGRAVITY_BLOCK_END}\n`;
  fs.writeFileSync(fixture.file, body); fs.writeFileSync(fixture.replacement, body);
  return { directory, body };
}

async function consume(kind: Reader, directory: string) {
  if (kind === 'mcp') return readProjectMcpIdsForSettings(fixture.root);
  if (kind === 'antigravity') {
    const plan = await planAntigravityInstructions(directory, 'New managed text');
    await commitAntigravityInstructions(plan); return plan;
  }
  const agent: DurableAgentConfig = { id: 'fixture', name: 'Fixture', color: 'blue', createdAt: '2026-12-01T00:00:00Z', worktreePath: directory };
  const service = createManagedAgentsService({
    catalog: createAssetCatalogStore({ dir: path.join(fixture.root, 'catalog') }),
    state: createManagedStateStore(path.join(fixture.root, 'managed')),
    listProjects: async () => [], listAgents: async () => [], getAgent: async () => agent,
    setManagedSetup: async () => {}, isRunning: () => false,
  });
  const block = await withSettingsSurface('ui', undefined, () => service.createPart({ name: 'Fixture rules', content: { kind: 'block', content: 'New managed text' } }));
  agent.managed = { version: 1, blocks: [block.id], skills: [], mcps: [] };
  const provider = {
    id: 'codex-cli', displayName: 'Fixture Codex',
    conventions: { configDir: '.codex', skillsDir: 'skills', skillsRoot: '.agents/skills', mcpConfigFile: '.codex/config.toml', legacyInstructionsFile: 'AGENTS.md', settingsFormat: 'toml' },
    writeInstructions: async (dir: string, text: string) => { fixture.publications++; fs.writeFileSync(path.join(dir, 'AGENTS.md'), text); },
  } as unknown as OrchestratorProvider;
  return withSettingsSurface('ui', undefined, () => deliverManagedSetup({ service, projectPath: fixture.root, agent, provider, backupRoot: path.join(fixture.root, 'backup') }));
}

async function refused(kind: Reader, directory: string, body: string) {
  const result = consume(kind, directory);
  if (kind === 'mcp') expect(await result).toMatchObject({ state: 'uncertain', effective: null, stored: null });
  else await expect(result).rejects.toMatchObject({ code: 'antigravity_instructions_unsafe' });
  expect(fixture.publications).toBe(0); expect(fs.readFileSync(fixture.file, 'utf8')).toBe(body);
}

describe.each(['codex', 'antigravity', 'mcp'] as const)('%s synthetic exact file identity', kind => {
  describe.each(['dev', 'ino'] as const)('%s', difference => {
    it.each([false, true])('keeps the same file and distinguishes a replacement (replaced=%s)', async replaced => {
      const { directory, body } = selected(kind); fixture.replace = replaced; fixture.difference = difference;
      expect(Number(2n ** 60n)).toBe(Number(2n ** 60n + 1n));
      if (replaced) await refused(kind, directory, body);
      else {
        const result = await consume(kind, directory);
        expect(() => JSON.stringify(result)).not.toThrow();
        if (kind === 'mcp') {
          expect(result).toMatchObject({ state: 'ok', effective: ['configured'] });
          expect(fixture.publications).toBe(0); expect(fs.readFileSync(fixture.file, 'utf8')).toBe(body);
        } else {
          expect(result).toBeTruthy(); expect(fixture.publications).toBe(1);
          expect(fs.readFileSync(fixture.file, 'utf8')).toContain('New managed text');
          if (kind === 'antigravity') expect(result).toMatchObject({ mode: fs.statSync(fixture.file).mode & 0o777 });
        }
      }
      expect(fixture.observed).toBe(true); expect(fixture.replaced).toBe(replaced);
    });
  });
  it.each(['number', 'mixed', 'missing', 'zero-dev', 'zero-ino'] as const)('refuses unavailable identity evidence (%s)', async representation => {
    const { directory, body } = selected(kind); fixture.representation = representation;
    await refused(kind, directory, body);
  });
});

it.each(['dev', 'ino'] as const)('distinguishes a synthetic %s replacement when an open destination cannot be overwritten', async difference => {
  const { directory, body } = selected('mcp'); fixture.replace = true; fixture.difference = difference;
  fixture.refuseOverwrite = true;
  await refused('mcp', directory, body);
  expect(fixture.observed).toBe(true); expect(fixture.replaced).toBe(true);
  expect(fs.readFileSync(`${fixture.file}.held`, 'utf8')).toBe(body);
});

it.each([false, true])('compares synthetic metadata times within one millisecond (changed=%s)', async changed => {
  const { body } = selected('mcp'); fixture.advanceTime = changed;
  expect(Number(1_700_000_000_000_000_000n)).toBe(Number(1_700_000_000_000_000_100n));
  const result = await readProjectMcpIdsForSettings(fixture.root);
  expect(result).toMatchObject(changed ? { state: 'uncertain', effective: null } : { state: 'ok', effective: ['configured'] });
  expect(() => JSON.stringify(result)).not.toThrow(); expect(fixture.timeChanged).toBe(changed);
  expect(fixture.publications).toBe(0); expect(fs.readFileSync(fixture.file, 'utf8')).toBe(body);
});
