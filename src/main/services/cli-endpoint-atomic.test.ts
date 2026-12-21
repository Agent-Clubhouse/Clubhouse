import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ dir: '' }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => fixture.dir }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { publishCliEndpoint, unpublishCliEndpoint } from './cli-endpoint';

beforeEach(() => { fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-atomic-')); });
afterEach(() => {
  vi.restoreAllMocks();
  unpublishCliEndpoint();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

it('opens the token privately and flushes it before publishing', async () => {
  const events: string[] = [];
  const open = fs.promises.open;
  const rename = fs.promises.rename;
  const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const sync = handle.sync.bind(handle);
    vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); events.push('sync'); });
    return handle;
  });
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (...args) => {
    events.push('rename');
    await rename(...args);
  });
  await publishCliEndpoint(1234);
  expect(openSpy).toHaveBeenCalledWith(expect.stringContaining('.cli-endpoint.json.tmp-'), 'wx', 0o600);
  expect(events).toEqual(['sync', 'rename']);
  if (process.platform !== 'win32') expect(fs.statSync(path.join(fixture.dir, 'cli-endpoint.json')).mode & 0o777).toBe(0o600);
});

it('removes its temporary token when rename fails and preserves the old endpoint', async () => {
  const file = path.join(fixture.dir, 'cli-endpoint.json');
  fs.writeFileSync(file, 'old');
  vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('injected rename failure'));
  await expect(publishCliEndpoint(1234)).rejects.toThrow('injected rename failure');
  expect(fs.readFileSync(file, 'utf8')).toBe('old');
  expect(fs.readdirSync(fixture.dir)).toEqual(['cli-endpoint.json']);
});
