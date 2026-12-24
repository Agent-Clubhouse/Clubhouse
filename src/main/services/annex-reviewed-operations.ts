import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { HOST_OPERATION_LIMITS, isRevision } from '../../shared/remote-host-operation';
import { isManagedPartTarget, sameManagedPartTarget, type ManagedPartAction, type ManagedPartTarget } from '../../shared/remote-managed-parts';
import { MANAGED_PAYLOAD_LIMITS, MANAGED_SKILL_CONTROL_BYTES, isManagedPayloadChunk, isManagedPayloadDescriptor, type ManagedPayloadDescriptor } from '../../shared/remote-managed-payloads';

/**
 * The controller side of every reviewed change on another computer (HOST-15).
 *
 * The host reviews one change and answers with an admission. This side submits that admission at
 * most once, only over the transport that was reviewed, and recovers a lost reply by GET only.
 * This file is the one place that rule lives. A resource is a descriptor: its routes, its limits and
 * its validators.
 *
 *  - `forDocument`: the read, the review, the submit and the status all belong to one open page.
 *  - `forStagedPart`: the same, for a payload too large for one request.
 *  - `forPairing`: bound to the transport only.
 */

/** Main-only physical document witness. The nonce is never accepted from a renderer or sent to a host. */
export interface DocumentScope { nonce: string; signal: AbortSignal; current(): void }
/** One captured connection to a host. `identity` tells it apart from any later connection to the same host. */
export interface ReviewTransport { host: string; identity(): readonly unknown[]; current(): boolean }
export interface ReviewTransports {
  /** Undefined when the host has no connection to capture. */
  capture(host: string): ReviewTransport | undefined;
  /** How many admissions may be open at once, when it is not the usual number. */
  maxLeases?: number;
  request(host: string, prefix: string, route: string, maxResponseBytes: number, body?: unknown, document?: DocumentScope, notFoundCode?: string): Promise<unknown>;
}
export interface Commit { operation: string; admission: string }
type Proven<T> = T & { readProof: string };

interface Operation<Target, Receipt> {
  /** Starts every error code of this resource. */
  prefix: string;
  /** The resource itself. Reviews go to `<route>/reviews`. */
  route(target: Target): string;
  /** Where admissions are submitted and their status is read. */
  operations: string;
  /** The largest submit or status answer, when it is not the usual one. */
  receiptBytes?: number;
  sameTarget(a: Target, b: Target): boolean;
  /** `reviewed` is the summary the person saw, when `keepSummary` asks for it. */
  isReceipt(value: unknown, target: Target, operation: string, reviewed?: unknown): value is Receipt;
  keepSummary?: boolean;
}
export interface QueriedOperation<Target, Change, Admission, Receipt> extends Operation<Target, Receipt> {
  /** The largest read or review answer. */
  bytes: number;
  isTarget(value: unknown): value is Target;
  isChange(value: unknown): value is Change;
  isAdmission(value: unknown, change: Change): value is Admission;
  /** The parts of the target. A read proof names them and the resource, so it never passes for another. */
  proofSubject(target: Target): unknown[];
  /** Tells a change that is only too large apart from an invalid one, before anything is sent. */
  size?: { isShape(value: unknown): boolean; fits(body: unknown): boolean };
  /** Steps where a host without this route is too old, so nothing happened there: `<prefix>_host_unsupported`. */
  unsupported?: ReadonlyArray<'read' | 'review'>;
}
export interface DocumentOperation<Target, View, Change, Admission, Receipt> extends QueriedOperation<Target, Change, Admission, Receipt> {
  isView(value: unknown, target: Target): value is View;
}
export interface PairingOperation<Target, Change, Admission, Receipt> extends Operation<Target, Receipt> {
  bytes: number;
  isAdmission(value: unknown, change: Change): value is Admission;
  /** What the review sends, when it is not the change without its target. */
  reviewBody?(change: Change): unknown;
}
interface PartDraft<Content> { name: string; description: string; content: Content }
interface PartHeader { target: ManagedPartTarget; revision: string; part: { name: string; description: string; builtin: boolean } | null; payload: ManagedPayloadDescriptor | null }
interface StagedChange { target: ManagedPartTarget; revision: string; action: ManagedPartAction; stage?: { session: string; digest: string } }
export interface StagedPartOperation<Header, Draft, Content, Admission, Receipt> extends Omit<Operation<ManagedPartTarget, Receipt>, 'sameTarget'> {
  isHeader(value: unknown, target: ManagedPartTarget): value is Header;
  isLocalChange(value: unknown): boolean;
  isAdmission(value: unknown, change: StagedChange): value is Admission;
  encode(draft: Draft): Buffer;
  parse(bytes: Buffer, options?: { builtin: boolean; preserve: boolean }): PartDraft<Content>;
  /** The host must describe the payload this controller uploaded, not another one. */
  describes(admission: Admission, draft: PartDraft<Content>): boolean;
}

/** Proof subject of an agent resource, or of one named part of an agent. */
export const agentSubject = (target: { projectId: string; agentId: string }, name?: string): unknown[] => [target.projectId, target.agentId, name ?? null];

interface Lease { host: string; prefix: string; subject: unknown; token: string; transport: ReviewTransport; document?: DocumentScope; summary?: unknown; expires: number; used: boolean }

export function documentCurrent(document: DocumentScope): boolean {
  try { document.current(); return !document.signal.aborted; }
  catch {
    // telemetry-exempt: retired document; never log its private nonce or response.
    return false;
  }
}
/** The connection and the page it was made with. Its age is checked only before something is sent. */
const leaseCurrent = (lease: Lease) => lease.transport.current() && (!lease.document || documentCurrent(lease.document));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function createReviewedOperations({ capture, request, maxLeases = HOST_OPERATION_LIMITS.records }: ReviewTransports) {
  const leases = new Map<string, Lease>();
  const proofKey = randomBytes(32);
  let pending = 0;
  /** What a host without this route is said to be, when the resource wants more than the usual uncertain answer. */
  const notFound = (op: { prefix: string; unsupported?: ReadonlyArray<'read' | 'review'> }, step: 'read' | 'review') => op.unsupported?.includes(step) ? `${op.prefix}_host_unsupported` : undefined;

  function open(host: string, prefix: string, document: DocumentScope): ReviewTransport {
    const transport = capture(host);
    if (!transport?.current()) throw new Error(`${prefix}_transport_retired`);
    document.current(); return transport;
  }
  function proofOf(prefix: string, transport: ReviewTransport, document: DocumentScope, subject: unknown[], revision: string): string {
    document.current();
    if (document.signal.aborted || !transport.current()) throw new Error(`${prefix}_transport_retired`);
    return createHmac('sha256', proofKey).update(JSON.stringify([...transport.identity(), document.nonce, prefix, ...subject, revision])).digest('hex');
  }
  /** A review must come from the same document over the same transport that read this revision. */
  function checkProof(prefix: string, proof: string, transport: ReviewTransport, document: DocumentScope, subject: unknown[], revision: string): void {
    if (!isRevision(proof) || !timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(proofOf(prefix, transport, document, subject, revision), 'hex'))) throw new Error(`${prefix}_read_retired`);
  }

  async function review<Admission extends Commit>(host: string, op: { prefix: string; bytes: number; unsupported?: ReadonlyArray<'read' | 'review'>; keepSummary?: boolean }, route: string, subject: unknown, body: unknown, isAdmission: (value: unknown) => value is Admission,
    read?: { document: DocumentScope; proof: string; subject: unknown[]; revision: string }): Promise<Admission> {
    const { prefix } = op;
    for (const [id, lease] of leases) if (lease.expires <= performance.now()) leases.delete(id);
    if (leases.size + pending >= maxLeases) throw new Error(`${prefix}_busy`);
    const transport = capture(host);
    if (!transport) throw new Error(`${prefix}_transport_retired`);
    if (read) checkProof(prefix, read.proof, transport, read.document, read.subject, read.revision);
    const expires = performance.now() + HOST_OPERATION_LIMITS.admissionMs;
    pending++;
    try {
      const result = await request(host, prefix, `${route}/reviews`, op.bytes, body, read?.document, notFound(op, 'review'));
      if (!isAdmission(result)) throw new Error(`${prefix}_invalid_response`);
      if (!transport.current()) throw new Error(`${prefix}_transport_retired`);
      leases.set(result.operation, { host: transport.host, prefix, subject: structuredClone(subject), token: result.admission, transport, document: read?.document, expires, used: false,
        ...(op.keepSummary && { summary: structuredClone((result as { summary?: unknown }).summary) }) });
      return result;
    } finally { pending--; }
  }
  /** The lease this caller may use: its own host, resource, target and document, still current. */
  function leaseFor<Target>(host: string, op: Operation<Target, unknown>, target: Target, operation: string, document?: DocumentScope): Lease {
    const lease = leases.get(operation);
    if (!lease || lease.host !== host.toLowerCase() || lease.prefix !== op.prefix || !op.sameTarget(lease.subject as Target, target)
      || lease.document?.nonce !== document?.nonce
      || lease.expires <= performance.now() || !leaseCurrent(lease)) throw new Error(`${op.prefix}_transport_retired`);
    return lease;
  }
  async function submit<Target, Receipt>(host: string, op: Operation<Target, Receipt>, target: Target, commit: Commit, document?: DocumentScope): Promise<Receipt> {
    const lease = leaseFor(host, op, target, commit.operation, document);
    if (lease.used || lease.token !== commit.admission) throw new Error(`${op.prefix}_transport_retired`);
    lease.used = true; // Even a lost result permits only a GET, never a second POST from this admission.
    if (document) lease.expires = performance.now() + HOST_OPERATION_LIMITS.receiptMs; // From here the lease only allows its status.
    const result = await request(host, op.prefix, op.operations, op.receiptBytes ?? HOST_OPERATION_LIMITS.responseBytes, { operation: commit.operation, admission: commit.admission }, document);
    if (document && !lease.transport.current() || !op.isReceipt(result, target, commit.operation, lease.summary)) throw new Error(`${op.prefix}_invalid_response`);
    return result;
  }
  async function status<Target, Receipt>(host: string, op: Operation<Target, Receipt>, target: Target, operation: string, document?: DocumentScope): Promise<Receipt> {
    const lease = document && leaseFor(host, op, target, operation, document);
    if (lease && !lease.used) throw new Error(`${op.prefix}_transport_retired`);
    const result = await request(host, op.prefix, `${op.operations}/${encodeURIComponent(operation)}`, op.receiptBytes ?? HOST_OPERATION_LIMITS.responseBytes, undefined, document);
    if (lease && !leaseCurrent(lease) || !op.isReceipt(result, target, operation, lease?.summary)) throw new Error(`${op.prefix}_invalid_response`);
    return result;
  }
  const documentCommit = <Target, Receipt>(op: Operation<Target, Receipt>) => ({
    submit: (host: string, target: Target, commit: Commit, document: DocumentScope) => submit(host, op, target, commit, document),
    outcome: (host: string, target: Target, operation: string, document: DocumentScope) => status(host, op, target, operation, document),
  });

  /** Bound to one open document. `read` takes the query and the view's own check, because some views answer for more than their target. */
  function forQueriedDocument<Target, Change extends { target: Target; revision: string }, Admission extends Commit, Receipt>(op: QueriedOperation<Target, Change, Admission, Receipt>) {
    return {
      async read<View extends { revision: string }>(host: string, target: Target, query: string, isView: (value: unknown, target: Target) => value is View, document: DocumentScope): Promise<Proven<View>> {
        if (!op.isTarget(target)) throw new Error(`${op.prefix}_invalid`);
        const transport = open(host, op.prefix, document);
        const result = await request(host, op.prefix, `${op.route(target)}${query}`, op.bytes, undefined, document, notFound(op, 'read'));
        if (!isView(result, target)) throw new Error(`${op.prefix}_invalid_response`);
        return { ...result, readProof: proofOf(op.prefix, transport, document, op.proofSubject(target), result.revision) };
      },
      async review(host: string, change: Proven<Change>, document: DocumentScope): Promise<Admission> {
        if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Error(`${op.prefix}_invalid`);
        const { readProof, ...raw } = change;
        const { target: _target, ...body } = raw;
        if (typeof readProof !== 'string' || op.size && !op.size.isShape(raw)) throw new Error(`${op.prefix}_invalid`);
        if (op.size && !op.size.fits(body)) throw new Error(`${op.prefix}_too_large`);
        if (!op.isChange(raw)) throw new Error(`${op.prefix}_invalid`);
        const { target, revision } = raw;
        return review(host, op, op.route(target), target, body, (value): value is Admission => op.isAdmission(value, raw),
          { document, proof: readProof, subject: op.proofSubject(target), revision });
      },
      ...documentCommit(op),
    };
  }

  return {
    /** Admissions of an open document never outlive the client that made them. */
    retireDocuments(): void { for (const [id, lease] of leases) if (lease.document) leases.delete(id); },

    forQueriedDocument,
    forDocument<Target, View extends { revision: string }, Change extends { target: Target; revision: string }, Admission extends Commit, Receipt>(op: DocumentOperation<Target, View, Change, Admission, Receipt>) {
      const queried = forQueriedDocument(op);
      return { ...queried, read: (host: string, target: Target, document: DocumentScope): Promise<Proven<View>> => queried.read(host, target, '', op.isView, document) };
    },

    /** Bound to the authenticated transport, not to a document. Its status can be read at any time: the host decides who may see it. */
    forPairing<Target, Change extends { target: Target }, Admission extends Commit, Receipt>(op: PairingOperation<Target, Change, Admission, Receipt>) {
      return {
        review(host: string, change: Change): Promise<Admission> {
          const { target, ...body } = change;
          return review(host, op, op.route(target), target, op.reviewBody ? op.reviewBody(change) : body, (value): value is Admission => op.isAdmission(value, change));
        },
        submit: (host: string, target: Target, commit: Commit) => submit(host, op, target, commit),
        outcome: (host: string, target: Target, operation: string) => status(host, op, target, operation),
      };
    },

    /** A shared part whose content travels in checked chunks: downloaded after its header, uploaded and sealed before its review. */
    forStagedPart<Header extends PartHeader, Draft, Content, Admission extends Commit, Receipt>(op: StagedPartOperation<Header, Draft, Content, Admission, Receipt>) {
      type View = Omit<Header, 'part' | 'payload'> & { part: (NonNullable<Header['part']> & { content: Content }) | null };
      const { prefix } = op, invalid = () => new Error(`${prefix}_invalid_response`);
      const session = (host: string, target: ManagedPartTarget, document: DocumentScope) => {
        const transport = open(host, prefix, document), subject = agentSubject(target, target.partId);
        const current = () => { document.current(); if (!transport.current()) throw new Error(`${prefix}_transport_retired`); };
        current();
        return { transport, subject, current };
      };
      return {
        async read(host: string, target: ManagedPartTarget, document: DocumentScope): Promise<Proven<View>> {
          if (!isManagedPartTarget(target)) throw new Error(`${prefix}_invalid`);
          const { transport, subject, current } = session(host, target, document), route = op.route(target);
          const header = await request(host, prefix, route, 2 * 1024 * 1024, undefined, document); current();
          if (!op.isHeader(header, target)) throw invalid();
          const { payload, part, ...view } = header;
          const proven = (full: View['part']) => ({ ...view, part: full, readProof: proofOf(prefix, transport, document, subject, header.revision) }) as Proven<View>;
          if (!payload || !part) return proven(null);
          const chunks: Buffer[] = []; let offset = 0;
          do {
            const chunk = await request(host, prefix, `${route}/stages/${encodeURIComponent(payload.session)}/chunks?offset=${offset}`, MANAGED_SKILL_CONTROL_BYTES, undefined, document); current();
            if (!isManagedPayloadChunk(chunk) || chunk.offset !== offset || chunk.total !== payload.bytes || chunk.digest !== payload.digest) throw invalid();
            const bytes = Buffer.from(chunk.data, 'base64');
            if (bytes.toString('base64') !== chunk.data || bytes.length !== chunk.next - offset || chunk.next < payload.bytes && chunk.next <= offset) throw invalid();
            chunks.push(bytes); offset = chunk.next;
          } while (offset < payload.bytes);
          const bytes = Buffer.concat(chunks, payload.bytes);
          if (sha256(bytes) !== payload.digest) throw invalid();
          const draft = op.parse(bytes, { builtin: part.builtin, preserve: true }); current();
          if (draft.name !== part.name || draft.description !== part.description) throw invalid();
          return proven({ ...part, content: draft.content } as View['part']);
        },
        async review(host: string, change: Proven<Omit<StagedChange, 'stage'>> & { draft?: Draft }, document: DocumentScope): Promise<Admission> {
          if (!op.isLocalChange(change)) throw new Error(`${prefix}_invalid`);
          const { target, revision, readProof, action, draft } = change, route = op.route(target);
          const { transport, subject, current } = session(host, target, document);
          const proof = () => { current(); checkProof(prefix, readProof, transport, document, subject, revision); };
          proof();
          const raw: StagedChange = { target, revision, action };
          let uploaded: PartDraft<Content> | undefined;
          if (draft) {
            const bytes = op.encode(draft); uploaded = op.parse(bytes); proof();
            const digest = sha256(bytes); let id: string | undefined;
            // Every step must name the same session and count exactly the bytes sent so far.
            const send = async (path: string, body: unknown, state: 'receiving' | 'sealed', offset: number) => {
              const stage = await request(host, prefix, `${route}/stages${path}`, MANAGED_SKILL_CONTROL_BYTES, body, document); proof();
              if (!isManagedPayloadDescriptor(stage) || stage.mode !== 'write' || stage.state !== state || stage.offset !== offset || stage.bytes !== bytes.length || stage.digest !== digest
                || id !== undefined && stage.session !== id) throw invalid();
              return stage.session;
            };
            id = await send('', { revision, bytes: bytes.length, digest }, 'receiving', 0);
            const stage = `/${encodeURIComponent(id)}`;
            for (let offset = 0; offset < bytes.length; offset += MANAGED_PAYLOAD_LIMITS.chunkBytes) {
              const next = Math.min(bytes.length, offset + MANAGED_PAYLOAD_LIMITS.chunkBytes);
              await send(`${stage}/chunks`, { offset, data: bytes.subarray(offset, next).toString('base64') }, 'receiving', next);
            }
            await send(`${stage}/seal`, {}, 'sealed', bytes.length);
            raw.stage = { session: id, digest };
          }
          const { target: _target, ...body } = raw;
          return review(host, { prefix, bytes: MANAGED_SKILL_CONTROL_BYTES }, route, target, body,
            (value): value is Admission => op.isAdmission(value, raw) && (!uploaded || op.describes(value, uploaded)),
            { document, proof: readProof, subject, revision });
        },
        ...documentCommit({ ...op, sameTarget: sameManagedPartTarget }),
      };
    },
  };
}
