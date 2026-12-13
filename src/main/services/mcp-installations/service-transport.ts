import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { refuse, type PinnedInstallation } from './admission';
import { isRandomId, snapshotBinding, type Binding } from './host-entry';
import type { AccessHost, InstallationIdentity } from './identity';
import {
  projectResult, projectStructuredResult, snapshotArguments, structuredLimits,
  type ProjectedResult, type StructuredProjection, type ToolArguments, type ToolValue, type ValueSchema,
} from './method-policy';
import {
  bounded, capture, fenced, lifetime, live, sameLease,
  type FamilyKey, type Operation, type Transport,
} from './oauth';
import type { AuthorityPort, Guard, PreparedCall, ServiceRequest } from './transport';

/** Resolved only by the host from the reviewed references. The host owns the
 * identity and key for this binding and invalidates them on authority changes. */
export interface ServiceRoute extends Pick<PinnedInstallation, 'recipient' | 'resource' | 'registration' | 'binding' | 'family'> {
  readonly target: Binding;
  readonly host: Omit<AccessHost, 'withAccess'>;
  readonly identity: Pick<InstallationIdentity, 'status' | 'invalidate'>;
}

type Resolve = (pin: PinnedInstallation) => ServiceRoute | undefined;
type Send = (url: string, init: RequestInit) => Promise<Response>;
type Reply = Awaited<ReturnType<Transport['post']>>;

// Stateless tools/call only. No initialize, session, Origin, redirects or
// notifications. Advertise both HTTP types but accept only a single JSON reply.
const protocol = '2025-11-25';
const failed = { status: 0, outcome: 'failed' } as const;
const releaseFailed = new Error('Installation unavailable');

function checked(resolve: Resolve, pin: PinnedInstallation) {
  const route = resolve(pin);
  if (!route || route.binding !== pin.binding || route.family !== pin.family || route.recipient !== pin.recipient
    || route.resource !== pin.resource || route.registration !== pin.registration) refuse();
  const { host, identity } = route;
  const target = snapshotBinding(route.target);
  const lease = capture(host, target);
  if (lease.launch !== pin.launch || lease.revision !== pin.entry.revision
    || lease.generation !== pin.entry.generation || lease.installationId !== pin.entry.installationId
    || host.current(target) !== true || identity.status().identity !== 'match' || !sameLease(host, lease)) refuse();
  return { target, host, identity, lease };
}

type Limits = ServiceRequest['projection'];
type Content = ProjectedResult['content'];
type Parsed = { error: string } | { content: Content };

/** Only the matched, screened result may cross the signer's unknown-valued callback. */
class Projection {
  constructor(readonly id: string, readonly content: Content) {
    Object.freeze(this);
  }
}

// Consume one Unicode scalar per step. Only the envelope and reviewed schemas
// drive the grammar. Never build an arbitrary tree or accumulate raw JSON.
type Reader<T> = Generator<void, T, string>;
const space = (c: string) => c === ' ' || c === '\t' || c === '\r' || c === '\n';

function* next(): Reader<string> {
  let c: string;
  do { c = yield; } while (space(c));
  return c;
}

function* hexUnit(): Reader<number> {
  let digits = '';
  for (let i = 0; i < 4; i++) {
    const c = yield;
    if (!/^[\da-fA-F]$/.test(c)) refuse();
    digits += c;
  }
  return Number.parseInt(digits, 16);
}

function* escapeChar(): Reader<string> {
  const c = yield;
  if (c !== 'u') {
    if (!'"\\/bfnrt'.includes(c)) refuse();
    return JSON.parse('"\\' + c + '"');
  }
  const first = yield* hexUnit();
  if (first < 0xd800 || first > 0xdfff) return String.fromCharCode(first);
  if (first > 0xdbff || (yield) !== '\\' || (yield) !== 'u') refuse();
  const second = yield* hexUnit();
  if (second < 0xdc00 || second > 0xdfff) refuse();
  return String.fromCharCode(first, second);
}

function* stringBody(remaining: number, accept: (scalar: string) => void): Reader<void> {
  for (;;) {
    const c = yield;
    if (c === '"') return;
    if (c.charCodeAt(0) < 32) refuse();
    const scalar = c === '\\' ? yield* escapeChar() : c;
    remaining -= Buffer.byteLength(scalar);
    if (remaining < 0) refuse();
    accept(scalar);
  }
}

function* stringValue(remaining: number, first?: string, maxLength = remaining): Reader<string> {
  if ((first ?? (yield* next())) !== '"') refuse();
  let value = '';
  yield* stringBody(remaining, scalar => {
    if (value.length + scalar.length > maxLength) refuse();
    value += scalar;
  });
  return value;
}

function* fields(schema: Record<string, () => Reader<void>>, optional?: string): Reader<void> {
  if ((yield* next()) !== '{') refuse();
  const seen = new Set<string>();
  const names = Object.keys(schema);
  const maxKeyBytes = Math.max(16, ...names.map(name => name.length));
  for (;;) {
    const key = yield* stringValue(maxKeyBytes);
    if (!Object.prototype.hasOwnProperty.call(schema, key) || seen.has(key) || (yield* next()) !== ':') refuse();
    seen.add(key);
    yield* schema[key]();
    const delimiter = yield* next();
    if (delimiter === '}') break;
    if (delimiter !== ',') refuse();
  }
  if (names.some(key => key !== optional && !seen.has(key))) refuse();
}

/** Parse only declared fields. Each child also returns its delimiter because
 * a JSON integer ends at the first non-digit. Depth includes the root. */
function* structuredObject(schema: StructuredProjection['schema']): Reader<ToolArguments> {
  let keys = 0;
  let values = 1;

  function* object(spec: Extract<ValueSchema, { type: 'object' }>, depth: number): Reader<ToolArguments> {
    const record: Record<string, ToolValue> = Object.create(null);
    let c = yield* next();
    if (c !== '}') {
      for (;;) {
        if (++keys > structuredLimits.maxKeys) refuse();
        const key = yield* stringValue(structuredLimits.maxKeyBytes, c);
        const field = spec.fields.find(item => item.name === key);
        if (!field || key in record || (yield* next()) !== ':') refuse();
        const { value, delimiter } = yield* child(field.value, depth + 1, yield* next());
        record[key] = value;
        if (delimiter === '}') break;
        if (delimiter !== ',') refuse();
        c = yield* next();
      }
    }
    if (spec.fields.some(field => !field.optional && !(field.name in record))) refuse();
    return record;
  }

  function* child(spec: ValueSchema, depth: number, first: string): Reader<{ value: ToolValue; delimiter: string }> {
    if (depth > structuredLimits.maxDepth || ++values > structuredLimits.maxValues) refuse();
    let value: ToolValue;
    switch (spec.type) {
      case 'object':
        if (first !== '{') refuse();
        value = yield* object(spec, depth);
        break;
      case 'array': {
        if (first !== '[') refuse();
        const items: ToolValue[] = [];
        let c = yield* next();
        if (c !== ']') {
          for (;;) {
            if (items.length >= spec.maxItems) refuse();
            const item = yield* child(spec.items, depth + 1, c);
            items.push(item.value);
            if (item.delimiter === ']') break;
            if (item.delimiter !== ',') refuse();
            c = yield* next();
          }
        }
        value = items;
        break;
      }
      case 'string':
        value = yield* stringValue(structuredLimits.maxStringBytes, first, spec.maxLength);
        break;
      case 'boolean':
        if (first !== 't' && first !== 'f') refuse();
        value = first === 't';
        for (const c of value ? 'rue' : 'alse') if ((yield) !== c) refuse();
        break;
      case 'integer': {
        // Require an exact safe integer literal, with no rounding or -0.
        let c = first;
        if (c === '-') c = yield;
        if (!/^\d$/.test(c) || (first === '-' && c === '0')) refuse();
        let n = Number(c);
        c = yield;
        while (/^\d$/.test(c)) {
          if (!n) refuse();
          n = n * 10 + Number(c);
          if (!Number.isSafeInteger(n)) refuse();
          c = yield;
        }
        value = first === '-' ? -n : n;
        if (value < spec.min || value > spec.max) refuse();
        return { value, delimiter: space(c) ? yield* next() : c };
      }
    }
    return { value, delimiter: yield* next() };
  }

  if ((yield* next()) !== '{') refuse();
  return yield* object(schema, 1);
}

/** Drive the same reader from wire scalars or the decoded text block. Charge
 * syntax, whitespace and escapes before forwarding each scalar. No JSON.parse
 * of the mirror, which would buffer text and silently collapse duplicate keys. */
function* structuredCopy(profile: StructuredProjection, textBytes?: number): Reader<ToolArguments> {
  const parser = structuredObject(profile.schema);
  let state = parser.next();
  let remaining: number = structuredLimits.maxBytes;
  const accept = (c: string) => {
    remaining -= Buffer.byteLength(c);
    if (remaining < 0) refuse();
    if (!state.done) state = parser.next(c);
    else if (!space(c)) refuse();
  };
  if (textBytes === undefined) {
    while (!state.done) accept(yield);
  } else {
    if ((yield* next()) !== '"') refuse();
    yield* stringBody(textBytes, accept);
    if (!state.done) refuse();
  }
  return state.value;
}

function literal(value: string) {
  return function* (): Reader<void> {
    if ((yield* stringValue(Buffer.byteLength(value))) !== value) refuse();
  };
}

function* parseReply(status: number, id: string, limits: Limits): Reader<Parsed> {
  if (status === 401) {
    let error = '';
    yield* fields({ *error() { error = yield* stringValue(32); } });
    return { error };
  }
  const content: Content[number][] = [];
  const profile = Object.prototype.hasOwnProperty.call(limits, 'structured') ? limits.structured : undefined;
  let structured: ToolArguments | undefined;
  let mirror: ToolArguments | undefined;
  let remaining = limits.maxBytes;
  function* blocks(): Reader<void> {
    if ((yield* next()) !== '[') refuse();
    if (profile) {
      yield* fields({
        type: literal('text'),
        *text() { mirror = yield* structuredCopy(profile, Math.min(limits.maxItemBytes, remaining)); },
      });
      if ((yield* next()) !== ']') refuse();
      return;
    }
    for (;;) {
      if (content.length >= limits.maxItems) refuse();
      let text = '';
      yield* fields({
        type: literal('text'),
        *text() { text = yield* stringValue(Math.min(limits.maxItemBytes, remaining)); },
      });
      if (!text.trim()) refuse();
      remaining -= Buffer.byteLength(text);
      content.push(Object.freeze({ type: 'text', text }));
      const delimiter = yield* next();
      if (delimiter === ']') return;
      if (delimiter !== ',') refuse();
    }
  }
  yield* fields({
    jsonrpc: literal('2.0'), id: literal(id),
    *result() {
      yield* fields({
        content: blocks,
        ...(profile && {
          *structuredContent() { structured = yield* structuredCopy(profile); },
        }),
        *isError(): Reader<void> {
          if ((yield* next()) !== 'f') refuse();
          for (const c of 'alse') if ((yield) !== c) refuse();
        },
      }, 'isError');
    },
  });
  if (profile) {
    if (!structured || !mirror || !isDeepStrictEqual(structured, mirror)) refuse();
    return projectStructuredResult(limits, structured);
  }
  return projectResult(limits, content);
}

async function readBody(op: Operation, response: Response, endpoint: string, id: string, limits: Limits) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ended = false;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let size = 0;
  try {
    const { headers, status } = response;
    if (!live(op) || response.redirected !== false || response.url !== endpoint
      || (status !== 200 && status !== 401) || headers.has('location') || headers.has('mcp-session-id')
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type') ?? '')) refuse();
    const length = headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > 65536)) refuse();
    const parser = parseReply(status, id, limits);
    let state = parser.next();
    reader = response.body?.getReader();
    if (!reader) refuse();
    for (let i = 0; i < 256; i++) {
      if (!live(op)) refuse();
      const chunk = await bounded(op.signal, reader.read());
      if (!live(op)) refuse();
      if (chunk.done) {
        ended = true;
        if (decoder.decode() || !state.done) refuse();
        return { status, headers, body: state.value };
      }
      size += chunk.value.byteLength;
      if (size > 65536) refuse();
      for (let offset = 0; offset < chunk.value.length; offset += 1024) {
        const part = chunk.value.subarray(offset, offset + 1024);
        for (const c of decoder.decode(part, { stream: true })) {
          if (!state.done) state = parser.next(c);
          else if (!space(c)) refuse();
        }
      }
    }
    refuse();
  } catch {
    // telemetry-exempt: discard HTTP and decoding diagnostics.
    // Refusal can precede reader acquisition. Releasing the lock alone
    // leaves an unfinished response producing data.
    try {
      if (!ended) {
        const cancelled = reader ? reader.cancel() : response.body?.cancel();
        if (cancelled) await bounded(AbortSignal.timeout(1_000), cancelled);
      }
    } catch {
      // telemetry-exempt: propagate only the need for quarantine.
      throw releaseFailed;
    }
    refuse();
  } finally {
    reader?.releaseLock();
  }
}

// Include terminal second challenges in the key's replay window too.
const challenges = new WeakMap<FamilyKey, Map<string, number>>();
function fresh(key: FamilyKey, nonce: string, now: number): boolean {
  const seen = challenges.get(key) ?? new Map<string, number>();
  for (const [id, until] of seen) if (until <= now) seen.delete(id);
  if (seen.has(nonce) || seen.size >= 256) return false;
  seen.set(nonce, now + 60);
  challenges.set(key, seen);
  return true;
}

// Compare decoded business text across block boundaries, including against
// the first exchange on a nonce retry. No access bytes or reusable proof are
// retained. A service trusted with the request could still re-encode data.
class Reflections {
  private readonly values: Set<string>;

  constructor(id: string, key: FamilyKey, target: Binding) {
    this.values = new Set([
      id, key.jkt, key.jwk.x, key.jwk.y, target.pins.issuer, target.pins.resource,
      target.clientId, target.serviceId, target.agentRef, target.familyId,
    ]);
  }

  proof(compact: string) {
    const parts = compact.split('.');
    for (const part of parts) this.values.add(part.slice(0, 32));
    const { jti, ath } = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (!isRandomId(jti) || !isRandomId(ath)) refuse();
    this.values.add(jti);
    this.values.add(ath);
  }

  headers(headers: Headers) {
    // Routine HTTP metadata also occurs in business text. Request and proof
    // values are already screened independently of the response field name.
    const remember = (value: string) => {
      if (value.length >= 8 && !/^\d+$/.test(value)) this.values.add(value);
    };
    const cookies = headers.has('set-cookie') ? headers.getSetCookie() : [];
    if (cookies.length > 128) refuse();
    let remaining = 16384;
    for (const value of [headers.get('www-authenticate'), headers.get('dpop-nonce'), ...cookies]) {
      if (!value) continue;
      remaining -= Buffer.byteLength(value);
      if (remaining < 0) refuse();
      remember(value);
    }
    for (const cookie of cookies) {
      const pair = cookie.split(';', 1)[0];
      const separator = pair.indexOf('=');
      if (separator >= 0) remember(pair.slice(separator + 1).trim().replace(/^"(.*)"$/, '$1'));
    }
  }

  check(content: Content) {
    const joined = content.map(block => block.text).join('');
    for (const value of this.values) if (joined.includes(value)) refuse();
  }
}

async function responseFor(
  op: Operation, route: ReturnType<typeof checked>, key: FamilyKey, id: string, limits: Limits, reflections: Reflections,
  pending: Promise<Response>,
): Promise<Reply> {
  const response = await pending;
  const { status, headers, body } = await readBody(op, response, route.target.pins.resource, id, limits);
  if (!live(op)) return failed;
  reflections.headers(headers);
  const auth = headers.get('www-authenticate');
  const nonce = headers.get('dpop-nonce');
  if (status === 401) {
    if (!('error' in body)) return failed;
    if (auth === 'DPoP error="invalid_token"' && body.error === 'invalid_token' && nonce === null) {
      // This cannot distinguish expiry from revocation. Recovery and fresh
      // attestation belong to the host, never replay this invocation.
      fenced(op, () => route.identity.invalidate());
      return failed;
    }
    // Only this complete challenge guarantees the service did not dispatch.
    if (auth !== 'DPoP error="use_dpop_nonce"' || body.error !== 'use_dpop_nonce' || !isRandomId(nonce)
      || !fresh(key, nonce, op.now())) return failed;
    return { status, outcome: 'use_dpop_nonce', nonce, processed: false };
  }
  if (auth !== null || nonce !== null || !('content' in body)) return failed;
  const { content } = body;
  reflections.check(content);
  return { status, outcome: 'success', deliver: accept => accept(new Projection(id, content)) };
}

function prepare(resolve: Resolve, pin: PinnedInstallation, signal: AbortSignal, send: Send): PreparedCall {
  const route = checked(resolve, pin);
  const { target, host, identity, lease } = route;
  const close = new AbortController();
  const lifetimeSignal = lifetime(host, AbortSignal.any([signal, close.signal, AbortSignal.timeout(30_000)]));
  const deadline = host.now() + 30;
  if (!Number.isSafeInteger(deadline) || lifetimeSignal.aborted) refuse();
  let spent = false;
  let uncertain = false;
  let pending: Promise<Reply> | undefined;

  async function* run(id: string, body: string, limits: Limits, ath: string, guard: Guard) {
    let used = false;
    const current = () => {
      const next = checked(resolve, pin);
      return next.host === host && next.identity === identity && isDeepStrictEqual(next.target, target);
    };
    try {
      let complete: Content | undefined;
      if (lifetimeSignal.aborted || !current() || !sameLease(host, lease) || host.now() >= deadline) refuse();
      await bounded(lifetimeSignal, host.useKey(target, async key => {
        if (used || key.jkt !== target.jkt) refuse();
        used = true;
        const reflections = new Reflections(id, key, target);
        let accepted: Content | undefined;
        let permitted = true;
        let handingOff = false;
        const transport: Transport = {
          jwks: () => refuse(),
          post(signed, abort) {
            if (!handingOff || signed.endpoint !== target.pins.resource || signed.body !== body
              || !signed.authorization || abort !== lifetimeSignal) refuse();
            handingOff = false;
            const init: RequestInit = {
              method: 'POST', body, signal: abort, redirect: 'error', credentials: 'omit', cache: 'no-store',
              headers: {
                'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
                'MCP-Protocol-Version': protocol, Authorization: signed.authorization, DPoP: signed.dpop,
              },
            };
            // Both writers are held through fetch handoff. Retirement can
            // suppress delivery but cannot recall a request already sent.
            const first = !pending;
            reflections.proof(signed.dpop);
            if (!live(op)) refuse();
            pending = responseFor(op, route, key, id, limits, reflections, send(signed.endpoint, init)).then(reply => {
              if (!live(op)) return failed;
              // Only a verified, unprocessed first challenge can authorize
              // one more synchronous vault handoff for this request.
              permitted = first && reply.outcome === 'use_dpop_nonce' && reply.processed === false;
              return reply;
            }).catch(reason => {
              if (reason === releaseFailed) uncertain = true;
              return failed;
            });
            return pending;
          },
        };
        const op: Operation = {
          lease, current, deadline, signal: lifetimeSignal, now: () => host.now(),
          host: {
            lease: () => host.lease(), now: () => host.now(), shutdown: host.shutdown,
            write: (expected, effect) => host.write(expected, () => effect(transport)),
          },
        };
        if (!live(op)) refuse();
        const sent = await key.send(op, {
          kind: 'resource', target, ath, body,
          withAccess(use) {
            if (!permitted || !live(op)) refuse();
            permitted = false;
            guard(bytes => {
              if (!live(op)) refuse();
              handingOff = true;
              try {
                use(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
              } finally {
                handingOff = false;
              }
            });
          },
        }, value => {
          if (!(value instanceof Projection) || value.id !== id) refuse();
          accepted = value.content;
        });
        if (!live(op) || !sent || !accepted) refuse();
        complete = accepted;
      }));
      if (!complete || lifetimeSignal.aborted || !current() || !sameLease(host, lease) || host.now() >= deadline) refuse();
      yield Object.freeze({ id, kind: 'complete', content: complete });
    } catch {
      // telemetry-exempt: signer, HTTP and host failures can include credentials.
      refuse();
    }
  }

  return Object.freeze({
    recipient: pin.recipient, resource: pin.resource, registration: pin.registration,
    write(request: ServiceRequest, bytes: Uint8Array, caller: AbortSignal, guard: Guard) {
      if (spent || caller !== signal || lifetimeSignal.aborted) refuse();
      spent = true;
      try {
        const { id, tool, projection, argumentsJson } = request;
        const method = pin.methods.find(item => item.name === tool);
        if (!method || request.method !== 'tools/call' || projection !== method.projection
          || !Object.isFrozen(request) || !Object.isFrozen(request.arguments)) refuse();
        // Reuse the encoding bound to the broker's frozen snapshot. Never
        // interpolate caller JSON or re-encode arguments during signing.
        const { json } = snapshotArguments(method, request.arguments);
        if (json !== argumentsJson) refuse();
        const body = '{"jsonrpc":"2.0","id":' + JSON.stringify(id) + ',"method":"tools/call","params":{"name":'
          + JSON.stringify(tool) + ',"arguments":' + json + '}}';
        return run(id, body, projection, createHash('sha256').update(bytes).digest('base64url'), guard);
      } catch {
        // telemetry-exempt: never surface serialization diagnostics.
        refuse();
      }
    },
    async close() {
      close.abort();
      // An unresponsive HTTP implementation must quarantine the connection.
      if (pending) await bounded(AbortSignal.timeout(1_000), pending).catch(refuse);
      if (uncertain) refuse();
    },
  });
}

export function createServiceTransport(resolve: Resolve, send: Send = fetch): AuthorityPort {
  return {
    active(pin) {
      try {
        checked(resolve, pin);
        return true;
      } catch {
        // telemetry-exempt: never surface identity or binding details.
        return false;
      }
    },
    async prepare(pin, signal) {
      try {
        return prepare(resolve, pin, signal, send);
      } catch {
        // telemetry-exempt: suppress all host diagnostics.
        refuse();
      }
    },
  };
}
