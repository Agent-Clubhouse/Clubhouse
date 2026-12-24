import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
vi.mock('fs', async (original) => { const actual = await original<typeof import('fs')>(); return { ...actual, readSync: vi.fn(actual.readSync) }; });
import { readReadOnlyLaunchAgentPrimary } from './read-only-agent-target-witness';
let root: string;
const file = () => path.join(root, '.clubhouse', 'agents.json');
const put = (value: unknown) => fs.promises.writeFile(file(), JSON.stringify(value));
beforeEach(async () => { root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clubhouse-primary-metadata-'))); await fs.promises.mkdir(path.join(root, '.clubhouse')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.promises.rm(root, { recursive: true, force: true }); });
it('refuses invalid UTF-8 and leaves primary/backup/temp bytes untouched', async () => {
  const bytes = Buffer.concat([Buffer.from('[{"id":"target","name":"'), Buffer.from([0xff]), Buffer.from('"}]')]); await fs.promises.writeFile(file(), bytes); await fs.promises.writeFile(file() + '.bak', '[]'); await fs.promises.writeFile(file() + '.tmp-old', 'keep');
  expect(() => readReadOnlyLaunchAgentPrimary(root)).toThrow(); expect.soft(await fs.promises.readFile(file())).toEqual(bytes); expect.soft(await fs.promises.readFile(file() + '.bak', 'utf8')).toBe('[]'); expect.soft(await fs.promises.readFile(file() + '.tmp-old', 'utf8')).toBe('keep');
});
it('refuses a real same-path edit during its descriptor read and closes the admitted descriptor', async () => {
  await put([{ id: 'target', name: 'Before' }]); const actual = await vi.importActual<typeof import('fs')>('fs'); let fd: number | undefined, changed = false;
  const originalSize = actual.statSync(file()).size;
  vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof actual.readSync>) => { const result = actual.readSync(...args); fd = args[0]; if (!changed) {
    changed = true; actual.writeFileSync(file(), '[{"id":"target","name":"After!"}]');
    // Equal bytes avoid a later overflow/JSON-parse refusal masking this fence.
    // Explicit fixture mtime avoids relying on filesystem timestamp resolution.
    actual.utimesSync(file(), new Date(), new Date(Date.now() + 60_000));
    expect(actual.statSync(file()).size).toBe(originalSize);
  } return result; });
  expect(() => readReadOnlyLaunchAgentPrimary(root)).toThrow(); expect(changed).toBe(true); expect(fd).toBeTypeOf('number'); expect(() => actual.fstatSync(fd!)).toThrow();
});
it('rejects non-file metadata before decoding', async () => {
  await fs.promises.mkdir(file()); expect(() => readReadOnlyLaunchAgentPrimary(root)).toThrow();
});
