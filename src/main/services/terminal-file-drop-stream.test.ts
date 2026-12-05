import { removeTestTempDir } from '../../../test/temp-dir';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AnnexStreamScopes } from './annex-stream-scope';
import { TerminalFileDrops } from './terminal-file-drop';
import { TerminalDropTempStore } from './terminal-file-drop-store';
import { SEEN_TTL_MS } from './annex-control';
let root: string, service: TerminalFileDrops, store: TerminalDropTempStore, scopes: AnnexStreamScopes<EventEmitter>;
const bytes = Buffer.from('inert bytes'), owner = 'original-effective-pairing';
const manifest = { version: 1 as const, files: [{ name: 'untrusted $(filename).txt', bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }] };
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'K-private-stream-fixture-'));
  store = new TerminalDropTempStore(path.join(root, 'private'), 'posix', SEEN_TTL_MS);
  service = new TerminalFileDrops(store, SEEN_TTL_MS); scopes = new AnnexStreamScopes();
});
afterEach(async () => { scopes.clear(); service.dispose(); store.dispose(); await removeTestTempDir(root); });
function target(socket: EventEmitter, insert = vi.fn()) {
  const capture = scopes.capture(scopes.issue(socket, owner, () => {}), owner);
  return { current: () => capture.current(), onRetired: capture.onRetired, insert: vi.fn((text: string, current: () => void) => { current(); insert(text); }) };
}
it('immediately removes real temporary staging on original WS close without any new poll/request', async () => {
  const socket = new EventEmitter(), runtime = target(socket), admission = await service.begin(owner, manifest, runtime);
  const dir = path.join(root, 'private', 'staging', admission.operation);
  expect((await fs.stat(dir)).isDirectory()).toBe(true); socket.emit('close');
  await vi.waitFor(async () => { await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' }); });
  expect(runtime.insert).not.toHaveBeenCalled();
  expect(await service.status(owner, admission.operation, () => {})).toMatchObject({ state: 'refused', error: 'terminal_drop_not_inserted' });
});
it.each(['inserted', 'unknown'] as const)('keeps privately published %s bytes usable after socket retirement; status never inserts again', async disposition => {
  const socket = new EventEmitter(), insert = vi.fn(() => { if (disposition === 'unknown') throw new Error('uncertain native write'); });
  const runtime = target(socket, insert), admission = await service.begin(owner, manifest, runtime);
  await service.chunk(owner, admission, 0, 0, bytes.toString('base64'), () => {});
  const answer = await service.commit(owner, admission, () => {}); expect(answer.state).toBe(disposition);
  socket.emit('close');
  const published = path.join(root, 'private', 'retained', admission.operation, 'file-1.txt');
  expect(await fs.readFile(published)).toEqual(bytes);
  for (let i = 0; i < 3; i++) expect(await service.status(owner, admission.operation, () => {})).toEqual(answer);
  expect(await service.commit(owner, admission, () => {})).toEqual(answer); expect(insert).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(answer)).not.toContain(root); expect(JSON.stringify(answer)).not.toContain('filename');
});
