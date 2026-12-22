import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'crypto';
import { HOST_OPERATION_LIMITS } from '../../shared/remote-host-operation';
import { MANAGED_PAYLOAD_LIMITS } from '../../shared/remote-managed-payloads';
import { agentSubject, createReviewedOperations, type DocumentScope } from './annex-reviewed-operations';

interface Target { projectId: string; agentId: string }
interface View { target: Target; revision: string; text: string }
interface Change { target: Target; revision: string; text: string }
interface Admission { operation: string; admission: string; text: string }
interface Receipt { operation: string; done: boolean }

const HOST = 'AA:01', target: Target = { projectId: 'project', agentId: 'agent' }, revision = 'a'.repeat(64);
const isTarget = (v: unknown): v is Target => !!v && typeof v === 'object' && 'agentId' in v;
const sameTarget = (a: Target, b: Target) => a.projectId === b.projectId && a.agentId === b.agentId;
const isAdmission = (v: unknown, change: Change): v is Admission => !!v && typeof v === 'object' && 'text' in v && v.text === change.text;
const isReceipt = (v: unknown, _target: Target, operation: string): v is Receipt => !!v && typeof v === 'object' && 'operation' in v && v.operation === operation;
const routes = { prefix: 'thing', route: (t: Target) => `agents/${t.agentId}/thing`, operations: 'thing/operations', bytes: 1000 };
const pagedOperation = { ...routes, isTarget, sameTarget, isReceipt, isAdmission, proofSubject: (t: Target) => agentSubject(t),
  isView: (v: unknown): v is View => !!v && typeof v === 'object' && 'revision' in v, isChange: (v: unknown): v is Change => !!v && typeof v === 'object' && 'text' in v && v.text !== '' };
const pairedOperation = { ...routes, prefix: 'other', operations: 'other/operations', sameTarget, isReceipt, isAdmission };

describe('reviewed changes on another computer', () => {
  let now: number, connection: number | undefined, sent: Array<{ host: string; route: string; body?: unknown }>, answer: (route: string, body: unknown) => unknown;
  const page = (nonce = '1'.repeat(32)) => {
    const controller = new AbortController();
    const scope: DocumentScope = { nonce, signal: controller.signal, current() { if (controller.signal.aborted) throw new Error('page_closed'); } };
    return { scope, close: () => controller.abort() };
  };
  const setup = () => {
    const operations = createReviewedOperations({
      capture(host) {
        const made = connection;
        return made === undefined ? undefined : { host: host.toLowerCase(), identity: () => [host.toLowerCase(), made], current: () => connection === made };
      },
      async request(host, prefix, route, _bytes, body, _document, notFoundCode = `${prefix}_unknown`) {
        sent.push({ host, route, ...(body !== undefined && { body }) }); const reply = answer(route, body);
        if (reply === 404) throw new Error(notFoundCode); return reply;
      },
    });
    return {
      operations,
      paged: operations.forDocument(pagedOperation),
      paired: operations.forPairing(pairedOperation),
    };
  };
  /** Reads and reviews one change, and returns the admission with a count of what has been sent. */
  const reviewed = async (paged: ReturnType<typeof setup>['paged'], scope: DocumentScope) => {
    const view = await paged.read(HOST, target, scope);
    return paged.review(HOST, { target, revision: view.revision, text: 'new', readProof: view.readProof }, scope);
  };
  beforeEach(() => {
    now = 50_000; connection = 1; sent = []; vi.spyOn(performance, 'now').mockImplementation(() => now);
    answer = (route, body) => route.endsWith('/reviews') ? { operation: randomUUID(), admission: 'b'.repeat(64), text: 'new' }
      : route === 'thing/operations' || route === 'other/operations' ? { operation: (body as { operation: string }).operation, done: false }
      : route.includes('/operations/') ? { operation: route.split('/').pop(), done: true } : { target, revision, text: 'old' };
  });
  afterEach(() => vi.restoreAllMocks());

  it('sends the change without its target or proof, submits once, then only reads the status', async () => {
    const { paged } = setup(), { scope } = page(), admission = await reviewed(paged, scope);
    expect(await paged.submit(HOST, target, admission, scope)).toEqual({ operation: admission.operation, done: false });
    await expect(paged.submit(HOST, target, admission, scope)).rejects.toThrow('thing_transport_retired');
    expect(await paged.outcome(HOST, target, admission.operation, scope)).toEqual({ operation: admission.operation, done: true });
    expect(sent.map(({ route, body }) => [route, body])).toEqual([
      ['agents/agent/thing', undefined], ['agents/agent/thing/reviews', { revision, text: 'new' }],
      ['thing/operations', { operation: admission.operation, admission: admission.admission }], [`thing/operations/${admission.operation}`, undefined],
    ]);
  });
  it('uses up the admission even when the reply to the submit is lost', async () => {
    const { paged, paired } = setup(), { scope } = page(), a = await reviewed(paged, scope), b = await paired.review(HOST, { target, revision, text: 'new' });
    const answered = answer; answer = () => { throw new Error('lost'); };
    await expect(paged.submit(HOST, target, a, scope)).rejects.toThrow('lost'); await expect(paired.submit(HOST, target, b)).rejects.toThrow('lost');
    answer = answered; const before = sent.length;
    await expect(paged.submit(HOST, target, a, scope)).rejects.toThrow('thing_transport_retired'); await expect(paired.submit(HOST, target, b)).rejects.toThrow('other_transport_retired');
    expect(sent).toHaveLength(before);
    expect(await paged.outcome(HOST, target, a.operation, scope)).toMatchObject({ done: true }); expect(await paired.outcome(HOST, target, b.operation)).toMatchObject({ done: true });
  });

  const wrong: Array<[string, (s: ReturnType<typeof setup>, a: Admission, p: ReturnType<typeof page>) => Promise<unknown>]> = [
    ['a new connection to the same host', (s, a, p) => { connection = 2; return s.paged.submit(HOST, target, a, p.scope); }],
    ['no connection', (s, a, p) => { connection = undefined; return s.paged.submit(HOST, target, a, p.scope); }],
    ['another host', (s, a, p) => s.paged.submit('BB:02', target, a, p.scope)],
    ['another target', (s, a, p) => s.paged.submit(HOST, { ...target, agentId: 'other' }, a, p.scope)],
    ['another page', (s, a) => s.paged.submit(HOST, target, a, page('2'.repeat(32)).scope)],
    ['a closed page', (s, a, p) => { p.close(); return s.paged.submit(HOST, target, a, p.scope); }],
    ['another token', (s, a, p) => s.paged.submit(HOST, target, { ...a, admission: 'c'.repeat(64) }, p.scope)],
    ['an expired admission', (s, a, p) => { now += HOST_OPERATION_LIMITS.admissionMs; return s.paged.submit(HOST, target, a, p.scope); }],
    ['a restarted client', (s, a, p) => { s.operations.retireDocuments(); return s.paged.submit(HOST, target, a, p.scope); }],
    ['a status before any submit', (s, a, p) => s.paged.outcome(HOST, target, a.operation, p.scope)],
  ];
  it.each(wrong)('refuses %s without sending anything', async (_name, attempt) => {
    const all = setup(), open = page(), admission = await reviewed(all.paged, open.scope), before = sent.length;
    await expect(attempt(all, admission, open)).rejects.toThrow('thing_transport_retired'); expect(sent).toHaveLength(before);
  });
  it('never lets one resource use the admission of another, even for the same target on the same page', async () => {
    const { operations, paged, paired } = setup(), { scope } = page(), a = await reviewed(paged, scope), b = await paired.review(HOST, { target, revision, text: 'new' });
    const otherPaged = operations.forDocument({ ...pagedOperation, prefix: 'second' }), otherPaired = operations.forPairing({ ...pairedOperation, prefix: 'third' }), before = sent.length;
    await expect(otherPaged.submit(HOST, target, a, scope)).rejects.toThrow('second_transport_retired'); await expect(otherPaired.submit(HOST, target, b)).rejects.toThrow('third_transport_retired');
    await expect(paired.submit(HOST, target, a)).rejects.toThrow('other_transport_retired'); await expect(paged.submit(HOST, target, b, scope)).rejects.toThrow('thing_transport_retired');
    expect(sent).toHaveLength(before);
    await paged.submit(HOST, target, a, scope); await expect(otherPaged.outcome(HOST, target, a.operation, scope)).rejects.toThrow('second_transport_retired');
    expect(sent).toHaveLength(before + 1);
  });
  it('withholds a status that arrives after the page closed or the connection changed', async () => {
    for (const end of ['page', 'connection']) {
      const { paged } = setup(), open = page(), admission = await reviewed(paged, open.scope); await paged.submit(HOST, target, admission, open.scope);
      const answered = answer; answer = (route, body) => { if (end === 'page') open.close(); else connection = 7; return answered(route, body); };
      await expect(paged.outcome(HOST, target, admission.operation, open.scope)).rejects.toThrow('thing_invalid_response'); answer = answered;
    }
  });
  it('accepts a status that was asked for in time and answered just after the limit', async () => {
    const { paged } = setup(), { scope } = page(), admission = await reviewed(paged, scope); await paged.submit(HOST, target, admission, scope);
    now += HOST_OPERATION_LIMITS.receiptMs - 1; const answered = answer; answer = (route, body) => { now += 5; return answered(route, body); };
    await expect(paged.outcome(HOST, target, admission.operation, scope)).resolves.toMatchObject({ done: true });
    await expect(paged.outcome(HOST, target, admission.operation, scope)).rejects.toThrow('thing_transport_retired');
  });
  it('reviews only from the read it belongs to', async () => {
    const { paged } = setup(), { scope } = page(), view = await paged.read(HOST, target, scope), change = { target, revision, text: 'new', readProof: view.readProof };
    for (const attempt of [
      () => paged.review(HOST, change, page('2'.repeat(32)).scope), () => paged.review(HOST, { ...change, revision: 'd'.repeat(64) }, scope),
      () => paged.review(HOST, { ...change, target: { ...target, agentId: 'other' } }, scope), () => paged.review(HOST, { ...change, readProof: 'not a proof' }, scope),
      () => { connection = 2; return paged.review(HOST, change, scope); },
    ]) await expect(attempt()).rejects.toThrow('thing_read_retired');
    expect(sent).toHaveLength(1);
  });
  it('never lets the read of one resource start a review of another with the same target and revision', async () => {
    const { operations, paged } = setup(), { scope } = page(), other = operations.forDocument({ ...pagedOperation, prefix: 'second' });
    const { readProof } = await paged.read(HOST, target, scope), change = { target, revision, text: 'new', readProof };
    await expect(other.review(HOST, change, scope)).rejects.toThrow('second_read_retired'); expect(sent).toHaveLength(1);
    await expect(paged.review(HOST, change, scope)).resolves.toMatchObject({ text: 'new' });
  });
  it('calls a host without the route too old only at the steps that say so, and never after a submit', async () => {
    const { operations } = setup(), { scope } = page(), answered = answer;
    for (const [unsupported, read, review] of [[['read', 'review'], 'new_host_unsupported', 'new_host_unsupported'], [['read'], 'new_host_unsupported', 'new_unknown'], [undefined, 'new_unknown', 'new_unknown']] as const) {
      const op = operations.forDocument({ ...pagedOperation, prefix: 'new', unsupported });
      answer = () => 404; await expect(op.read(HOST, target, scope)).rejects.toThrow(read);
      answer = answered; const view = await op.read(HOST, target, scope), change = { target, revision, text: 'new', readProof: view.readProof };
      answer = () => 404; await expect(op.review(HOST, change, scope)).rejects.toThrow(review);
      answer = answered; const admission = await op.review(HOST, change, scope);
      answer = () => 404; await expect(op.submit(HOST, target, admission, scope)).rejects.toThrow('new_unknown'); await expect(op.outcome(HOST, target, admission.operation, scope)).rejects.toThrow('new_unknown');
      answer = answered;
    }
  });
  it('checks each receipt against the summary the person saw, as it was then', async () => {
    const { operations } = setup(), { scope } = page(), answered = answer, summary = { members: ['a'] }, seen: unknown[] = [];
    const op = operations.forDocument({ ...pagedOperation, prefix: 'kept', keepSummary: true, isReceipt: (v: unknown, t: Target, operation: string, reviewed?: unknown): v is Receipt => { seen.push(reviewed); return isReceipt(v, t, operation); } });
    answer = (route, body) => route.endsWith('/reviews') ? { operation: randomUUID(), admission: 'b'.repeat(64), text: 'new', summary } : answered(route, body);
    const admission = await reviewed(op, scope); summary.members.push('b');
    await op.submit(HOST, target, admission, scope); await op.outcome(HOST, target, admission.operation, scope);
    expect(seen).toEqual([{ members: ['a'] }, { members: ['a'] }]);
  });
  it('drops a review that the host answered for something else, or after the connection changed', async () => {
    const { paged, paired } = setup(), { scope } = page(), answered = answer, operation = randomUUID(), late = { operation, admission: 'b'.repeat(64) };
    answer = (route, body) => route.endsWith('/reviews') ? { ...late, text: 'something else' } : answered(route, body);
    await expect(reviewed(paged, scope)).rejects.toThrow('thing_invalid_response');
    answer = () => { connection = 9; return { ...late, text: 'new' }; };
    await expect(paired.review(HOST, { target, revision, text: 'new' })).rejects.toThrow('other_transport_retired');
    answer = answered; const before = sent.length;
    await expect(paged.submit(HOST, target, late, scope)).rejects.toThrow('thing_transport_retired'); await expect(paired.submit(HOST, target, late)).rejects.toThrow('other_transport_retired');
    expect(sent).toHaveLength(before);
  });
  it('counts reviews still in flight against the shared limit, and frees expired ones', async () => {
    const { paired } = setup(), change = { target, revision, text: 'new' }, answered = answer; let release!: () => void;
    const gate = new Promise<void>(done => { release = done; }); answer = async (route, body) => { await gate; return answered(route, body); };
    const inFlight = Array.from({ length: HOST_OPERATION_LIMITS.records }, () => paired.review(HOST, change));
    await expect(paired.review(HOST, change)).rejects.toThrow('other_busy'); expect(sent).toHaveLength(HOST_OPERATION_LIMITS.records);
    release(); await Promise.all(inFlight); await expect(paired.review(HOST, change)).rejects.toThrow('other_busy');
    now += HOST_OPERATION_LIMITS.admissionMs; await expect(paired.review(HOST, change)).resolves.toMatchObject({ text: 'new' });
  });

  describe('a payload sent in chunks', () => {
    const chunk = MANAGED_PAYLOAD_LIMITS.chunkBytes, draft = { name: 'Part', description: '', content: 'x'.repeat(chunk + 10) }, bytes = Buffer.from(JSON.stringify(draft));
    const digest = createHash('sha256').update(bytes).digest('hex'), session = randomUUID();
    const stage = (state: string, offset: number) => ({ session, mode: 'write', state, bytes: bytes.length, offset, digest, expiresInMs: 1000 });
    const expected = [stage('receiving', 0), stage('receiving', chunk), stage('receiving', bytes.length), stage('sealed', bytes.length)];
    const upload = async (replies: unknown[]) => {
      const { operations } = setup(), { scope } = page();
      const parts = operations.forStagedPart({ prefix: 'part', route: t => `agents/${t.agentId}/parts/new`, operations: 'part/operations', isLocalChange: () => true, isReceipt,
        isHeader: (v: unknown): v is { target: Target; revision: string; part: null; payload: null } => !!v, isAdmission: (v: unknown): v is Admission => !!v,
        encode: (value: typeof draft) => Buffer.from(JSON.stringify(value)), parse: (raw: Buffer) => JSON.parse(raw.toString()) as typeof draft, describes: () => true });
      const queue = [...replies]; answer = route => route.includes('/stages') ? queue.shift() : route.endsWith('/reviews') ? { operation: randomUUID(), admission: 'b'.repeat(64) } : { target, revision, part: null, payload: null };
      const view = await parts.read(HOST, target, scope); sent = [];
      return parts.review(HOST, { target, revision, action: 'create', draft, readProof: view.readProof }, scope);
    };
    it('sends every chunk in order, seals it and only then asks for a review', async () => {
      await upload(expected);
      expect(sent.map(({ route }) => route)).toEqual(['', `/${session}/chunks`, `/${session}/chunks`, `/${session}/seal`].map(path => `agents/agent/parts/new/stages${path}`).concat('agents/agent/parts/new/reviews'));
      expect(sent.at(-1)!.body).toEqual({ revision, action: 'create', stage: { session, digest } });
      expect(Buffer.concat([1, 2].map(i => Buffer.from((sent[i].body as { data: string }).data, 'base64'))).equals(bytes)).toBe(true);
    });
    const wrong = { session: randomUUID(), mode: 'read', state: 'aborted', bytes: bytes.length + 1, offset: 1, digest: 'e'.repeat(64) };
    const rows = [0, 1, 2, 3].flatMap(step => Object.entries(wrong).filter(([field]) => step > 0 || field !== 'session').map(([field, value]) => [step, field, value] as const));
    it.each(rows)('stops at reply %i when its %s is wrong', async (step, field, value) => {
      await expect(upload(expected.map((reply, i) => i === step ? { ...reply, [field]: value } : reply))).rejects.toThrow('part_invalid_response');
      expect(sent).toHaveLength(step + 1); expect(sent.some(({ route }) => route.endsWith('/reviews'))).toBe(false);
    });
  });
});
