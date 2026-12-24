import { describe, expect, it, vi } from 'vitest';
import { lazyFunctions } from './lazy-functions';

describe('lazyFunctions', () => {
  it('loads the module only when a function is called, and looks the function up then', async () => {
    const module = { double: (value: number) => value * 2, unused: () => 'unused' };
    const load = vi.fn(async () => module);
    const later = lazyFunctions(load, 'double');
    expect(Object.keys(later)).toEqual(['double']);
    expect(load).not.toHaveBeenCalled();

    expect(await later.double(2)).toBe(4);
    module.double = (value) => value * 3;
    expect(await later.double(2)).toBe(6);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('calls a function as a method, with exactly the arguments it was given', async () => {
    const service = { seen: [] as number[], async note(this: { seen: number[] }, ...args: string[]) { this.seen.push(args.length); return args; } };
    const later = lazyFunctions(async () => service, 'note');
    expect(await later.note()).toEqual([]);
    expect(await later.note('a', 'b')).toEqual(['a', 'b']);
    expect(service.seen).toEqual([0, 2]);
  });

  it('passes on what the function or the import throws', async () => {
    const failing = lazyFunctions(async () => ({ run: () => { throw new Error('run failed'); } }), 'run');
    await expect(failing.run()).rejects.toThrow('run failed');
    const missing = lazyFunctions(async (): Promise<{ run: () => void }> => { throw new Error('import failed'); }, 'run');
    await expect(missing.run()).rejects.toThrow('import failed');
  });
});
