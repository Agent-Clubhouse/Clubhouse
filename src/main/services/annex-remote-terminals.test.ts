import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteTerminals, type SatelliteBuffer } from './annex-remote-terminals';
import * as headlessTerminal from './pty-headless-terminal';

const SAT = 'aa:01';
const AGENT = 'agent-1';

describe('RemoteTerminals', () => {
  let reachable: boolean;
  const fetchBuffer = vi.fn<(satelliteId: string, agentId: string) => Promise<SatelliteBuffer | null>>();
  let terminals: RemoteTerminals;

  beforeEach(() => {
    reachable = true;
    fetchBuffer.mockReset().mockResolvedValue(null);
    terminals = new RemoteTerminals({ canReach: () => reachable, fetchBuffer, windowsPty: () => undefined });
  });
  afterEach(() => { terminals.forgetAll(); });

  /** A fetch that ends when told to. */
  function heldFetch() {
    let finish!: (buffer: SatelliteBuffer | null) => void;
    fetchBuffer.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    return { finish: (buffer: SatelliteBuffer | null) => finish(buffer) };
  }

  it('shows the satellite\'s buffer once, with only the live output it lacks', async () => {
    const fetch = heldFetch();
    const view = terminals.snapshot(SAT, AGENT);
    terminals.feed(SAT, AGENT, 'old ', 4);
    terminals.feed(SAT, AGENT, 'new', 7);
    fetch.finish({ data: 'old ', seq: 4 });
    expect((await view).data).toContain('old new');
    // The same chunk arriving late over the other connection adds nothing.
    expect(terminals.feed(SAT, AGENT, 'new', 7)).toEqual({ data: '', seq: 7 });
    await terminals.snapshot(SAT, AGENT);
    expect(fetchBuffer).toHaveBeenCalledOnce();
  });

  it('shares one fetch between views that open together', async () => {
    const fetch = heldFetch();
    const views = [terminals.snapshot(SAT, AGENT), terminals.snapshot(SAT, AGENT)];
    fetch.finish({ data: 'screen', seq: 6 });
    for (const view of await Promise.all(views)) expect(view.data).toContain('screen');
    expect(fetchBuffer).toHaveBeenCalledOnce();
  });

  it('fetches again when the connection dropped during the fetch', async () => {
    const fetch = heldFetch();
    fetchBuffer.mockResolvedValueOnce({ data: 'after', seq: 5 });
    const view = terminals.snapshot(SAT, AGENT);
    terminals.disconnected(SAT);
    fetch.finish({ data: 'before', seq: 6 });
    const { data } = await view;
    expect(data).toContain('after');
    expect(data).not.toContain('before');
    expect(fetchBuffer).toHaveBeenCalledTimes(2);
  });

  it('keeps showing the last screen while the satellite is away, and fetches once it is back', async () => {
    fetchBuffer.mockResolvedValueOnce({ data: 'kept', seq: 4 });
    await terminals.snapshot(SAT, AGENT);
    reachable = false;
    terminals.disconnected(SAT);
    expect((await terminals.snapshot(SAT, AGENT)).data).toContain('kept');
    expect(fetchBuffer).toHaveBeenCalledOnce();
    reachable = true;
    await terminals.snapshot(SAT, AGENT);
    expect(fetchBuffer).toHaveBeenCalledTimes(2);
  });

  it('says so when the satellite cannot send a terminal, and still shows live output', async () => {
    const fetch = heldFetch();
    const view = terminals.snapshot(SAT, AGENT);
    terminals.feed(SAT, AGENT, 'live', 4);
    fetch.finish({ data: '', unavailable: true });
    const { data } = await view;
    expect(data).toContain('too large to load here');
    expect(data).toContain('live');
  });

  it('replaces a shell\'s screen when it is reattached, with what arrived meanwhile', async () => {
    terminals.feed(SAT, 'shell', 'stale', 5);
    terminals.startReattach(SAT, 'shell');
    terminals.feed(SAT, 'shell', 'tail', 20);
    terminals.finishReattach(SAT, 'shell', { data: 'screen ', seq: 16 });
    const { data } = await terminals.snapshot(SAT, 'shell');
    expect(data).toContain('screen tail');
    expect(data).not.toContain('stale');
    expect(fetchBuffer).not.toHaveBeenCalled();
  });

  it('never counts backwards: an ended session\'s id starts past what it reached', async () => {
    terminals.feed(SAT, AGENT, 'x'.repeat(40));
    terminals.end(SAT, AGENT);
    expect(headlessTerminal.getSize(`remote:${SAT}:${AGENT}`)).toBeUndefined();
    expect(terminals.feed(SAT, AGENT, 'yy')).toEqual({ data: 'yy', seq: 42 });
  });

  it('a mirror dropped during its fetch does not come back', async () => {
    const fetch = heldFetch();
    const view = terminals.snapshot(SAT, AGENT);
    terminals.end(SAT, AGENT);
    fetch.finish({ data: 'gone', seq: 4 });
    expect((await view).data).toBe('');
    expect(headlessTerminal.getSize(`remote:${SAT}:${AGENT}`)).toBeUndefined();
  });

  it('forgets one satellite without touching another', () => {
    terminals.feed(SAT, AGENT, 'mine');
    terminals.feed('bb:02', AGENT, 'other');
    terminals.disconnected(SAT);
    expect(terminals.connection(SAT)).toBe(1);
    terminals.forget(SAT);
    expect(terminals.connection(SAT)).toBe(0);
    expect(headlessTerminal.getSize(`remote:${SAT}:${AGENT}`)).toBeUndefined();
    expect(headlessTerminal.getSize(`remote:bb:02:${AGENT}`)).toBeDefined();
  });
});
