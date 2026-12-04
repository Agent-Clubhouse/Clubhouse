import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AnnexPeerClientsStore, PEER_CLIENT_LIMIT, PEER_CLIENT_WRITE_DELAY_MS } from './annex-peer-clients';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
const association = 'a'.repeat(64);
const replacement = 'b'.repeat(64);
let directory: string;
let file: string;
let trustFile: string;
let store: AnnexPeerClientsStore;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-peer-clients-'));
  file = path.join(directory, 'annex-peer-clients.json');
  trustFile = path.join(directory, 'annex-peers.json');
  fs.writeFileSync(trustFile, '[{"credential":"pairing-must-survive"}]\n');
  store = new AnnexPeerClientsStore(file);
});
afterEach(() => { store.dispose(); vi.restoreAllMocks(); vi.useRealTimers(); fs.rmSync(directory, { recursive: true, force: true }); });

describe('separate atomic informational client store', () => {
  it.each(['partial-ENOSPC', 'rename'])('preserves trust bytes and the previous complete metadata on %s failure', async (failure) => {
    const trust = fs.readFileSync(trustFile);
    store.observe('peer', association, { version: '1.0.0' });
    await store.flush();
    const previous = fs.readFileSync(file);
    if (failure === 'partial-ENOSPC') {
      const open = fs.promises.open.bind(fs.promises);
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        vi.spyOn(handle, 'writeFile').mockImplementation(async () => {
          await handle.write('{"partial":');
          throw Object.assign(new Error('No space left'), { code: 'ENOSPC' });
        });
        return handle;
      });
    } else {
      vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('Rename failed'), { code: 'EIO' }));
    }
    store.observe('peer', association, { version: '2.0.0' });
    await expect(store.flush()).resolves.toBeUndefined();
    expect(fs.readFileSync(trustFile)).toEqual(trust);
    expect(fs.readFileSync(file)).toEqual(previous);
    expect(fs.readdirSync(directory).sort()).toEqual(['annex-peer-clients.json', 'annex-peers.json']);
    const recovered = new AnnexPeerClientsStore(file);
    expect(recovered.get('peer', association)).toEqual({ version: '1.0.0' });
    recovered.dispose();
  }, 15_000); // Atomic filesystem failure/recovery took 5,048ms on Windows CI.

  it.each(['{"partial":', 'null', '[{"peer":"peer","association":"bad","client":{"version":"1"}}]'])('treats corrupt metadata as unknown without recovery writes: %s', (bytes) => {
    fs.writeFileSync(file, bytes);
    const recovered = new AnnexPeerClientsStore(file);
    expect(recovered.get('peer', association)).toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(fs.readdirSync(directory).sort()).toEqual(['annex-peer-clients.json', 'annex-peers.json']);
    recovered.dispose();
  });

  it('coalesces rapid reconnects, ignores unchanged observations, and persists private validated metadata', async () => {
    vi.useFakeTimers();
    const rename = vi.spyOn(fs.promises, 'rename');
    for (let index = 0; index < 100; ++index) store.observe('peer', association, { version: String(index), token: 'discarded' });
    expect(rename).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PEER_CLIENT_WRITE_DELAY_MS);
    await store.flush();
    expect(rename).toHaveBeenCalledTimes(1);
    expect(store.observe('peer', association, { version: '99' })).toBe(false);
    await vi.advanceTimersByTimeAsync(PEER_CLIENT_WRITE_DELAY_MS * 10);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([{ peer: 'peer', association, client: { version: '99' } }]);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('serializes a trust change during a pending write and never associates old metadata with new trust', async () => {
    const rename = fs.promises.rename.bind(fs.promises);
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (...args) => { started(); await held; await rename(...args); });
    store.observe('peer', association, { version: 'old' });
    const pending = store.flush();
    await began;
    expect(store.get('peer', replacement)).toBeNull();
    store.observe('peer', replacement, { version: 'new' });
    release(); await pending; await store.flush();
    const recovered = new AnnexPeerClientsStore(file);
    expect(recovered.get('peer', association)).toBeNull();
    expect(recovered.get('peer', replacement)).toEqual({ version: 'new' });
    expect(fs.readFileSync(trustFile, 'utf8')).toBe('[{"credential":"pairing-must-survive"}]\n');
    recovered.dispose();
  });

  it('bounds retained records and rejects oversized files', async () => {
    for (let index = 0; index <= PEER_CLIENT_LIMIT; ++index) store.observe(String(index), association, { app: 'desktop', version: '1' });
    await store.flush();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toHaveLength(PEER_CLIENT_LIMIT);
    expect(store.get('0', association)).toBeNull();
    fs.writeFileSync(file, ' '.repeat(256 * 1024 + 1));
    const recovered = new AnnexPeerClientsStore(file);
    expect(recovered.get('1', association)).toBeNull();
    recovered.dispose();
  });
});
