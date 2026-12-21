import { afterEach, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import { resolveProcessLaunch } from '../util/process-launch';
import { parseAgyUsage, probeAgyQuota } from './quota-probes';
import { antigravityAutoQuota, antigravityGroupForModel, autoPolicySkip, classifyQuota } from '../../shared/helper-routing';
import { AGY_GROUP_QUOTA_REPLY, AGY_GROUP_QUOTA_WINDOWS, AGY_QUOTA_AS_OF } from '../../shared/__fixtures__/antigravity-group-quota';
vi.mock('child_process', async (original) => ({ ...await original<typeof import('child_process')>(), execFile: vi.fn() }));
vi.mock('../util/process-launch', () => ({ resolveProcessLaunch: vi.fn((binary: string, args: string[]) => ({ binary, args })) }));
vi.mock('../util/shell', () => ({ buildCliSpawnEnv: () => ({}) }));
const reset = '2027-12-01T00:00:00.000Z';
// Handwritten public limit fields only; no captured CLI output.
const bucket = (window: string) => ({ id: 'weekly-limit', name: 'Gemini limit', window, remaining_fraction: 0.96, reset_time: reset });
const fixture = (windows: string[][]) => ({ command: { data: { groups: windows.map((ws, i) => ({ name: `Models ${i}`, description: 'Plan limits', buckets: ws.map(bucket) })) } } });
afterEach(() => { vi.clearAllMocks(); });
it.each([{ groups: [['weekly']] }, { groups: [['weekly', 'daily'], ['hourly']] }])('parses generic groups and windows $groups', ({ groups }) => {
  const reading = parseAgyUsage(fixture(groups), Date.now());
  expect(reading.kind).toBe('windows');
  if (reading.kind !== 'windows') return;
  expect(reading.windows).toHaveLength(groups.flat().length);
  expect(reading.windows[0]).toMatchObject({ group: 'Models 0', bucket: 'Gemini limit', window: 'weekly', usedPercent: 4 });
  expect(JSON.stringify(reading)).not.toContain('weekly-limit');
  expect(reading.windows[0]).not.toHaveProperty('models');
  const view = classifyQuota(reading.windows, Date.now());
  expect(view.buckets).toHaveLength(reading.windows.length);
  expect(autoPolicySkip('antigravity-cli', true)).toBeUndefined();
});
it.each([{}, { command: { data: { groups: [] } } }])('refuses missing shape', (raw) => {
  expect(() => parseAgyUsage(raw, Date.now())).toThrow('shape unavailable');
});
it.each(['older', 'malformed', 'timeout'])('fails safely without fallback: %s', async (mode) => {
  vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
    const cb = args[3] as (err: Error | null, stdout: string) => void;
    cb(mode === 'malformed' ? null : new Error(mode), mode === 'malformed' ? '{' : 'unknown command');
    return {} as ReturnType<typeof execFile>;
  });
  await expect(probeAgyQuota({ binary: 'agy', cwd: '/tmp', timeoutMs: 100, signal: new AbortController().signal })).rejects.toThrow('agy usage unavailable');
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(vi.mocked(execFile).mock.calls[0][1]).toEqual(['usage', '--json']);
  expect(vi.mocked(execFile).mock.calls[0][2]).toMatchObject({ timeout: 100, shell: false });
  expect(classifyQuota([], Date.now()).state).toBe('unknown');
});

it('sets limitReached when remaining_fraction is <= 0 and omits it when > 0', () => {
  const now = Date.parse('2027-11-30T18:00:00.000Z');
  const reading = parseAgyUsage({
    command: {
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [
            { name: 'Weekly limit', window: 'weekly', remaining_fraction: 0.5, reset_time: reset },
            { name: '5-hour limit', window: '5h', remaining_fraction: 0, reset_time: '2027-11-30T21:00:00.000Z' },
          ],
        }],
      },
    },
  }, now);
  expect(reading.kind).toBe('windows');
  if (reading.kind !== 'windows') return;
  expect(reading.windows[0]).toMatchObject({ window: 'weekly', usedPercent: 50 });
  expect(reading.windows[0].limitReached).toBeUndefined();
  expect(reading.windows[1]).toMatchObject({ window: '5h', usedPercent: 100, limitReached: true });
});

it('returns unknown evidence without spawning when the binary cannot be resolved', async () => {
  vi.mocked(resolveProcessLaunch).mockImplementationOnce(() => { throw new Error('executable unavailable'); });
  const reading = await probeAgyQuota({ binary: 'agy', cwd: '.', timeoutMs: 100, signal: new AbortController().signal });
  expect(reading).toEqual({ kind: 'windows', windows: [] });
  if (reading.kind === 'windows') expect(classifyQuota(reading.windows, Date.now()).state).toBe('unknown');
  expect(execFile).not.toHaveBeenCalled();
  expect(resolveProcessLaunch).toHaveBeenCalledWith('agy', ['usage', '--json'], {});
});

// The CLI can omit reset_time on whole groups while still reporting usage.
it('keeps all usage buckets when another group has no reset times (#5541)', () => {
  const now = Date.parse('2027-11-30T18:00:00.000Z');
  const raw = fixture([['weekly', '5h'], ['weekly', '5h']]);
  for (const b of raw.command.data.groups[1].buckets) Reflect.deleteProperty(b, 'reset_time');
  const reading = parseAgyUsage(raw, now);
  expect(reading.kind).toBe('windows');
  if (reading.kind !== 'windows') return;
  expect(reading.windows).toHaveLength(4);
  expect(reading.windows[2]).not.toHaveProperty('resetsAt');
  const view = classifyQuota(reading.windows, now);
  expect(view).toMatchObject({ state: 'known', asOf: new Date(now).toISOString() });
  expect(view.buckets?.[2]).toMatchObject({ usedPercent: 4, resetsAt: null });
  expect(antigravityAutoQuota('antigravity-cli', { ...view, source: 'cli_query' }, now, { group: 'Models 1' }))
    .toMatchObject({ state: 'known', weekly: { usedPercent: 4, resetsAt: null }, fiveHour: null });
});

it('accepts a null reset_time without discarding either group (#5760)', () => {
  expect(parseAgyUsage(AGY_GROUP_QUOTA_REPLY, AGY_QUOTA_AS_OF)).toEqual({ kind: 'windows', windows: AGY_GROUP_QUOTA_WINDOWS });
});

it.each(['invalid', 123])('rejects a supplied malformed reset time: %s', (resetTime) => {
  const raw = { command: { data: { groups: [{ name: 'Models', buckets: [
    { name: 'Weekly limit', window: 'weekly', remaining_fraction: 0.5, reset_time: resetTime },
  ] }] } } };
  expect(() => parseAgyUsage(raw, Date.now())).toThrow('shape unavailable');
});

it('carries sanitized public membership through classification and Auto projection', () => {
  const names = ['Gemini Neon', 'Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Gemini Argon', 'Orchestrator (Argon)'];
  const now = Date.parse('2027-11-30T18:00:00.000Z');
  const reading = parseAgyUsage({ command: { data: { groups: [
    { name: 'Gemini Models', description: `Models within this group: ${names.join(', ')}, gemini helium, , <private>, ${'x'.repeat(65)}`, buckets: [bucket('weekly')] },
    { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5', buckets: [{ ...bucket('weekly'), remaining_fraction: 0.5 }] },
  ] } } }, now);
  if (reading.kind !== 'windows') throw new Error('expected windows');
  expect(reading.windows[0].models).toEqual(names);
  expect(reading.windows[1].models).toEqual(['Claude Opus 5.5', 'Claude Sonnet 5.5']);
  expect(JSON.stringify(reading)).not.toContain('weekly-limit');
  expect(JSON.stringify(reading)).not.toContain('<private>');
  const view = classifyQuota(reading.windows, now);
  for (const model of ['gemini-helium-high', 'Gemini Helium (High)', 'helium', 'neon', 'hydrogen', 'carbon', 'Orchestrator (Carbon)', 'gemini-argon-high', 'argon', 'Orchestrator (Argon)', 'claude-opus-5-5-high', 'claude-sonnet-5-5-high', 'gpt-5']) {
    const group = /claude|gpt/.test(model) ? 'Claude and GPT models' : 'Gemini Models';
    expect(antigravityGroupForModel(model, view.buckets)).toBe(group);
    const scoped = antigravityAutoQuota('antigravity-cli', { ...view, source: 'cli_query' }, now, { model });
    expect(scoped.weekly?.usedPercent).toBe(group === 'Gemini Models' ? 4 : 50);
  }
});
it('caps membership at 32 sanitized unique names', () => {
  const raw = fixture([['weekly']]);
  raw.command.data.groups[0].description = `Models within this group: ${Array.from({ length: 40 }, (_, i) => `Gemini Model ${i}`).join(', ')}`;
  const reading = parseAgyUsage(raw, Date.now());
  if (reading.kind !== 'windows') throw new Error('expected windows');
  expect(reading.windows[0].models).toHaveLength(32);
});

it('excludes private paths and prose even after the membership prefix', () => {
  const raw = fixture([['weekly']]);
  raw.command.data.groups[0].description = 'Models within this group: projects/private-account-123, internal customer project, Gemini Helium, Gemini/private, Claude:private, GPT@private, Gemini internal customer project, Claude private-account-123, Gemini /etc/passwd, Claude user@example.com, Gemini: secret';
  const reading = parseAgyUsage(raw, Date.now());
  if (reading.kind !== 'windows') throw new Error('expected windows');
  expect(reading.windows[0].models).toEqual(['Gemini Helium']);
  expect(JSON.stringify(reading)).not.toMatch(/private|internal customer project/);
});

it.each(['Gemini Neon', 'Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Gemini Argon', 'Gemini 3 Pro', 'GPT-5.4', 'o3-mini', 'gemini-helium-high'])('accepts public display labels and slugs: %s', (model) => {
  const raw = fixture([['weekly']]);
  raw.command.data.groups[0].description = `Models within this group: ${model}`;
  const reading = parseAgyUsage(raw, Date.now());
  if (reading.kind !== 'windows') throw new Error('expected windows');
  expect(reading.windows[0].models).toEqual([model]);
});
