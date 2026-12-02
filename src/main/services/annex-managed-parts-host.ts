/** Managed instruction blocks over the existing review/single-submit/GET-only outcome engine. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';
import { createManagedPartSource } from './managed-part-source';
import { isManagedPartChange, isManagedPartTarget, isManagedPartView, MANAGED_PARTS_PREFIX as PREFIX, MANAGED_PARTS_LIMITS,
  type ManagedPartChange, type ManagedPartTarget, type ManagedPartSummary, type ManagedPartResult, type ManagedPartView } from '../../shared/remote-managed-parts';
const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const ownerSlot = Symbol('managed-parts-owner');
interface Slot { owner: string; assertion?: () => void }
interface Request extends ManagedPartChange { slot: Slot }
/** Retained intent contains no ended review request, publication assertion or owner slot. */
function partApply(capture: ReturnType<typeof createManagedPartSource>, target: ManagedPartTarget, change: ManagedPartChange, expected: string) {
  return async (fence: () => void) => {
    const latest = await capture(target, fence);
    try {
      if (latest.revision !== expected) return fail('stale');
      latest.validate(change); fence();
      return await latest.apply(change, fence);
    } finally { await latest.close(); }
  };
}
export function createAnnexManagedParts(capture = createManagedPartSource()) {
  const key = randomBytes(32);
  const seal = (owner: string, target: ManagedPartTarget, revision: string) => createHmac('sha256', key).update(JSON.stringify([owner, target.projectId, target.agentId, target.partId ?? null, revision])).digest('hex');
  const adapter: HostOperationAdapter<Request, ManagedPartTarget, ManagedPartSummary, ManagedPartResult> = {
    parse(raw) {
      const box = raw as { raw?: unknown; [ownerSlot]?: Slot } | null;
      if (!box?.[ownerSlot]?.owner || !isManagedPartChange(box.raw)) return fail('invalid');
      return { ...structuredClone(box.raw), slot: box[ownerSlot]! };
    },
    async prepare(request, current) {
      const source = await capture(request.target, current);
      try {
        if (!timingSafeEqual(Buffer.from(request.revision, 'hex'), Buffer.from(seal(request.slot.owner, request.target, source.revision), 'hex'))) return fail('stale');
        const draft = source.validate(request);
        current(); source.publicationCurrent(); request.slot.assertion = source.publicationCurrent;
        const target = structuredClone(request.target), expected = source.revision;
        return { subject: target, summary: { action: request.action, draft, shared: request.action === 'update' },
          close: async () => undefined,
          apply: partApply(capture, target, { target, revision: request.revision, action: request.action, ...(request.draft && { draft: structuredClone(request.draft) }) }, expected),
        };
      } finally { await source.close(); }
    },
  };
  const engine = new AnnexHostOperations(PREFIX, adapter);
  return {
    async read(target: ManagedPartTarget, owner: string, current: () => void) {
      if (!owner || !isManagedPartTarget(target)) return fail('invalid');
      const source = await capture(target, current);
      try {
        const data: ManagedPartView = { version: 1, target: structuredClone(target), revision: seal(owner, target, source.revision), part: source.part, selected: source.selected, consumers: source.consumers, templates: source.templates };
        if (!isManagedPartView(data, target) || Buffer.byteLength(JSON.stringify(data)) > MANAGED_PARTS_LIMITS.encodedBytes) return fail('unavailable');
        current(); source.publicationCurrent(); return { data, assertRecoveryCurrent: source.publicationCurrent };
      } finally { await source.close(); }
    },
    operations: {
      async admit(owner: string, raw: unknown, current: () => void) {
        const slot: Slot = { owner };
        const data = await engine.admit(owner, { raw, [ownerSlot]: slot }, current);
        if (!slot.assertion) return fail('authorization_revoked');
        current(); slot.assertion(); return { data, assertRecoveryCurrent: slot.assertion };
      },
      submit: (owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void) => engine.submit(owner, raw, current, track),
      status: (owner: string, operation: string, current: () => void) => engine.status(owner, operation, current),
      close: () => engine.close(),
    },
  };
}
