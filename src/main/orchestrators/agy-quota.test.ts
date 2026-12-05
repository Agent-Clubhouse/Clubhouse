import { afterEach, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import { parseAgyUsage, probeAgyQuota } from './quota-probes';
import { autoPolicySkip, classifyQuota } from '../../shared/helper-routing';
vi.mock('child_process', async (original) => ({ ...await original<typeof import('child_process')>(), execFile: vi.fn() }));
vi.mock('../util/shell', () => ({ buildCliSpawnEnv: () => ({}) }));
const reset = '2027-12-01T00:00:00.000Z';
// Handwritten public limit fields only; no captured CLI output.
const bucket = (window: string) => ({ id: 'weekly-limit', name: 'Gemini limit', window, remaining_fraction: 0.96, reset_time: reset });
const fixture = (windows: string[][]) => ({ command: { data: { groups: windows.map((ws, i) => ({ name: `Models ${i}`, description: 'Plan limits', buckets: ws.map(bucket) })) } } });
afterEach(() => vi.clearAllMocks());
it.each([{ groups: [['weekly']] }, { groups: [['weekly', 'daily'], ['hourly']] }])('parses generic groups and windows $groups', ({ groups }) => {
  const reading = parseAgyUsage(fixture(groups), Date.now());
  expect(reading.kind).toBe('windows');
  if (reading.kind !== 'windows') return;
  expect(reading.windows).toHaveLength(groups.flat().length);
  expect(reading.windows[0]).toMatchObject({ group: 'Models 0', bucket: 'Gemini limit', window: 'weekly', usedPercent: 4 });
  expect(JSON.stringify(reading)).not.toContain('weekly-limit');
  const view = classifyQuota(reading.windows, Date.now());
  expect(view.buckets).toHaveLength(reading.windows.length);
  expect(autoPolicySkip('antigravity-cli', true)).toBe('auto_not_supported');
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
  await expect(probeAgyQuota({ binary: '/bin/agy', cwd: '/tmp', timeoutMs: 100, signal: new AbortController().signal })).rejects.toThrow('agy usage unavailable');
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(vi.mocked(execFile).mock.calls[0][1]).toEqual(['usage', '--json']);
  expect(vi.mocked(execFile).mock.calls[0][2]).toMatchObject({ timeout: 100, shell: false });
  expect(classifyQuota([], Date.now()).state).toBe('unknown');
});
