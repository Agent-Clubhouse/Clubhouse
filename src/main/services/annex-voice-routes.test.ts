import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { AnnexVoiceBroker } from './annex-voice-broker';
import { VOICE_ADMISSION_RETIRED, VOICE_ROUTES, abandonUnpublishedStart, answerVoiceRoute, createVoiceStartAbortController, publishVoiceAnswer, badRequestAnswer, notPairedAnswer, voiceAdmissionAssertion, voiceRouteTakesBody, writeVoiceAnswer, type VoiceRouteKind } from './annex-voice-routes';

const caller = { deviceId: 'phone-1', pairingIncarnation: 'abc123' };

function fakeBroker(): AnnexVoiceBroker & Record<string, ReturnType<typeof vi.fn>> {
  return {
    start: vi.fn(async () => ({ status: 200, body: { sessionId: 'vb_1', answerSdp: 'v=0', expiresAt: 1 } })),
    renegotiate: vi.fn(async () => ({ status: 501, body: { code: 'renegotiate_unsupported', message: 'no' } })),
    hangUp: vi.fn(async () => ({ status: 200, body: { ended: true } })),
    summary: vi.fn(async () => ({ status: 410, body: { code: 'session_gone', message: 'gone' } })),
    transcript: vi.fn(async () => ({ status: 200, body: { lines: [] } })),
    availability: vi.fn(() => ({ status: 200, body: { dispatcherId: 'd1', voice: { reasons: [] } } })),
    heartbeat: vi.fn(),
    onDeviceRevoked: vi.fn(async () => undefined),
    onSuspend: vi.fn(async () => undefined),
    recheck: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
    liveSessionIds: vi.fn(() => []),
    groupDelegation: vi.fn(async () => ({ status: 200, body: { applied: true } })),
    groupRelay: vi.fn(async () => ({ status: 200, body: { applied: true } })),
    groupCue: vi.fn(async () => ({ status: 200, body: { applied: true } })),
    groupHosts: vi.fn(async () => ({ status: 200, body: { eligible: [], unavailable: [] } })),
    groupPrepareAdd: vi.fn(async () => ({ status: 200, body: { id: 'c1', participants: [], capS: 60 } })),
    groupAdd: vi.fn(async () => ({ status: 200, body: { callId: 'vb_0123', legs: [] } })),
    groupSnapshot: vi.fn(async () => ({ status: 410, body: { code: 'not_active', message: 'That call has ended.' } })),
    groupControl: vi.fn(async () => ({ status: 200, body: { ok: true } })),
  } as never;
}

/** The fake's members are vi.fn()s; this gives one back its mock type. */
const mock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;

function route(method: string, url: string): { kind: VoiceRouteKind; match: RegExpMatchArray } | null {
  for (const [kind, r] of Object.entries(VOICE_ROUTES) as Array<[VoiceRouteKind, { method: string; pattern: RegExp }]>) {
    const match = r.method === method ? url.match(r.pattern) : null;
    if (match) return { kind, match };
  }
  return null;
}

describe('voice routes', () => {
  it.each([
    ['POST', '/api/v1/mobile/voice/session', 'start'],
    ['DELETE', '/api/v1/mobile/voice/session/vb_0123', 'hangUp'],
    ['PUT', '/api/v1/mobile/voice/session/vb_0123/offer', 'renegotiate'],
    ['GET', '/api/v1/mobile/voice/session/vb_0123/summary', 'summary'],
    ['GET', '/api/v1/mobile/voice/session/vb_0123/transcript', 'transcript'],
    ['GET', '/api/v1/mobile/voice/session/vb_0123/transcript?cursor=abc', 'transcript'],
    ['GET', '/api/v1/mobile/voice/catalog', 'catalog'],
    ['POST', '/api/v1/mobile/voice/session/vb_0123/group/delegation', 'groupDelegation'],
    ['POST', '/api/v1/mobile/voice/session/vb_0123/group/relay', 'groupRelay'],
    ['POST', '/api/v1/mobile/voice/session/vb_0123/group/cue', 'groupCue'],
    ['GET', '/api/v1/mobile/voice/group/hosts?sessionId=vb_0123', 'groupHosts'],
    ['POST', '/api/v1/mobile/voice/group/prepare-add', 'groupPrepareAdd'],
    ['POST', '/api/v1/mobile/voice/group/add', 'groupAdd'],
    ['GET', '/api/v1/mobile/voice/group/vb_0123/snapshot', 'groupSnapshot'],
    ['POST', '/api/v1/mobile/voice/group/vb_0123/control', 'groupControl'],
  ])('%s %s is %s', (method, url, kind) => {
    expect(route(method, url)?.kind).toBe(kind);
  });

  it.each([
    ['GET', '/api/v1/mobile/voice/session'],
    ['POST', '/api/v1/mobile/voice/catalog'],
    ['GET', '/api/v1/mobile/voice/session/a/b/summary'],
    ['DELETE', '/api/v1/mobile/voice/session/'],
    ['GET', '/api/v1/mobile/voice/catalog?x=1'],
    ['POST', '/api/v1/mobile/voice/session?x=1'],
    ['GET', '/api/v1/mobile/voice/session/vb_0123/group/delegation'],
    ['POST', '/api/v1/mobile/voice/session/vb_0123/group/delegation?x=1'],
    ['POST', '/api/v1/mobile/voice/session/a/b/group/delegation'],
    ['GET', '/api/v1/mobile/voice/session/vb_0123/group/relay'],
    ['POST', '/api/v1/mobile/voice/session/vb_0123/group/relay?x=1'],
    ['GET', '/api/v1/mobile/voice/session/vb_0123/group/cue'],
    ['POST', '/api/v1/mobile/voice/session/vb_0123/group/cue?x=1'],
    ['POST', '/api/v1/mobile/voice/session/a/b/group/cue'],
    ['GET', '/api/v1/mobile/voice/group/hosts'],
    ['GET', '/api/v1/mobile/voice/group/hosts?sessionId=vb_0123&x=1'],
    ['GET', '/api/v1/mobile/voice/group/hosts?sessionId=../x'],
    ['GET', '/api/v1/mobile/voice/group/prepare-add'],
    ['POST', '/api/v1/mobile/voice/group/add?x=1'],
    ['POST', '/api/v1/mobile/voice/group/vb_0123/snapshot'],
    ['GET', '/api/v1/mobile/voice/group/vb_0123/control'],
    ['POST', '/api/v1/mobile/voice/group/a/b/control'],
  ])('%s %s is no voice route', (method, url) => {
    expect(route(method, url)).toBeNull();
  });

  it('only the POST and PUT routes read a body', () => {
    expect((Object.keys(VOICE_ROUTES) as VoiceRouteKind[]).filter(voiceRouteTakesBody))
      .toEqual(['start', 'renegotiate', 'groupDelegation', 'groupRelay', 'groupCue', 'groupPrepareAdd', 'groupAdd', 'groupControl']);
  });
});

describe('answerVoiceRoute', () => {
  it('a device with no pairing in effect is refused 401 not_paired on every route, and the broker is never asked', async () => {
    const broker = fakeBroker();
    const get = vi.fn(() => broker);
    for (const kind of Object.keys(VOICE_ROUTES) as VoiceRouteKind[]) {
      const answer = await answerVoiceRoute(get, null, kind, '/x', ['/x', 'vb_1'] as unknown as RegExpMatchArray, { offerSdp: 'v=0' });
      expect(answer).toEqual(notPairedAnswer());
      expect(answer.status).toBe(401);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it('start passes the body and the caller as they are', async () => {
    const broker = fakeBroker();
    const body = { offerSdp: 'v=0', clientSessionId: 'x'.repeat(16), disclosureVersion: 1 };
    const answer = await answerVoiceRoute(() => broker, caller, 'start', '/api/v1/mobile/voice/session', [''] as unknown as RegExpMatchArray, body);
    expect(broker.start).toHaveBeenCalledWith(caller, body, undefined);
    expect(answer.status).toBe(200);
  });

  it('path ids go to the broker as the sessionId; the body never names the session', async () => {
    const broker = fakeBroker();
    const url = '/api/v1/mobile/voice/session/vb_9/offer';
    await answerVoiceRoute(() => broker, caller, 'renegotiate', url, url.match(VOICE_ROUTES.renegotiate.pattern)!, { offerSdp: 'v=0', sessionId: 'vb_other' });
    expect(broker.renegotiate).toHaveBeenCalledWith(caller, { sessionId: 'vb_9', offerSdp: 'v=0' });
    const del = '/api/v1/mobile/voice/session/vb_9';
    await answerVoiceRoute(() => broker, caller, 'hangUp', del, del.match(VOICE_ROUTES.hangUp.pattern)!);
    expect(broker.hangUp).toHaveBeenCalledWith(caller, { sessionId: 'vb_9' });
  });

  it('transcript passes a cursor only when there is one', async () => {
    const broker = fakeBroker();
    const plain = '/api/v1/mobile/voice/session/vb_9/transcript';
    await answerVoiceRoute(() => broker, caller, 'transcript', plain, plain.match(VOICE_ROUTES.transcript.pattern)!);
    expect(broker.transcript).toHaveBeenLastCalledWith(caller, { sessionId: 'vb_9' });
    const withCursor = `${plain}?cursor=c%2B1`;
    await answerVoiceRoute(() => broker, caller, 'transcript', withCursor, withCursor.match(VOICE_ROUTES.transcript.pattern)!);
    expect(broker.transcript).toHaveBeenLastCalledWith(caller, { sessionId: 'vb_9', cursor: 'c+1' });
  });

  it('a refusal keeps its status and body, and carries Retry-After when the broker gave one', async () => {
    const broker = fakeBroker();
    mock(broker.start).mockResolvedValueOnce({ status: 429, body: { code: 'rate_limited', message: 'slow', retryAfter: 42 } });
    const answer = await answerVoiceRoute(() => broker, caller, 'start', '/', [''] as unknown as RegExpMatchArray, {});
    expect(answer).toEqual({ status: 429, body: { code: 'rate_limited', message: 'slow', retryAfter: 42 }, retryAfter: 42 });
    const gone = await answerVoiceRoute(() => broker, caller, 'summary', '/', ['', 'vb_1'] as unknown as RegExpMatchArray);
    expect(gone).toEqual({ status: 410, body: { code: 'session_gone', message: 'gone' } });
  });

  it('the catalog wraps availability with providers; a refused availability goes out whole', async () => {
    const broker = fakeBroker();
    const ok = await answerVoiceRoute(() => broker, caller, 'catalog', '/', [''] as unknown as RegExpMatchArray);
    expect(ok).toEqual({ status: 200, body: { providers: [], availability: { dispatcherId: 'd1', voice: { reasons: [] } } } });
    mock(broker.availability).mockReturnValueOnce({ status: 401, body: { code: 'not_paired', message: 'pair' } });
    const refused = await answerVoiceRoute(() => broker, caller, 'catalog', '/', [''] as unknown as RegExpMatchArray);
    expect(refused).toEqual({ status: 401, body: { code: 'not_paired', message: 'pair' } });
  });

  it('the catalog route takes a query, and `capabilities` (repeated or comma-separated) reaches the broker; none reaches it as nothing (#5311)', async () => {
    expect(route('GET', '/api/v1/mobile/voice/catalog?capabilities=provider_reason')?.kind).toBe('catalog');
    expect(route('GET', '/api/v1/mobile/voice/catalog?other=1')).toBeNull();
    const cases: Array<[string, unknown]> = [
      ['/api/v1/mobile/voice/catalog', undefined],
      ['/api/v1/mobile/voice/catalog?capabilities=', undefined],
      ['/api/v1/mobile/voice/catalog?capabilities=provider_reason', { capabilities: ['provider_reason'] }],
      ['/api/v1/mobile/voice/catalog?capabilities=a,provider_reason', { capabilities: ['a', 'provider_reason'] }],
      ['/api/v1/mobile/voice/catalog?capabilities=a&capabilities=provider_reason', { capabilities: ['a', 'provider_reason'] }],
    ];
    for (const [url, expected] of cases) {
      const broker = fakeBroker();
      await answerVoiceRoute(() => broker, caller, 'catalog', url, [''] as unknown as RegExpMatchArray);
      expect(mock(broker.availability)).toHaveBeenCalledWith(caller, expected);
    }
  });

  it.each(['summary', 'transcript'] as const)('a %s read still pending when the admission ends publishes nothing', async (kind) => {
    const broker = fakeBroker();
    let release!: () => void;
    const words = kind === 'summary' ? { summary: 'private words' } : { lines: [{ text: 'private words' }] };
    mock(broker[kind]).mockReturnValueOnce(new Promise((resolve) => { release = () => resolve({ status: 200, body: words }); }));
    let admitted = true;
    const url = `/api/v1/mobile/voice/session/vb_9/${kind}`;
    const pending = answerVoiceRoute(() => broker, caller, kind, url, url.match(VOICE_ROUTES[kind].pattern)!, undefined, () => admitted);
    // Unpaired, paired again or Annex turned off while the record was being read.
    admitted = false;
    release();
    const answer = await pending;
    expect(answer).toEqual(notPairedAnswer());
    expect(JSON.stringify(answer)).not.toContain('private words');
  });

  it('a start that succeeds after the admission ended is hung up and publishes nothing', async () => {
    const broker = fakeBroker();
    let admitted = true;
    mock(broker.start).mockImplementationOnce(async () => {
      admitted = false;
      return { status: 200, body: { sessionId: 'vb_7', answerSdp: 'v=0', expiresAt: 1 } };
    });
    const url = '/api/v1/mobile/voice/session';
    const answer = await answerVoiceRoute(() => broker, caller, 'start', url, url.match(VOICE_ROUTES.start.pattern)!, { offerSdp: 'v=0' }, () => admitted);
    expect(answer).toEqual(notPairedAnswer());
    expect(broker.hangUp).toHaveBeenCalledWith(caller, { sessionId: 'vb_7' });
  });

  it('an admission that holds publishes the answer', async () => {
    const broker = fakeBroker();
    const url = '/api/v1/mobile/voice/session/vb_9/transcript';
    const answer = await answerVoiceRoute(() => broker, caller, 'transcript', url, url.match(VOICE_ROUTES.transcript.pattern)!, undefined, () => true);
    expect(answer.status).toBe(200);
  });

  it('a body that is not JSON is the broker\'s bad_request', () => {
    expect(badRequestAnswer().status).toBe(400);
    expect((badRequestAnswer().body as { code: string }).code).toBe('bad_request');
  });
});

function fakeResponse() {
  const res = {
    destroyed: false, writableEnded: false, headersSent: false, statusCode: 0,
    headers: {} as Record<string, string>, written: [] as string[],
    setHeader(name: string, value: string) { res.headers[name] = value; },
    end(body: string) { res.written.push(body); res.writableEnded = true; },
  };
  return res;
}

describe('the group delegation verdict route (#5189 ruling 6, 1d)', () => {
  it('goes to the broker as { sessionId from the path, verdict: the body as it is }', async () => {
    const broker = fakeBroker();
    const url = '/api/v1/mobile/voice/session/vb_0123/group/delegation';
    const body = { delegationId: 'call_1', proceed: true, sessionId: 'vb_other' };
    const answer = await answerVoiceRoute(() => broker, caller, 'groupDelegation', url, route('POST', url)!.match, body);
    expect(mock(broker.groupDelegation)).toHaveBeenCalledWith(caller, { sessionId: 'vb_0123', verdict: body });
    const relayUrl = '/api/v1/mobile/voice/session/vb_0123/group/relay';
    const relayBody = { callId: 'g1', from: 'Atlas', text: 'The build is green.' };
    await answerVoiceRoute(() => broker, caller, 'groupRelay', relayUrl, route('POST', relayUrl)!.match, relayBody);
    expect(mock(broker.groupRelay)).toHaveBeenCalledWith(caller, { sessionId: 'vb_0123', relay: relayBody });
    const cueUrl = '/api/v1/mobile/voice/session/vb_0123/group/cue';
    const cueBody = { callId: 'g1', cueSeq: 1, from: 'Atlas', extra: true };
    await answerVoiceRoute(() => broker, caller, 'groupCue', cueUrl, route('POST', cueUrl)!.match, cueBody);
    // The body goes on as it is; the broker refuses the extra key.
    expect(mock(broker.groupCue)).toHaveBeenCalledWith(caller, { sessionId: 'vb_0123', cue: cueBody });
    expect(answer).toEqual({ status: 200, body: { applied: true } });
  });
});

describe('writeVoiceAnswer', () => {
  const words = { status: 200, body: { summary: 'private words' } };

  it('writes the answer and its Retry-After while the admission holds', () => {
    const res = fakeResponse();
    expect(writeVoiceAnswer(res, { status: 429, body: { code: 'rate_limited' }, retryAfter: 7 }, voiceAdmissionAssertion(() => true))).toBe(true);
    expect(res.statusCode).toBe(429);
    expect(res.headers['Retry-After']).toBe('7');
    expect(res.written).toEqual([JSON.stringify({ code: 'rate_limited' })]);
  });

  it.each(['summary', 'transcript'] as const)('a %s answer made while admitted, retired before the handler writes, publishes nothing', async (kind) => {
    const broker = fakeBroker();
    const body = kind === 'summary' ? { summary: 'private words' } : { lines: [{ text: 'private words' }] };
    mock(broker[kind]).mockResolvedValueOnce({ status: 200, body });
    let admitted = true;
    let checks = 0;
    const fence = () => { checks += 1; return admitted; };
    const url = `/api/v1/mobile/voice/session/vb_9/${kind}`;
    const pending = answerVoiceRoute(() => broker, caller, kind, url, url.match(VOICE_ROUTES[kind].pattern)!, undefined, fence);
    const answer = await pending;
    // answerVoiceRoute's own check passed; the admission ends in the turn before the handler writes.
    expect(checks).toBe(1);
    expect(answer.status).toBe(200);
    await Promise.resolve();
    admitted = false;
    const res = fakeResponse();
    const refused: Array<[number, string]> = [];
    expect(writeVoiceAnswer(res, answer, voiceAdmissionAssertion(fence), (status, code) => refused.push([status, code]))).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(refused).toEqual([[401, 'not_paired']]);
    expect(res.written.join('')).not.toContain('private words');
    expect(JSON.parse(res.written[0]).code).toBe('not_paired');
  });

  it('a publication witness that fails between the admission check and the body write withholds the body', () => {
    const res = fakeResponse();
    let calls = 0;
    const assertCurrent = () => { calls += 1; if (calls > 1) throw new Error(VOICE_ADMISSION_RETIRED); };
    const refused: Array<[number, string]> = [];
    expect(writeVoiceAnswer(res, words, assertCurrent, (status, code) => refused.push([status, code]))).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(refused).toEqual([[403, 'authorization_revoked']]);
    expect(res.written).toEqual(['{"error":"authorization_revoked"}']);
  });

  it('reports no refusal when the answer is written', () => {
    const refused: unknown[] = [];
    expect(writeVoiceAnswer(fakeResponse(), words, () => undefined, (...args) => refused.push(args))).toBe(true);
    expect(refused).toEqual([]);
  });

  it('writes nothing to a response that is already ended or destroyed', () => {
    const ended = { ...fakeResponse(), writableEnded: true };
    expect(writeVoiceAnswer(ended, words, () => undefined)).toBe(false);
    expect(ended.written).toEqual([]);
  });
});

describe('abandonUnpublishedStart', () => {
  const started = { status: 200, body: { sessionId: 'vb_3', answerSdp: 'v=0', expiresAt: 1 } };

  it('hangs up a started call whose answer did not go out, as the same caller', async () => {
    const broker = fakeBroker();
    expect(await abandonUnpublishedStart(() => broker, caller, 'start', started)).toBe(true);
    expect(broker.hangUp).toHaveBeenCalledWith(caller, { sessionId: 'vb_3' });
  });

  it.each([
    ['a refused start', 'start', { status: 429, body: { code: 'rate_limited' } }],
    ['another route', 'hangUp', started],
    ['a start answer with no session id', 'start', { status: 200, body: {} }],
  ] as const)('leaves %s alone', async (_name, kind, answer) => {
    const broker = fakeBroker();
    expect(await abandonUnpublishedStart(() => broker, caller, kind as VoiceRouteKind, answer)).toBe(false);
    expect(broker.hangUp).not.toHaveBeenCalled();
  });

  it('never throws: a refused or failing hang-up is left to the broker recheck', async () => {
    const broker = fakeBroker();
    mock(broker.hangUp).mockResolvedValueOnce({ status: 401, body: { code: 'not_paired' } });
    expect(await abandonUnpublishedStart(() => broker, caller, 'start', started)).toBe(false);
    mock(broker.hangUp).mockRejectedValueOnce(new Error('boom'));
    expect(await abandonUnpublishedStart(() => broker, caller, 'start', started)).toBe(false);
  });
});

describe('publishVoiceAnswer: a started call whose answer never reaches the caller is hung up', () => {
  const started = { status: 200, body: { sessionId: 'vb_5', answerSdp: 'v=0 private sdp', expiresAt: 1 } };
  const holds = voiceAdmissionAssertion(() => true);

  it('a delivered start is not hung up', async () => {
    const broker = fakeBroker();
    const res = fakeResponse();
    expect(await publishVoiceAnswer(res, started, holds, () => broker, caller, 'start')).toEqual({ written: true, abandoned: false });
    expect(broker.hangUp).not.toHaveBeenCalled();
  });

  it.each([
    // The phone gave up (its own request timeout) or its socket closed before the answer was written.
    ['the client disconnected or timed out', (res: ReturnType<typeof fakeResponse>) => { res.destroyed = true; }, holds],
    // Over a reverse connection the publication witness failed at the last check before the body.
    ['the reverse connection dropped at the last check', () => undefined, (() => { let n = 0; return () => { if (++n > 1) throw new Error('reverse_link_gone'); }; })()],
    // The caller was unpaired, paired again or Annex went off just before the write (a late answer).
    ['the admission ended just before the write', () => undefined, voiceAdmissionAssertion(() => false)],
  ] as const)('%s: the call is hung up once, as the caller, and no second start is made', async (_name, breakRes, assertCurrent) => {
    const broker = fakeBroker();
    const res = fakeResponse();
    breakRes(res);
    const out = await publishVoiceAnswer(res, started, assertCurrent as () => void, () => broker, caller, 'start');
    expect(out).toEqual({ written: false, abandoned: true });
    expect(broker.hangUp).toHaveBeenCalledTimes(1);
    expect(broker.hangUp).toHaveBeenCalledWith(caller, { sessionId: 'vb_5' });
    expect(broker.start).not.toHaveBeenCalled();
    expect(res.written.join('')).not.toContain('private sdp');
  });

  it('an unpublished answer to anything but a start hangs nothing up', async () => {
    const broker = fakeBroker();
    const res = fakeResponse();
    res.destroyed = true;
    expect(await publishVoiceAnswer(res, { status: 200, body: { lines: [] } }, holds, () => broker, caller, 'transcript')).toEqual({ written: false, abandoned: false });
    expect(broker.hangUp).not.toHaveBeenCalled();
  });
});

describe('the phone group call routes (#5189, voice-group-v1 §6)', () => {
  it.each([
    ['GET', '/api/v1/mobile/voice/group/hosts?sessionId=vb_0123', 'groupHosts', undefined, { sessionId: 'vb_0123' }],
    ['POST', '/api/v1/mobile/voice/group/prepare-add', 'groupPrepareAdd', { sessionId: 'vb_0123', hostId: 'peer:m' }, { sessionId: 'vb_0123', hostId: 'peer:m' }],
    ['POST', '/api/v1/mobile/voice/group/add', 'groupAdd', { consentId: 'c1', offerSdp: 'v=0' }, { consentId: 'c1', offerSdp: 'v=0' }],
    ['GET', '/api/v1/mobile/voice/group/vb_0123/snapshot', 'groupSnapshot', undefined, { callId: 'vb_0123' }],
    ['POST', '/api/v1/mobile/voice/group/vb_0123/control', 'groupControl', { action: 'end_all' }, { callId: 'vb_0123', control: { action: 'end_all' } }],
  ] as const)('%s %s goes to broker.%s with the path ids and the body as it is', async (method, url, kind, body, expected) => {
    const broker = fakeBroker();
    const answer = await answerVoiceRoute(() => broker, caller, kind, url, route(method, url)!.match, body);
    expect(mock((broker as Record<string, unknown>)[kind])).toHaveBeenCalledWith(caller, expected);
    expect(answer.status).toBe(kind === 'groupSnapshot' ? 410 : 200);
  });

  it('a group refusal goes out as { code, message } with its status', async () => {
    const broker = fakeBroker();
    const url = '/api/v1/mobile/voice/group/vb_0123/snapshot';
    const answer = await answerVoiceRoute(() => broker, caller, 'groupSnapshot', url, route('GET', url)!.match, undefined);
    expect(answer).toEqual({ status: 410, body: { code: 'not_active', message: 'That call has ended.' } });
  });
});

describe('voice start delivery cancellation (#5980)', () => {
  const started = { status: 200, body: { sessionId: 'vb_5', answerSdp: 'v=0', expiresAt: 1 } };
  const holds = () => undefined;
  const flush = async () => { for (let n = 0; n < 10; n++) await Promise.resolve(); };

  it('forwards the request AbortSignal to broker.start', async () => {
    const broker = fakeBroker();
    const signal = new AbortController().signal;
    const body = { offerSdp: 'v=0', clientSessionId: 'x'.repeat(16), disclosureVersion: 1 };
    await answerVoiceRoute(() => broker, caller, 'start', '/', [''] as unknown as RegExpMatchArray, body, () => true, signal);
    expect(broker.start).toHaveBeenCalledWith(caller, body, { signal });
  });

  function response() {
    const events = new EventEmitter();
    const res = Object.assign(events, fakeResponse(), { writableFinished: false });
    res.end = (body: string) => { res.written.push(body); res.writableEnded = true; };
    return res;
  }

  it('abandons once on close before finish after end(), and removes both listeners', async () => {
    const broker = fakeBroker();
    const res = response();
    const onAbandoned = vi.fn();
    expect(await publishVoiceAnswer(res, started, holds, () => broker, caller, 'start', undefined, onAbandoned))
      .toEqual({ written: true, abandoned: false });
    expect(res.writableEnded).toBe(true);
    expect(broker.hangUp).not.toHaveBeenCalled();
    res.destroyed = true;
    res.emit('close');
    res.emit('close');
    await flush();
    expect(broker.hangUp).toHaveBeenCalledExactlyOnceWith(caller, { sessionId: 'vb_5' });
    expect(onAbandoned).toHaveBeenCalledTimes(1);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('finish')).toBe(0);
  });

  it('finish before close preserves the call and removes both listeners', async () => {
    const broker = fakeBroker();
    const res = response();
    const onAbandoned = vi.fn();
    await publishVoiceAnswer(res, started, holds, () => broker, caller, 'start', undefined, onAbandoned);
    res.writableFinished = true;
    res.emit('finish');
    res.emit('close');
    await flush();
    expect(broker.hangUp).not.toHaveBeenCalled();
    expect(onAbandoned).not.toHaveBeenCalled();
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('finish')).toBe(0);
  });

  it('handles an immediate drop inside end()', async () => {
    const broker = fakeBroker();
    const res = response();
    res.end = () => { res.writableEnded = true; res.destroyed = true; res.emit('close'); };
    expect(await publishVoiceAnswer(res, started, holds, () => broker, caller, 'start'))
      .toEqual({ written: false, abandoned: true });
    expect(broker.hangUp).toHaveBeenCalledExactlyOnceWith(caller, { sessionId: 'vb_5' });
    expect(res.listenerCount('close')).toBe(0);
  });

  it('a synchronous finish (reverse response) installs no abandonment listener', async () => {
    const broker = fakeBroker();
    const res = response();
    res.end = () => { res.writableEnded = true; res.writableFinished = true; res.emit('finish'); res.emit('close'); };
    expect(await publishVoiceAnswer(res, started, holds, () => broker, caller, 'start'))
      .toEqual({ written: true, abandoned: false });
    expect(broker.hangUp).not.toHaveBeenCalled();
    expect(res.listenerCount('close')).toBe(0);
  });

  it.each(['transcript', 'hangUp'] as const)('does not install abandonment listeners for %s', async (kind) => {
    const broker = fakeBroker();
    const res = response();
    await publishVoiceAnswer(res, { status: 200, body: {} }, holds, () => broker, caller, kind);
    res.emit('close');
    await flush();
    expect(broker.hangUp).not.toHaveBeenCalled();
    expect(res.listenerCount('close')).toBe(0);
  });
});


describe('voice start request cancellation (#5980)', () => {
  function request() { return Object.assign(new EventEmitter(), { complete: true, destroyed: false, aborted: false }); }
  function response() { return Object.assign(new EventEmitter(), { destroyed: false, writableFinished: false }); }

  it('forwards the current publication assertion to the broker with the AbortSignal', async () => {
    const broker = fakeBroker();
    const signal = new AbortController().signal;
    const assertCurrent = vi.fn();
    const body = { offerSdp: 'v=0' };
    await answerVoiceRoute(() => broker, caller, 'start', '/', [''] as unknown as RegExpMatchArray,
      body, () => true, signal, assertCurrent);
    expect(broker.start).toHaveBeenCalledWith(caller, body, { signal, assertCurrent });
  });

  it('aborts on a response close before finish', () => {
    const req = request(), res = response();
    const abort = createVoiceStartAbortController(req, res);
    res.emit('close');
    expect(abort.signal.aborted).toBe(true);
    abort.dispose();
  });

  it('does not abort on normal request close after a completed body, or finished response close', () => {
    const req = request(), res = response();
    const abort = createVoiceStartAbortController(req, res);
    req.destroyed = true;
    req.emit('close');
    expect(abort.signal.aborted).toBe(false);
    res.writableFinished = true;
    res.emit('close');
    expect(abort.signal.aborted).toBe(false);
    abort.dispose();
  });

  it('aborts a reverse request on aborted even while its response stays open', () => {
    const req = request(), res = response();
    const abort = createVoiceStartAbortController(req, res);
    req.emit('aborted');
    expect(abort.signal.aborted).toBe(true);
    expect(res.destroyed).toBe(false);
    abort.dispose();
  });

  it.each(['aborted', 'incomplete destroyed', 'response destroyed', 'context aborted'] as const)('detects %s before setup', (kind) => {
    const req = request(), res = response(), context = new AbortController();
    if (kind === 'aborted') req.aborted = true;
    if (kind === 'incomplete destroyed') { req.destroyed = true; req.complete = false; }
    if (kind === 'response destroyed') res.destroyed = true;
    if (kind === 'context aborted') context.abort();
    const abort = createVoiceStartAbortController(req, res, context.signal);
    expect(abort.signal.aborted).toBe(true);
    abort.dispose();
  });

  it('does not abort a fully read synthetic reverse request already auto-destroyed by its Readable', () => {
    const req = request(), res = response();
    req.destroyed = true;
    const abort = createVoiceStartAbortController(req, res);
    expect(abort.signal.aborted).toBe(false);
    abort.dispose();
  });

  it('aborts immediately on context signal, with all listeners removed by dispose', () => {
    const req = request(), res = response(), context = new AbortController();
    const off = vi.spyOn(context.signal, 'removeEventListener');
    const abort = createVoiceStartAbortController(req, res, context.signal);
    context.abort();
    expect(abort.signal.aborted).toBe(true);
    abort.dispose();
    expect(off).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(req.listenerCount('aborted')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });

  it('dispose detaches request, response and context cancellation', () => {
    const req = request(), res = response(), context = new AbortController();
    const abort = createVoiceStartAbortController(req, res, context.signal);
    abort.dispose();
    req.emit('aborted');
    res.emit('close');
    context.abort();
    expect(abort.signal.aborted).toBe(false);
    expect(req.listenerCount('aborted')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });
});
