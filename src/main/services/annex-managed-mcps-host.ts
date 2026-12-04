/** Private staged managed MCP parts: review a sealed digest, submit once, recover only the original outcome. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';
import { ManagedPayloadStaging } from './managed-payload-staging';
import { createManagedMcpSource } from './managed-mcp-source';
import { encodeManagedMcpDraft, parseManagedMcpDraft } from './managed-mcp-payload';
import { canonicalHash } from './asset-catalog/canonical-hash';
import { validatePayload } from './asset-catalog/validation';
import { isManagedPartTarget, type ManagedPartTarget, type ManagedPartResult } from '../../shared/remote-managed-parts';
import { isRevision } from '../../shared/remote-host-operation';
import { MANAGED_MCPS_PREFIX as PREFIX, isManagedMcpChange, isManagedMcpHeader,
  type ManagedMcpChange, type ManagedMcpDraft, type ManagedMcpHeader, type ManagedMcpSummary } from '../../shared/remote-managed-mcps';
const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const subject = (target: ManagedPartTarget) => JSON.stringify(['mcp', target.projectId, target.agentId, target.partId ?? null]);
const ownerSlot = Symbol('managed-mcps-owner');
interface Slot { owner: string; assertion?: () => void; bind?: (operation: string) => void; cancel?: () => void }
interface Request extends ManagedMcpChange { slot: Slot }
function mcpStaging(staging: ManagedPayloadStaging): ManagedPayloadStaging {
  const mapped = (error: unknown): never => {
    if (error instanceof HostOperationError && error.code.startsWith('managed_skills_')) {
      const reason = error.code.slice('managed_skills_'.length);
      return fail(reason === 'too_large' ? 'staging_busy' : reason);
    }
    throw error;
  };
  return new Proxy(staging, { get(target, property) {
    const value = Reflect.get(target, property);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => { try { const result = Reflect.apply(value, target, args); return result instanceof Promise ? result.catch(mapped) : result; } catch (error) { return mapped(error); } };
  } });
}
const noCancel = () => {};
function asyncCleanup(cancel: () => void) { return async () => cancel(); }
function cleanup(staging: ManagedPayloadStaging, owner: string, target: ManagedPartTarget, session: string, hold: string) {
  return () => staging.finish(owner, subject(target), session, hold);
}
function summary(change: ManagedMcpChange, draft: ManagedMcpDraft, builtin = false): ManagedMcpSummary {
  const checked = validatePayload('mcp', draft.content, builtin); if (!checked.ok) return fail('invalid_payload');
  return { action: change.action, name: draft.name, description: draft.description,
    serverKey: draft.content.serverKey, transport: draft.content.transport,
    payloadHash: canonicalHash(checked.payload), shared: change.action === 'update', ...(change.stage && { stageDigest: change.stage.digest }) };
}
/** This factory retains ids/digests only; no ended review request, old source or complete payload. */
function applyIntent(capture: ReturnType<typeof createManagedMcpSource>, staging: ManagedPayloadStaging, owner: string, change: ManagedMcpChange, expected: string, hold?: string) {
  return async (fence: () => void) => {
    let source: Awaited<ReturnType<typeof capture>> | undefined;
    try {
      const lease = change.stage ? staging.claim(owner, subject(change.target), change.stage.session, hold!, change.stage.digest, fence) : undefined;
      const current = () => { fence(); lease?.assertCurrent(); };
      const draft = lease && parseManagedMcpDraft(lease.bytes); current();
      source = await capture(change.target, current);
      if (source.revision !== expected) return fail('stale');
      source.validate(change.action, draft); current(); return await source.apply(change.action, draft, current);
    } finally { await source?.close(); }
  };
}
export function createAnnexManagedMcps(capture = createManagedMcpSource(), staging = new ManagedPayloadStaging()) {
  staging = mcpStaging(staging);
  const key = randomBytes(32);
  const seal = (owner: string, target: ManagedPartTarget, revision: string) => createHmac('sha256', key).update(JSON.stringify([owner, subject(target), revision])).digest('hex');
  const matches = (owner: string, target: ManagedPartTarget, revision: string, expected: string) => isRevision(revision) && timingSafeEqual(Buffer.from(revision, 'hex'), Buffer.from(seal(owner, target, expected), 'hex'));
  const adapter: HostOperationAdapter<Request, ManagedPartTarget, ManagedMcpSummary, ManagedPartResult> = {
    parse(raw) {
      const box = raw as { raw?: unknown; [ownerSlot]?: Slot } | null;
      if (!box?.[ownerSlot]?.owner || !isManagedMcpChange(box.raw)) return fail('invalid');
      return { ...structuredClone(box.raw), slot: box[ownerSlot]! };
    },
    async prepare(request, current) {
      const { slot, ...change } = request;
      const reviewed = change.stage && staging.review(slot.owner, subject(change.target), change.stage.session, change.stage.digest, current);
      const cancel = change.stage && reviewed ? cleanup(staging, slot.owner, change.target, change.stage.session, reviewed.hold) : noCancel;
      let prepared = false, source: Awaited<ReturnType<typeof capture>> | undefined;
      try {
        const draft = reviewed ? parseManagedMcpDraft(reviewed.bytes) : undefined;
        source = await capture(change.target, current);
        if (!matches(slot.owner, change.target, change.revision, source.revision)) return fail('stale');
        const checked = source.validate(change.action, draft), detail = summary(change, checked, source.part?.builtin);
        current(); source.publicationCurrent(); slot.assertion = source.publicationCurrent;
        if (change.stage && reviewed) slot.bind = operation => staging.bindOperation(slot.owner, subject(change.target), change.stage!.session, reviewed.hold, operation, current);
        slot.cancel = cancel; prepared = true;
        return { subject: structuredClone(change.target), summary: detail, close: asyncCleanup(cancel), apply: applyIntent(capture, staging, slot.owner, change, source.revision, reviewed?.hold) };
      } finally { await source?.close(); if (!prepared) cancel(); }
    },
  };
  const engine = new AnnexHostOperations(PREFIX, adapter);
  const checkedTarget = (target: ManagedPartTarget, owner: string) => { if (!owner || !isManagedPartTarget(target)) return fail('invalid'); };
  const header = (source: Awaited<ReturnType<typeof capture>>, target: ManagedPartTarget, owner: string): Omit<ManagedMcpHeader, 'payload'> => {
    const part = source.part && { id: source.part.id, name: source.part.name, description: source.part.description, revision: source.part.revision, builtin: source.part.builtin, ...(source.part.forkedFrom && { forkedFrom: source.part.forkedFrom }) };
    return { version: 1, target: structuredClone(target), revision: seal(owner, target, source.revision), part, selected: source.selected, consumers: source.consumers, templates: source.templates };
  };
  return {
    async read(target: ManagedPartTarget, owner: string, current: () => void) {
      checkedTarget(target, owner); current();
      if (!target.partId) {
        const source = await capture(target, current);
        try {
          const data: ManagedMcpHeader = { ...header(source, target, owner), payload: null };
          if (!isManagedMcpHeader(data, target)) return fail('unavailable'); current(); source.publicationCurrent();
          return { data, assertRecoveryCurrent: source.publicationCurrent };
        } finally { await source.close(); }
      }
      const read = await staging.offerRead(owner, subject(target), async () => {
        const source = await capture(target, current);
        try {
          if (!source.part) return fail('target_unavailable');
          const part = source.part;
          return { bytes: encodeManagedMcpDraft({ name: part.name, description: part.description, content: part.content }), data: header(source, target, owner), assertCurrent: source.publicationCurrent };
        } finally { await source.close(); }
      }, current);
      const data: ManagedMcpHeader = { ...read.data, payload: read.payload };
      if (!isManagedMcpHeader(data, target)) { staging.discard(owner, subject(target), read.payload.session, current); return fail('unavailable'); }
      return { data, assertRecoveryCurrent: read.assertRecoveryCurrent };
    },
    async begin(target: ManagedPartTarget, owner: string, request: { revision: string; bytes: number; digest: string }, current: () => void) {
      checkedTarget(target, owner);
      if (request.bytes > staging.limits.payloadBytes) return fail('staging_busy');
      const data = await staging.beginFrom(owner, subject(target), request.bytes, request.digest, async () => {
        const source = await capture(target, current);
        try { if (!matches(owner, target, request.revision, source.revision)) return fail('stale'); current(); source.publicationCurrent(); return source.publicationCurrent; }
        finally { await source.close(); }
      }, current);
      return { data, assertRecoveryCurrent: () => staging.assertPublicationCurrent(owner, subject(target), data.session, current) };
    },
    chunk: (target: ManagedPartTarget, owner: string, session: string, offset: number, current: () => void) => { checkedTarget(target, owner); return staging.readChunk(owner, subject(target), session, offset, current); },
    append: (target: ManagedPartTarget, owner: string, session: string, offset: number, data: string, current: () => void) => { checkedTarget(target, owner); return staging.append(owner, subject(target), session, offset, data, current); },
    seal: (target: ManagedPartTarget, owner: string, session: string, current: () => void) => { checkedTarget(target, owner); return staging.seal(owner, subject(target), session, current); },
    status: (target: ManagedPartTarget, owner: string, session: string, current: () => void) => { checkedTarget(target, owner); return staging.status(owner, subject(target), session, current); },
    discard: (target: ManagedPartTarget, owner: string, session: string, current: () => void) => { checkedTarget(target, owner); return staging.discard(owner, subject(target), session, current); },
    assertStageCurrent: (target: ManagedPartTarget, owner: string, session: string, current: () => void) => staging.assertPublicationCurrent(owner, subject(target), session, current),
    operations: {
      async admit(owner: string, raw: unknown, current: () => void) {
        const slot: Slot = { owner };
        try {
          const data = await engine.admit(owner, { raw, [ownerSlot]: slot }, current);
          if (!slot.assertion) return fail('authorization_revoked'); current(); slot.assertion(); slot.bind?.(data.operation);
          return { data, assertRecoveryCurrent: slot.assertion };
        } catch (error) { slot.cancel?.(); throw error; }
      },
      submit: (owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void) => engine.submit(owner, raw, current, track),
      status: (owner: string, operation: string, current: () => void) => engine.status(owner, operation, current),
      close: () => { engine.close(); staging.close(); },
    },
  };
}
