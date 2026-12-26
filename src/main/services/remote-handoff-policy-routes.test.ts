import { describe, expect, it, vi } from 'vitest';
import { HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
import type { HandoffPolicyView } from '../../shared/remote-handoff-policy';
import { HandoffPolicyError, type RemoteHandoffPolicy } from './remote-handoff-policy';
import { dispatchHandoffPolicyRoute } from './remote-handoff-policy-routes';

const owner = 'peer-1';
const projectId = 'project-1';
const intent = { epoch: 'a'.repeat(36), id: 'b'.repeat(36) };
const change = { kind: 'not-secret', paths: ['z.txt', 'café.txt'] };
const body = JSON.stringify({ intent, change });
const forbidden = { status: 403, body: { error: 'handoff_policy_authorization_changed' } };
const invalid = { status: 400, body: { error: 'invalid_handoff_policy' } };
type Request = Parameters<typeof dispatchHandoffPolicyRoute>[1];

// The multibyte path makes character count and byte count differ at the limit.
function paddedBody(bytes: number) {
  return Buffer.concat([Buffer.from(body), Buffer.alloc(bytes - Buffer.byteLength(body), ' ')]);
}

function setup() {
  const read = vi.fn<RemoteHandoffPolicy['read']>();
  const status = vi.fn<RemoteHandoffPolicy['status']>().mockReturnValue({ state: 'unknown' });
  const submit = vi.fn<RemoteHandoffPolicy['submit']>().mockResolvedValue({ state: 'completed' });
  const service: Pick<RemoteHandoffPolicy, 'read' | 'status' | 'submit'> = { read, status, submit };
  const current = vi.fn<() => void>();
  const capture = vi.fn(() => ({ owner, current }));
  const readBody = vi.fn<Request['readBody']>().mockResolvedValue(Buffer.from(body));
  const dispatch = (request: Omit<Request, 'readBody'>) =>
    dispatchHandoffPolicyRoute(service as RemoteHandoffPolicy, { ...request, readBody }, capture);
  const revoke = () => {
    current.mockImplementation(() => { throw new Error('expired'); });
  };
  return { read, status, submit, capture, readBody, dispatch, revoke };
}

describe('handoff policy authority', () => {
  it('refuses a failed capture before touching the request', async () => {
    const { capture, dispatch, readBody, submit } = setup();
    capture.mockImplementation(() => { throw new Error('no pairing'); });
    expect(await dispatch({ kind: 'submit' })).toStrictEqual(forbidden);
    expect(readBody).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('checks the captured authority before reading the body', async () => {
    const { revoke, dispatch, readBody, submit } = setup();
    revoke();
    expect(await dispatch({ kind: 'submit' })).toStrictEqual(forbidden);
    expect(readBody).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('rechecks authority immediately after reading, before submitting a valid change', async () => {
    const { revoke, readBody, submit, dispatch } = setup();
    readBody.mockImplementation(async () => {
      await Promise.resolve();
      revoke();
      return Buffer.from(body);
    });
    expect(await dispatch({ kind: 'submit' })).toStrictEqual(forbidden);
    expect(submit).not.toHaveBeenCalled();
  });

  it('withholds a successful result if authority changed during submission', async () => {
    const { revoke, dispatch, submit } = setup();
    submit.mockImplementation(async () => {
      await Promise.resolve();
      revoke();
      return { state: 'completed' };
    });
    expect(await dispatch({ kind: 'submit' })).toStrictEqual(forbidden);
    expect(submit).toHaveBeenCalledOnce();
  });
});

describe('handoff policy reads and status', () => {
  it('reads for the captured owner and passes a live authority check', async () => {
    const { dispatch, read, capture, readBody, revoke } = setup();
    const view: HandoffPolicyView = {
      feature: 'project-handoff-policy', projectId, projectName: 'Project', intent,
      bounds: HANDOFF_TRANSFER_DEFAULTS, notSecretPaths: [], historyActionIds: [],
    };
    read.mockResolvedValue(view);
    expect(await dispatch({ kind: 'read', projectId })).toStrictEqual({ status: 200, body: view });
    expect(capture).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledExactlyOnceWith(owner, projectId, expect.any(Function));
    expect(readBody).not.toHaveBeenCalled();
    revoke();
    expect(read.mock.calls[0][2]).toThrow('expired');
  });

  it('rejects invalid project IDs and intents before calling the service', async () => {
    const { dispatch, read, status } = setup();
    expect(await dispatch({ kind: 'read', projectId: 'constructor' })).toStrictEqual(invalid);
    expect(await dispatch({ kind: 'status', intent: { ...intent, id: 'bad' } })).toStrictEqual(invalid);
    expect(read).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it.each([['pending', 202], ['completed', 200], ['unknown', 200]] as const)(
    'returns a %s receipt with HTTP %i without submitting', async (state, http) => {
      const { dispatch, status, submit, readBody, revoke } = setup();
      status.mockReturnValue({ state });
      expect(await dispatch({ kind: 'status', intent })).toStrictEqual({ status: http, body: { state } });
      expect(status).toHaveBeenCalledExactlyOnceWith(owner, intent, expect.any(Function));
      expect(submit).not.toHaveBeenCalled();
      expect(readBody).not.toHaveBeenCalled();
      revoke();
      expect(status.mock.calls[0][2]).toThrow('expired');
    },
  );
});

describe('handoff policy submissions', () => {
  it('accepts exactly 64 KiB and forwards the parsed intent, sorted paths and live check', async () => {
    const { readBody, dispatch, submit, revoke } = setup();
    readBody.mockResolvedValue(paddedBody(65_536));
    expect(await dispatch({ kind: 'submit' })).toStrictEqual({ status: 200, body: { state: 'completed' } });
    expect(readBody).toHaveBeenCalledExactlyOnceWith(65_536);
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      owner, intent, { kind: 'not-secret', paths: ['café.txt', 'z.txt'] }, expect.any(Function),
    );
    revoke();
    expect(submit.mock.calls[0][3]).toThrow('expired');
  });

  it('rejects 64 KiB plus one byte even if the reader returned it', async () => {
    const { readBody, dispatch, submit } = setup();
    readBody.mockResolvedValue(paddedBody(65_537));
    expect(await dispatch({ kind: 'submit' })).toStrictEqual({
      status: 413, body: { error: 'handoff_policy_request_too_large' },
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it('maps a too_large reader rejection to a generic 413', async () => {
    const { readBody, dispatch, submit } = setup();
    readBody.mockRejectedValue({ code: 'too_large' });
    expect(await dispatch({ kind: 'submit' })).toStrictEqual({ ...invalid, status: 413 });
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid JSON', '{'],
    ['wrong keys', JSON.stringify({ intent, update: change })],
    ['extra keys', JSON.stringify({ intent, change, owner })],
    ['invalid intent', JSON.stringify({ intent: { ...intent, epoch: 'bad' }, change })],
    ['invalid change', JSON.stringify({ intent, change: { ...change, paths: ['x', 'x'] } })],
  ])('rejects %s before submission', async (_reason, input) => {
    const { readBody, submit, dispatch } = setup();
    readBody.mockResolvedValue(Buffer.from(input));
    expect(await dispatch({ kind: 'submit' })).toStrictEqual(invalid);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('handoff policy error responses', () => {
  it('preserves the public status and code of a policy error', async () => {
    const { dispatch, read } = setup();
    const error = new HandoffPolicyError('handoff_policy_busy', 429);
    error.message = 'private details';
    read.mockRejectedValue(error);
    expect(await dispatch({ kind: 'read', projectId })).toStrictEqual({
      status: 429, body: { error: 'handoff_policy_busy' },
    });
  });

  it('checks authority again before returning a policy error', async () => {
    const { dispatch, read, revoke } = setup();
    read.mockImplementation(async () => {
      await Promise.resolve();
      revoke();
      throw new HandoffPolicyError('handoff_policy_busy', 429);
    });
    expect(await dispatch({ kind: 'read', projectId })).toStrictEqual(forbidden);
  });

  it('does not disclose internal service errors', async () => {
    const { dispatch, read } = setup();
    read.mockRejectedValue(Object.assign(new Error('private path'), { status: 500, code: 'EIO' }));
    expect(await dispatch({ kind: 'read', projectId })).toStrictEqual(invalid);
  });
});
