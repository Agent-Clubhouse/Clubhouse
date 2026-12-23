import { describe, expect, it, vi } from 'vitest';
import { answerWith, changing, isRouteAnswer, refuse, revoked, saving, whileAuthorized, type ParityAccess } from './annex-parity-access';
import type { ParityReply } from './annex-parity-routes';

const REVOKED: ParityReply = { status: 403, body: { error: 'authorization_revoked' } };
const OK: ParityReply = { status: 200, body: 'done' };

/** Access that ends when `end()` is called. */
function pairing() {
  let paired = true;
  return { authorized: () => paired, end: () => { paired = false; } };
}

describe('whileAuthorized', () => {
  it('does not start a route for a caller who may not ask', async () => {
    const route = vi.fn(async () => OK);
    expect(await whileAuthorized(() => false, route)).toEqual(REVOKED);
    expect(route).not.toHaveBeenCalled();
  });

  it('gives a step its result, from a value or a promise', async () => {
    const reply = await whileAuthorized(() => true, async ({ step }) => (
      { status: 200, body: [await step(() => 1), await step(async () => 2)] }
    ));
    expect(reply).toEqual({ status: 200, body: [1, 2] });
  });

  it('stops before the next step once access has ended', async () => {
    const { authorized, end } = pairing();
    const next = vi.fn();
    const reply = await whileAuthorized(authorized, async ({ step }) => {
      await step(async () => { end(); });
      await step(next);
      return OK;
    });
    expect(reply).toEqual(REVOKED);
    expect(next).not.toHaveBeenCalled();
  });

  it('says access ended, not why a step failed, when both happened', async () => {
    const { authorized, end } = pairing();
    const refusal = vi.fn(() => refuse(404, 'agent_not_found'));
    const reply = await whileAuthorized(authorized, async ({ step }) => {
      await step(async () => { end(); throw new Error('secret path'); }, refusal);
      return OK;
    });
    expect(reply).toEqual(REVOKED);
    expect(refusal).not.toHaveBeenCalled();
  });

  it.each([
    ['throws', (): never => { throw new Error('no such agent'); }],
    ['rejects', async (): Promise<never> => { throw new Error('no such agent'); }],
  ])('answers a step that %s with its refusal', async (_how, work) => {
    const reply = await whileAuthorized(() => true, async ({ step }) => {
      await step(work, (error) => refuse(404, 'agent_not_found', (error as Error).message));
      return OK;
    });
    expect(reply).toEqual({ status: 404, body: { error: 'agent_not_found', message: 'no such agent' } });
  });

  it('throws on a failure without a refusal, as it was', async () => {
    const failure = new Error('disk full');
    const failing = (refusal?: () => undefined | Promise<undefined>) => whileAuthorized(() => true, async ({ step }) => {
      await step(async () => { throw failure; }, refusal);
      return OK;
    });
    await expect(failing()).rejects.toBe(failure);
    await expect(failing(() => undefined)).rejects.toBe(failure);
    await expect(failing(async () => undefined)).rejects.toBe(failure);
  });

  it('keeps an answer given inside a step, without asking its refusal', async () => {
    const refusal = vi.fn();
    const reply = await whileAuthorized(() => true, async ({ step }) => {
      await step(() => answerWith(refuse(400, 'invalid_id')), refusal);
      return OK;
    });
    expect(reply).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(refusal).not.toHaveBeenCalled();
  });

  it('waits for a refusal that has to look something up', async () => {
    const reply = await whileAuthorized(() => true, async ({ step }) => {
      await step(() => { throw new Error('no'); }, async () => refuse(409, 'refused'));
      return OK;
    });
    expect(reply).toEqual({ status: 409, body: { error: 'refused' } });
  });

  it.each([
    ['succeeded', async (): Promise<number> => 1, 'made'],
    ['failed', async (): Promise<number> => { throw new Error('no'); }, undefined],
  ] as const)('lets a change that %s say what became of it when access ended', async (how, work, error) => {
    const { authorized, end } = pairing();
    const ended = vi.fn((succeeded: boolean) => (succeeded ? refuse(409, 'made') : undefined));
    const route = ({ step }: ParityAccess): Promise<ParityReply> => step<unknown>(async () => { if (paired) end(); return work(); }, () => refuse(400, 'refused'), ended).then(() => OK);
    let paired = true;
    expect(await whileAuthorized(authorized, route)).toEqual(error ? refuse(409, error) : REVOKED);
    expect(ended.mock.calls).toEqual([[how === 'succeeded']]);

    paired = false;
    ended.mockClear();
    expect((await whileAuthorized(() => true, route)).status).toBe(how === 'succeeded' ? 200 : 400);
    expect(ended).not.toHaveBeenCalled();
  });

  it('lets a service stop right before its change, with an error telemetry knows', async () => {
    const { authorized, end } = pairing();
    const changed = vi.fn();
    let thrown: unknown;
    const service = async (begin: ParityAccess['check']) => {
      end();
      try { begin(); } catch (error) { thrown = error; throw error; }
      changed();
    };
    expect(await whileAuthorized(authorized, async ({ step, check }) => { await step(() => service(check)); return OK; })).toEqual(REVOKED);
    expect(changed).not.toHaveBeenCalled();
    expect(thrown).toMatchObject({ message: 'authorization_revoked' });
  });
});

describe('refuse', () => {
  it('has a message only when given one', () => {
    expect(refuse(400, 'invalid_id')).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(Object.keys(refuse(400, 'invalid_id').body as object)).toEqual(['error']);
    expect(refuse(409, 'busy', 'Later')).toEqual({ status: 409, body: { error: 'busy', message: 'Later' } });
    expect(revoked()).toEqual(REVOKED);
  });
});

describe('changing', () => {
  const UNKNOWN: ParityReply = { status: 409, body: { error: 'unknown' }, committed: true };
  /** A change that begins when `begin()` is called. */
  const change = (work: (at: { begin: () => void; end: () => void; check: () => void }) => void, refusal?: () => ParityReply) => {
    const { authorized, end } = pairing();
    let begun = false;
    return whileAuthorized(authorized, (access) => changing(access, { made: () => begun, ended: UNKNOWN, failed: UNKNOWN, refusal }, async (check) => {
      work({ begin: () => { begun = true; }, end, check });
      return OK;
    }));
  };
  const fail = (): never => { throw new Error('disk full'); };

  it('marks an answer as committed only once the change was made', async () => {
    expect(await change(({ begin }) => begin())).toEqual({ ...OK, committed: true });
    expect(await change(() => {})).toEqual(OK);
  });

  it('answers a failure from before the change with its refusal, or throws it on', async () => {
    expect(await change(fail, () => refuse(409, 'refused'))).toEqual(refuse(409, 'refused'));
    await expect(change(fail)).rejects.toThrow('disk full');
  });

  it('says access ended when nothing was changed by then', async () => {
    expect(await change(({ end }) => end())).toEqual(REVOKED);
    expect(await change(({ end }) => { end(); fail(); }, () => refuse(409, 'refused'))).toEqual(REVOKED);
    expect(await change(({ end, check, begin }) => { end(); check(); begin(); })).toEqual(REVOKED);
  });

  it('cannot say how a change went that failed, or lost its access, after it began', async () => {
    expect(await change(({ begin }) => { begin(); fail(); }, () => refuse(409, 'refused'))).toEqual(UNKNOWN);
    expect(await change(({ begin, end }) => { begin(); end(); })).toEqual(UNKNOWN);
    expect(await change(({ begin, end }) => { begin(); end(); fail(); })).toEqual(UNKNOWN);
    expect(await change(({ begin, end, check }) => { begin(); end(); check(); })).toEqual(UNKNOWN);
  });
});

describe('saving', () => {
  const MADE: ParityReply = { status: 409, body: { error: 'authorization_revoked_after_commit', committed: true }, committed: true };
  const fail = (): never => { throw new Error('disk full'); };
  const save = async (work: (at: { check: () => void; made: () => void; end: () => void }) => void, refusal?: () => ParityReply) => {
    const { authorized, end } = pairing();
    const shown = vi.fn();
    const reply = await whileAuthorized(authorized, (access) => saving(access, async (at) => { await null; work({ ...at, end }); return OK; }, { shown, refusal })).catch((error: Error) => error.message);
    return [reply, shown.mock.calls.length];
  };

  it('shows and marks only what was saved', async () => {
    expect(await save(({ check, made }) => { check(); made(); })).toEqual([{ ...OK, committed: true }, 1]);
    expect(await save(({ check }) => check())).toEqual([OK, 0]);
  });

  it('stops before saving once access has ended, and says it was saved after', async () => {
    expect(await save(({ end, check, made }) => { end(); check(); made(); })).toEqual([REVOKED, 0]);
    expect(await save(({ end, made }) => { made(); end(); })).toEqual([MADE, 1]);
    expect(await save(({ end, made, check }) => { made(); end(); check(); })).toEqual([MADE, 1]);
    expect(await save(({ end, made }) => { made(); end(); fail(); })).toEqual([MADE, 1]);
  });

  it('shows what was saved before a failure, which is answered as usual', async () => {
    expect(await save(({ made }) => { made(); fail(); })).toEqual(['disk full', 1]);
    expect(await save(({ made }) => { made(); fail(); }, () => refuse(409, 'refused'))).toEqual([refuse(409, 'refused'), 1]);
    expect(await save(fail, () => refuse(409, 'refused'))).toEqual([refuse(409, 'refused'), 0]);
  });

  it('does not begin once access has ended', async () => {
    const { authorized, end } = pairing();
    const work = vi.fn(async () => OK);
    expect(await whileAuthorized(authorized, async (access) => { end(); return saving(access, work); })).toEqual(REVOKED);
    expect(work).not.toHaveBeenCalled();
  });
});

it('knows the error that ends a route from any other', () => {
  const thrown = (run: () => void): unknown => { try { run(); } catch (error) { return error; } return undefined; };
  expect(isRouteAnswer(thrown(() => answerWith(revoked())))).toBe(true);
  expect(isRouteAnswer(new Error('authorization_revoked'))).toBe(false);
});
