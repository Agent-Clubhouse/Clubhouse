import { expect, it } from 'vitest';
import { parseRemoteWatchCredential, parseRemoteWatchIntent, REMOTE_FILE_WATCH_HEADER } from './remote-file-watch';
import { parseControlMessage } from './annex-control-protocol';
const uuid = '12345678-1234-4234-8234-123456789abc';
const credential = { version: 1, watch: uuid, generation: uuid, window: uuid, token: 'a'.repeat(64) };
it('carries the bounded private header through control GET and DELETE without placing it in the URL', () => {
  const header = JSON.stringify(credential); expect(parseRemoteWatchCredential(header)).toEqual(credential);
  for (const method of ['GET', 'DELETE']) {
    const path = `/api/v1/file-watches/${uuid}${method === 'GET' ? '/events?after=0' : ''}`;
    const parsed = parseControlMessage(JSON.stringify({ v: 1, type: 'request', id: 'watch', method, path, headers: { [REMOTE_FILE_WATCH_HEADER]: header } }));
    expect(parsed).toMatchObject({ ok: true, message: { method, path, headers: { [REMOTE_FILE_WATCH_HEADER]: header } } });
    expect(path).not.toContain(credential.token);
  }
});
it.each([undefined, ['duplicate'], '{', 'x'.repeat(1025), JSON.stringify({ ...credential, version: 2 }), JSON.stringify({ ...credential, token: 'short' }), JSON.stringify({ ...credential, window: 'not-an-id' }), JSON.stringify({ ...credential, unknown: 'secret' })])('refuses malformed/oversized private credential %#', value => {
  expect(() => parseRemoteWatchCredential(value)).toThrow('watch_invalid');
});
it('refuses oversized private header in the actual reverse parser before dispatch', () => {
  expect(parseControlMessage(JSON.stringify({ v: 1, type: 'request', id: 'watch', method: 'GET', path: `/api/v1/file-watches/${uuid}/events?after=0`, headers: { [REMOTE_FILE_WATCH_HEADER]: 'x'.repeat(1025) } }))).toMatchObject({ ok: false });
});
it.each([
  { version: 2, target: { projectId: 'p' }, glob: '**/*' },
  { version: 1, target: { projectId: 'p', root: 'x'.repeat(4097) }, glob: '**/*' },
  { version: 1, target: { projectId: 'p', grant: true }, glob: '**/*' },
  { version: 1, target: { projectId: 'p' }, glob: 'x'.repeat(4097) },
])('refuses invalid intent %# before host path lookup', value => { expect(() => parseRemoteWatchIntent(value)).toThrow('watch_invalid'); });
