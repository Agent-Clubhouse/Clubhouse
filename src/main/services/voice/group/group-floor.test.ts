import { describe, expect, it } from 'vitest';
import { GroupFloor } from './group-floor';

function floor() {
  const f = new GroupFloor();
  f.join('a');
  f.join('b');
  return f;
}

describe('GroupFloor', () => {
  it('addresses the first participant and lets one speak at a time, first come first served', () => {
    const f = floor();
    expect(f.addressed).toBe('a');
    expect(f.request('b')).toBe('go');
    expect(f.request('a')).toBe('hold');
    expect(f.audible).toBe('b');
    expect(f.drained('b')).toEqual({ grant: 'a' });
    expect(f.audible).toBe('a');
    expect(f.drained('a')).toEqual({});
    expect(f.audible).toBeNull();
  });

  it('does not put a leg in line when it asks not to wait', () => {
    const f = floor();
    f.request('a');
    expect(f.request('b', false)).toBe('hold');
    expect(f.isWaiting('b')).toBe(false);
    expect(f.drained('a')).toEqual({});
  });

  it('a drain from someone without the floor changes nothing', () => {
    const f = floor();
    f.request('a');
    expect(f.drained('b')).toEqual({});
    expect(f.audible).toBe('a');
  });

  it('the person speaking stops a speaker who is not addressed, never the addressed one', () => {
    const f = floor();
    f.request('a');
    expect(f.personSpoke()).toEqual({});
    f.drained('a');
    f.request('b');
    expect(f.personSpoke()).toEqual({ cancel: 'b' });
    expect(f.audible).toBeNull();
  });

  it('interrupt keeps the line; pick addresses and grants a waiting leg', () => {
    const f = floor();
    f.request('a');
    f.request('b');
    expect(f.interrupt()).toEqual({ cancel: 'a' });
    expect(f.isWaiting('b')).toBe(true);
    expect(f.pick('b')).toEqual({ grant: 'b' });
    expect(f.addressed).toBe('b');
    expect(f.audible).toBe('b');
  });

  it('pick with nothing waiting frees the floor for the picked leg', () => {
    const f = floor();
    f.request('a');
    expect(f.pick('b')).toEqual({ cancel: 'a' });
    expect(f.audible).toBeNull();
    expect(f.heard('b')).toBe(true);
    expect(f.heard('a')).toBe(false);
  });

  it('muting takes the floor and the mic away and skips the muted leg in line', () => {
    const f = floor();
    f.request('a');
    f.request('b');
    expect(f.setMuted('a', true)).toEqual({ cancel: 'a', grant: 'b' });
    expect(f.addressed).toBe('b');
    expect(f.request('a')).toBe('hold');
    expect(f.isWaiting('a')).toBe(false);
  });

  it('leaving passes the floor and the mic on', () => {
    const f = floor();
    f.request('a');
    f.request('b');
    expect(f.leave('a')).toEqual({ grant: 'b' });
    expect(f.addressed).toBe('b');
    expect(f.request('a')).toBe('hold');
  });
});
