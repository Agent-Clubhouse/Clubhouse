/** Managed setup over the existing review/single-submit/GET-only outcome engine. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';
import { createManagedSetupTarget } from './managed-setup-target';
import { isManagedSetupChange, isManagedSetupTarget, isManagedSetupView, MANAGED_SETUP_PREFIX as PREFIX, MANAGED_SETUP_LIMITS,
  type ManagedSetupChange, type ManagedSetupTarget, type ManagedSetupSummary, type ManagedSetupResult, type ManagedSetupView } from '../../shared/remote-managed-setup';
const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const ownerSlot = Symbol('managed-setup-owner');
interface Slot { owner: string; assertion?: () => void }
interface Request extends ManagedSetupChange { slot: Slot }
/** Retained intent contains no ended review request, publication assertion or owner slot. */
function setupApply(capture: ReturnType<typeof createManagedSetupTarget>, target: ManagedSetupTarget, setup: ManagedSetupChange['setup'], expected: string) {
  return async (fence: () => void) => {
    const latest = await capture(target, fence);
    try {
      if (latest.revision !== expected) return fail('stale');
      const clean = await latest.validate(setup); fence();
      return await latest.apply(clean, fence);
    } finally { await latest.close(); }
  };
}
export function createAnnexManagedSetup(capture = createManagedSetupTarget()) {
  const key = randomBytes(32);
  const seal = (owner: string, revision: string) => createHmac('sha256', key).update(JSON.stringify([owner, revision])).digest('hex');
  const adapter: HostOperationAdapter<Request, ManagedSetupTarget, ManagedSetupSummary, ManagedSetupResult> = {
    parse(raw) {
      const box = raw as { raw?: unknown; [ownerSlot]?: Slot } | null;
      if (!box?.[ownerSlot]?.owner || !isManagedSetupChange(box.raw)) return fail('invalid');
      return { ...structuredClone(box.raw), slot: box[ownerSlot]! };
    },
    async prepare(request, current) {
      const source = await capture(request.target, current);
      try {
        if (!timingSafeEqual(Buffer.from(request.revision, 'hex'), Buffer.from(seal(request.slot.owner, source.revision), 'hex'))) return fail('stale');
        const setup = await source.validate(request.setup);
        current(); source.publicationCurrent(); request.slot.assertion = source.publicationCurrent;
        const target = structuredClone(request.target), expected = source.revision;
        return { subject: target, summary: { setup, parts: source.parts.filter(p => [...setup.blocks, ...setup.skills, ...setup.mcps].includes(p.id)) },
          close: async () => undefined,
          apply: setupApply(capture, target, structuredClone(setup), expected),
        };
      } finally { await source.close(); }
    },
  };
  const engine = new AnnexHostOperations(PREFIX, adapter);
  return {
    async read(target: ManagedSetupTarget, owner: string, current: () => void) {
      if (!owner || !isManagedSetupTarget(target)) return fail('invalid');
      const source = await capture(target, current);
      try {
        const data: ManagedSetupView = { version: 1, target: structuredClone(target), revision: seal(owner, source.revision), setup: source.setup, parts: source.parts };
        if (!isManagedSetupView(data, target) || Buffer.byteLength(JSON.stringify(data)) > MANAGED_SETUP_LIMITS.encodedBytes) return fail('unavailable');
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
