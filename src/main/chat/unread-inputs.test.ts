import { describe, expect, it, vi } from 'vitest';
import { UnreadInputs } from './unread-inputs';

describe('UnreadInputs', () => {
  it('reports an input once it is read, whichever is seen first, and never another one', () => {
    const inputs = new UnreadInputs(), a = vi.fn(), b = vi.fn();
    inputs.expect('a', a);
    inputs.read('b');
    inputs.read(undefined);
    inputs.read(null);
    expect(a).not.toHaveBeenCalled();
    inputs.expect('b', b);
    expect(b).toHaveBeenCalledOnce();
    inputs.read('a');
    inputs.read('a');
    expect(a).toHaveBeenCalledOnce();
  });

  it('is bounded', () => {
    const inputs = new UnreadInputs(), first = vi.fn(), early = vi.fn();
    inputs.expect('first', first);
    for (let i = 0; i < 256; i++) inputs.expect(`more-${i}`, vi.fn());
    inputs.read('first');
    expect(first).not.toHaveBeenCalled();
    inputs.read('early');
    for (let i = 0; i < 64; i++) inputs.read(`other-${i}`);
    inputs.expect('early', early);
    expect(early).not.toHaveBeenCalled();
  });
});
