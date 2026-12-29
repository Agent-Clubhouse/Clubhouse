import { describe, expect, it } from 'vitest';
import { memoryMark, MemoryWasResetError, withMemoryReset, withMemoryWork } from './dispatcher-memory-gate';

/** A promise and what settles it, so each test decides the order. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}
const turns = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('memory gate (#6754)', () => {
  it('runs saves together, and a reset only once every one under way is done', async () => {
    const order: string[] = [];
    const [a, b] = [gate(), gate()];
    const saves = [
      withMemoryWork(async () => { order.push('a'); await a.opened; order.push('a done'); }),
      withMemoryWork(async () => { order.push('b'); await b.opened; order.push('b done'); }),
    ];
    const reset = withMemoryReset(async () => { order.push('reset'); });
    b.open();
    await turns();
    expect(order).toEqual(['a', 'b', 'b done']);
    a.open();
    await Promise.all([...saves, reset]);
    expect(order).toEqual(['a', 'b', 'b done', 'a done', 'reset']);
  });

  it('drops a save a reset held, runs one that asked to, and takes new ones afterwards', async () => {
    const hold = gate();
    const order: string[] = [];
    const reset = withMemoryReset(async () => { await hold.opened; order.push('reset'); });
    const dropped = withMemoryWork(async () => { order.push('dropped'); });
    const kept = withMemoryWork(async () => { order.push('kept'); return 'saved'; }, { afterReset: 'run' });
    const refused = expect(dropped).rejects.toBeInstanceOf(MemoryWasResetError);
    await turns();
    expect(order).toEqual([]);
    hold.open();
    await reset;
    await refused;
    expect(await kept).toBe('saved');
    expect(await withMemoryWork(async () => 'later')).toBe('later');
    expect(order).toEqual(['reset', 'kept']);
  });

  it('never holds a job started inside one under way, so a waiting reset can\'t deadlock it', async () => {
    const started = gate();
    const go = gate();
    const save = withMemoryWork(async () => {
      started.open();
      await go.opened;
      return withMemoryWork(() => withMemoryWork(async () => 'inner'));
    });
    await started.opened;
    const reset = withMemoryReset(() => withMemoryWork(async () => 'laid out'));
    go.open();
    expect(await save).toBe('inner');
    expect(await reset).toBe('laid out');
  });

  it('holds work a finished job left behind: it no longer counts as inside', async () => {
    const later = gate();
    let left!: Promise<string>;
    await withMemoryWork(async () => { left = later.opened.then(() => withMemoryWork(async () => 'written')); });
    const refused = expect(left).rejects.toBeInstanceOf(MemoryWasResetError);
    const hold = gate();
    const reset = withMemoryReset(() => hold.opened);
    later.open();
    await turns();
    hold.open();
    await reset;
    await refused;
  });

  it('waits for work left behind while it is still writing', async () => {
    const writing = gate();
    const finish = gate();
    const order: string[] = [];
    await withMemoryWork(async () => {
      void withMemoryWork(async () => { writing.open(); await finish.opened; order.push('left behind'); });
      await writing.opened;
    });
    const reset = withMemoryReset(async () => { order.push('reset'); });
    await turns();
    expect(order).toEqual([]);
    finish.open();
    await reset;
    expect(order).toEqual(['left behind', 'reset']);
  });

  it('lets saves go after a reset or a save that failed, and runs resets one at a time', async () => {
    await expect(withMemoryWork(async () => { throw new Error('disk full'); })).rejects.toThrow('disk full');
    const order: string[] = [];
    const hold = gate();
    const first = withMemoryReset(async () => { order.push('first'); await hold.opened; throw new Error('busy'); });
    const second = withMemoryReset(async () => { order.push('second'); });
    const held = withMemoryWork(async () => { order.push('held'); }, { afterReset: 'run' });
    const failed = expect(first).rejects.toThrow('busy');
    await turns();
    expect(order).toEqual(['first']);
    hold.open();
    await failed;
    await Promise.all([second, held]);
    expect(order).toEqual(['first', 'second', 'held']);
  });

  it('drops a save marked before a reset ended, although it only got here after', async () => {
    const before = memoryMark();
    const hold = gate();
    const reset = withMemoryReset(() => hold.opened);
    const during = memoryMark();
    hold.open();
    await reset;
    for (const since of [before, during]) await expect(withMemoryWork(async () => 'saved', { since })).rejects.toBeInstanceOf(MemoryWasResetError);
    expect(await withMemoryWork(async () => 'saved', { since: memoryMark() })).toBe('saved');
  });

  it('refuses a reset from inside a save rather than waiting on itself', async () => {
    await expect(withMemoryWork(() => withMemoryReset(async () => undefined))).rejects.toThrow('from inside a save');
    expect(await withMemoryWork(async () => 'fine')).toBe('fine');
  });
});
