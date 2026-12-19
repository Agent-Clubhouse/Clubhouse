// SIMULATED only. No SDK or CLI. Cannot pass Gate F.
import { describe, expect, it } from 'vitest';
import { createQueryFixture } from './query-fixture';

const first = { launch: 'A', installationId: 'one', generation: 3, authority: 'red' };
const second = { launch: 'B', installationId: 'two', generation: 7, authority: 'blue' };

function pair(fixture = createQueryFixture()) {
  const a = fixture.openSession();
  const b = fixture.openSession();
  const input = { ...first };
  const handleA = a.admit(input);
  const handleB = b.admit(second);
  Object.assign(input, second); // Changing the launch input must not redirect the callback.
  return { ...fixture, a, b, handleA, handleB };
}

async function checkRouting(fixture: ReturnType<typeof createQueryFixture>) {
  const { a, b, handleA, handleB, receipts } = pair(fixture);
  // Deliver each event to the wrong callback with that callback's valid handle.
  const outcomes = await Promise.all([
    a.dispatch(b, handleB, 'lookup', 1),
    b.dispatch(a, handleA, 'lookup', 1),
  ]);
  if (outcomes.some(Boolean) || receipts.length) throw new Error('Cross-query dispatch accepted');
}

describe('SIMULATED per-query admission', () => {
  it('binds overlapping tool names and request numbers to separate authorities', async () => {
    const { a, b, handleA, handleB, receipts } = pair();
    expect(await Promise.all([
      a.dispatch(a, handleA, 'lookup', 1),
      b.dispatch(b, handleB, 'lookup', 1),
      a.dispatch(a, handleA, 'lookup', 1),
    ])).toEqual([true, true, false]);
    expect(receipts).toEqual([first, second]);
  });

  it('rejects swapped handles and a third unregistered session even with a valid handle', async () => {
    const { a, b, handleA, handleB, openSession, receipts } = pair();
    const third = openSession();
    expect(await a.dispatch(a, handleB, 'lookup', 1)).toBe(false);
    expect(await b.dispatch(b, handleA, 'lookup', 1)).toBe(false);
    expect(await third.dispatch(a, handleA, 'lookup', 1)).toBe(false);
    expect(await third.dispatch(third, handleA, 'lookup', 1)).toBe(false);
    expect(receipts).toEqual([]);
    expect(await a.dispatch(a, handleA, 'lookup', 1)).toBe(true);
  });

  it('refuses a second admission for either the session or the launch', () => {
    const { a, openSession } = pair();
    expect(() => a.admit({ ...first, launch: 'C' })).toThrow('Admission refused');
    expect(() => openSession().admit({ ...first })).toThrow('Admission refused');
  });

  it('fences queued and subsequent calls on close while the other query continues', async () => {
    const { a, b, handleA, handleB, receipts } = pair();
    const pending = a.dispatch(a, handleA, 'lookup', 1);
    a.close();
    expect(await pending).toBe(false);
    expect(await a.dispatch(a, handleA, 'lookup', 2)).toBe(false);
    expect(() => a.admit({ ...first, launch: 'C' })).toThrow('Admission refused');
    expect(await b.dispatch(b, handleB, 'lookup', 1)).toBe(true);
    expect(receipts).toEqual([second]);
  });

  it('rejects cross-query delivery', async () => {
    await checkRouting(createQueryFixture());
  });

  it('negative control fails the same proof when the routing check is removed', async () => {
    await expect(checkRouting(createQueryFixture('omit-routing-check')))
      .rejects.toThrow('Cross-query dispatch accepted');
  });
});
