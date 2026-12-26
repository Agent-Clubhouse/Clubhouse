import * as fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { ensureLocalExcludes, ensureLocalExcludesOnce, resetLocalExcludesForTests } from './local-excludes';
import { appLog } from './log-service';

type Reply = (error: Error | null, stdout: string) => void;
const git = vi.hoisted(() => vi.fn<(
  command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }, reply: Reply,
) => void>());
vi.mock('child_process', () => ({ execFile: git }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const patterns = [
  '.clubhouse/agents/', '.clubhouse/.local/', '.clubhouse/agents.json', '.clubhouse/agents.json.bak',
  '.clubhouse/settings.local.json', '.clubhouse/settings.json.bak', '.clubhouse/settings.json.unreadable*',
];
const header = '# Clubhouse agent manager';
let project: string, info: string, file: string;
const read = () => fs.readFileSync(file, 'utf8');
function output(lines: string) {
  git.mockImplementation((_cmd, _args, _options, reply) => reply(null, lines));
}
function seed(content: string) {
  fs.mkdirSync(info, { recursive: true });
  fs.writeFileSync(file, content);
}
beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'local-excludes-'));
  info = path.join(project, 'common', 'info');
  file = path.join(info, 'exclude');
  output('common\n\n');
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetLocalExcludesForTests();
  removeTestTempDirSync(project);
});

describe('repository discovery', () => {
  it('asks Git about the project without inherited repo overrides, then escapes the shared prefix literally', async () => {
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) vi.stubEnv(name, 'unrelated');
    vi.stubEnv('GIT_TRACE', '0');
    output('common\r\npkg/[a]*?!#\\folder/\r\n');
    expect(await ensureLocalExcludes(project)).toBe(true);
    const [command, args, options] = git.mock.calls[0];
    expect(command).toBe('git');
    expect(args).toEqual(['rev-parse', '--git-common-dir', '--show-prefix']);
    expect(options).toMatchObject({ cwd: project, timeout: 10_000, env: { GIT_TRACE: '0' } });
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) {
      expect(options.env[name]).toBeUndefined();
      expect(process.env[name]).toBe('unrelated');
    }
    expect(read()).toBe([header, ...patterns.map(p => 'pkg/\\[a\\]\\*\\?\\!\\#\\\\folder/' + p), ''].join('\n'));
    expect(fs.existsSync(path.join(project, '.git'))).toBe(false);
  });

  it.each(['common\none/\ntwo/', 'common\none/\ntwo/\n'])('declines ambiguous output %j', async lines => {
    output(lines);
    const guard = vi.fn();
    expect(await ensureLocalExcludes(project, guard)).toBe(false);
    expect(guard).not.toHaveBeenCalled();
    expect(fs.readdirSync(project)).toEqual([]);
  });
});

describe('append-only updates', () => {
  it('preserves original bytes and adds only missing whole lines, once', async () => {
    const existing = [header, '  ' + patterns[0] + ' ', ...patterns.slice(1, -1), '# ' + patterns.at(-1)].join('\r\n');
    seed(existing);
    const expected = existing + '\n.clubhouse/settings.json.unreadable*\n';
    expect(await ensureLocalExcludes(project)).toBe(true);
    expect(read()).toBe(expected);
    const guard = vi.fn();
    expect(await ensureLocalExcludes(project, guard)).toBe(false);
    expect(guard).not.toHaveBeenCalled();
    expect(read()).toBe(expected);
  });

  it('accepts exactly one MiB and appends directly after a line break', async () => {
    const original = '#'.repeat(1024 * 1024 - 1) + '\n';
    seed(original);
    expect(await ensureLocalExcludes(project)).toBe(true);
    expect(read().slice(original.length)).toBe([header, ...patterns, ''].join('\n'));
  });

  it('leaves an oversized file alone', async () => {
    seed('x'.repeat(1024 * 1024 + 1));
    expect(await ensureLocalExcludes(project)).toBe(false);
    expect(fs.statSync(file).size).toBe(1024 * 1024 + 1);
  });

  it('refuses a directory in place of a file before trying to read it', async () => {
    fs.mkdirSync(file, { recursive: true });
    expect(await ensureLocalExcludes(project)).toBe(false);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'warn', expect.stringContaining('regular file'), { meta: { projectPath: project } });
  });

  it('does not append to an existing file it could not read', async () => {
    seed('# local rules');
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EACCES' }));
    expect(await ensureLocalExcludes(project)).toBe(false);
    expect(read()).toBe('# local rules');
  });

  it.each(['mkdir', 'append'])('propagates a guard refusal before %s', async step => {
    const guard = () => {
      if (step === 'mkdir' || fs.existsSync(info)) throw new Error('retired');
    };
    await expect(ensureLocalExcludes(project, guard)).rejects.toThrow('retired');
    expect(fs.existsSync(info)).toBe(step === 'append');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('logs Git failure as a soft skip', async () => {
    git.mockImplementationOnce((_cmd, _args, _options, reply) => reply(new Error('no repository'), ''));
    expect(await ensureLocalExcludes(project)).toBe(false);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'info', expect.any(String),
      { meta: { projectPath: project, error: 'no repository' } });
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('once per resolved project', () => {
  it('keeps both callers waiting for one write and forgets success only on reset', async () => {
    let complete!: Reply;
    git.mockImplementationOnce((_cmd, _args, _options, reply) => { complete = reply; });
    const first = ensureLocalExcludesOnce(project);
    const resumed = vi.fn();
    const second = ensureLocalExcludesOnce(project + path.sep + '.').then(resumed);
    await Promise.resolve();
    expect(resumed).not.toHaveBeenCalled();
    complete(null, 'common\n\n');
    await second;
    expect(read()).toContain(header);
    await first;
    await ensureLocalExcludesOnce(project);
    expect(git).toHaveBeenCalledTimes(1);
    resetLocalExcludesForTests();
    await ensureLocalExcludesOnce(project);
    await ensureLocalExcludesOnce(project);
    expect(git).toHaveBeenCalledTimes(2);
  });

  it('retries after a blank common directory without writing into the project', async () => {
    output(' \nfolder/\n');
    await ensureLocalExcludesOnce(project);
    expect(fs.readdirSync(project)).toEqual([]);
    output('common\n\n');
    await ensureLocalExcludesOnce(project);
    expect(read()).toContain(header);
  });

  it('does not evict a replacement when an older attempt finishes late', async () => {
    let complete!: Reply;
    git.mockImplementationOnce((_cmd, _args, _options, reply) => { complete = reply; });
    const previous = ensureLocalExcludesOnce(project);
    resetLocalExcludesForTests();
    const replacement = ensureLocalExcludesOnce(project);
    complete(new Error('old failure'), '');
    await previous;
    await replacement;
    expect(read()).toContain(header);
    await ensureLocalExcludesOnce(project);
    expect(git).toHaveBeenCalledTimes(2);
  });
});
