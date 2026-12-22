/** Managed instruction blocks, changed from another computer. */
import { HostOperationError } from './annex-host-operations';
import { reviewedSource } from './annex-reviewed-changes';
import { createManagedPartSource } from './managed-part-source';
import { isManagedPartChange, isManagedPartTarget, isManagedPartView, MANAGED_PARTS_PREFIX as PREFIX, MANAGED_PARTS_LIMITS,
  type ManagedPartChange, type ManagedPartTarget, type ManagedPartSummary, type ManagedPartResult, type ManagedPartView } from '../../shared/remote-managed-parts';

const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
type Capture = ReturnType<typeof createManagedPartSource>;

export function createAnnexManagedParts(capture: Capture = createManagedPartSource()) {
  const { read, operations } = reviewedSource<ManagedPartTarget, ManagedPartChange, ManagedPartView, ManagedPartSummary, ManagedPartResult, Awaited<ReturnType<Capture>>, ManagedPartChange>({
    prefix: PREFIX, capture,
    view(source, head) {
      const data: ManagedPartView = { ...head, part: source.part, selected: source.selected, consumers: source.consumers, templates: source.templates };
      if (!isManagedPartView(data, head.target) || Buffer.byteLength(JSON.stringify(data)) > MANAGED_PARTS_LIMITS.encodedBytes) return fail('unavailable');
      return data;
    },
    parse: raw => isManagedPartChange(raw) ? structuredClone(raw) : fail('invalid'),
    review: (source, change) => ({ summary: { action: change.action, draft: source.validate(change), shared: change.action === 'update' }, kept: change }),
    apply(source, change, fence) { source.validate(change); fence(); return source.apply(change, fence); },
  });
  return { operations, read: async (target: ManagedPartTarget, owner: string, current: () => void) => owner && isManagedPartTarget(target) ? read(target, owner, current) : fail('invalid') };
}
