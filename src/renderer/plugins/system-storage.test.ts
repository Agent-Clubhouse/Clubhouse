import { describe, expect, it, vi } from 'vitest';
import { writeSystemValue } from './system-storage';

describe('writeSystemValue()', () => {
  /** Holds each write until it is ended. */
  function slowDisk() {
    const writes: Array<{ value: unknown; end: () => void; fail: () => void }> = [];
    vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockImplementation(({ value }) => new Promise<void>((resolve, reject) => {
      writes.push({ value, end: resolve, fail: () => reject(new Error('ENOSPC')) });
    }));
    return writes;
  }

  it('writes the same key one after the other', async () => {
    const writes = slowDisk();
    const first = writeSystemValue('list', ['a']);
    const second = writeSystemValue('list', ['a', 'b']);
    expect(writes.map(({ value }) => value)).toEqual([['a']]);

    writes[0].end();
    await first;
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1].value).toEqual(['a', 'b']);
    writes[1].end();
    await second;
  });

  it('writes the next value also when the one before could not be saved', async () => {
    const writes = slowDisk();
    const first = writeSystemValue('list', ['a']);
    const second = writeSystemValue('list', ['b']);

    writes[0].fail();
    await expect(first).rejects.toThrow('ENOSPC');
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    writes[1].end();
    await expect(second).resolves.toBeUndefined();
  });

  it('does not let one key wait for another', async () => {
    const writes = slowDisk();
    const saving = [writeSystemValue('one', 1), writeSystemValue('two', 2)];
    expect(writes).toHaveLength(2);
    for (const { end } of writes) end();
    await Promise.all(saving);
  });
});
