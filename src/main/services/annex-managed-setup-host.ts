/** The managed setup of one agent, changed from another computer. */
import { HostOperationError } from './annex-host-operations';
import { reviewedSource } from './annex-reviewed-changes';
import { createManagedSetupTarget } from './managed-setup-target';
import { isManagedSetupChange, isManagedSetupTarget, isManagedSetupView, MANAGED_SETUP_PREFIX as PREFIX, MANAGED_SETUP_LIMITS,
  type ManagedSetupChange, type ManagedSetupTarget, type ManagedSetupSummary, type ManagedSetupResult, type ManagedSetupView } from '../../shared/remote-managed-setup';

const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
type Capture = ReturnType<typeof createManagedSetupTarget>;

export function createAnnexManagedSetup(capture: Capture = createManagedSetupTarget()) {
  const { read, operations } = reviewedSource<ManagedSetupTarget, ManagedSetupChange, ManagedSetupView, ManagedSetupSummary, ManagedSetupResult, Awaited<ReturnType<Capture>>, ManagedSetupChange['setup']>({
    prefix: PREFIX, capture,
    view(source, head) {
      const data: ManagedSetupView = { ...head, setup: source.setup, parts: source.parts };
      if (!isManagedSetupView(data, head.target) || Buffer.byteLength(JSON.stringify(data)) > MANAGED_SETUP_LIMITS.encodedBytes) return fail('unavailable');
      return data;
    },
    parse: raw => isManagedSetupChange(raw) ? structuredClone(raw) : fail('invalid'),
    async review(source, change) {
      const setup = await source.validate(change.setup), chosen = [...setup.blocks, ...setup.skills, ...setup.mcps];
      return { summary: { setup, parts: source.parts.filter(part => chosen.includes(part.id)) }, kept: setup };
    },
    async apply(source, setup, fence) { const clean = await source.validate(setup); fence(); return source.apply(clean, fence); },
  });
  return { operations, read: async (target: ManagedSetupTarget, owner: string, current: () => void) => owner && isManagedSetupTarget(target) ? read(target, owner, current) : fail('invalid') };
}
