/** App-level human template operations. No agent MCP registration and no agent-addressed route. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';
import { ManagedError } from './managed-agents/service';
import { createManagedTemplateSource } from './managed-template-source';
import { MANAGED_TEMPLATES_PREFIX as PREFIX, isTemplateChange, isTemplateTarget, isTemplateView, templateFits, type TemplateChange, type TemplateTarget, type TemplateSummary, type TemplateResult, type TemplateView } from '../../shared/remote-managed-templates';
const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const ownerSlot = Symbol('human-template-owner');
interface Slot { owner: string; assertion?: () => void }
interface Request extends TemplateChange { slot: Slot }
const noLease = async () => {};
const validatePlan = async (source: Awaited<ReturnType<ReturnType<typeof createManagedTemplateSource>>>, change: TemplateChange, authority: (level: import('../../shared/agent-access').AccessLevel) => void) => {
  try { return await source.plan(change, authority); }
  catch (error) { if (error instanceof ManagedError) return fail(error.code === 'name_taken' ? 'name_taken' : 'invalid'); throw error; }
};
function applyIntent(capture: ReturnType<typeof createManagedTemplateSource>, change: TemplateChange, revision: string) {
  return async (current: () => void) => {
    const source = await capture(change.target, current);
    try {
      if (source.revision !== revision) return fail('stale');
      // The host route's original paired-human authority is the same full management authority as local Settings.
      // Recheck it for every resulting consumer requirement; no renderer supplies a ceiling or approval.
      const authority = (_required: import('../../shared/agent-access').AccessLevel) => current();
      await validatePlan(source, change, authority); current();
      return await source.apply(change, current, authority);
    } finally { await source.close(); }
  };
}
export function createAnnexManagedTemplates(capture = createManagedTemplateSource()) {
  const secret = randomBytes(32), seal = (owner: string, target: TemplateTarget, revision: string) => createHmac('sha256', secret).update(JSON.stringify([owner, target.templateId ?? null, revision])).digest('hex');
  const adapter: HostOperationAdapter<Request, TemplateTarget, TemplateSummary, TemplateResult> = {
    parse(raw) {
      const box = raw as { raw?: unknown; [ownerSlot]?: Slot } | null;
      if (!box?.[ownerSlot]?.owner || !isTemplateChange(box.raw)) return fail('invalid');
      return { ...structuredClone(box.raw), slot: box[ownerSlot]! };
    },
    async prepare(request, current) {
      const source = await capture(request.target, current);
      try {
        if (!timingSafeEqual(Buffer.from(request.revision, 'hex'), Buffer.from(seal(request.slot.owner, request.target, source.revision), 'hex'))) return fail('stale');
        const summary = await validatePlan(source, request, () => current());
        if (!templateFits({ operation: '0'.repeat(36), admission: '0'.repeat(64), summary })) return fail('too_large');
        current(); source.publicationCurrent(); request.slot.assertion = source.publicationCurrent;
        const change: TemplateChange = { target: structuredClone(request.target), revision: request.revision, action: request.action, draft: structuredClone(request.draft), ...(request.consumers && { consumers: structuredClone(request.consumers) }), ...(request.connectionReadVersion === 1 && { connectionReadVersion: 1 }) };
        return { subject: change.target, summary, close: noLease, apply: applyIntent(capture, change, source.revision) };
      } finally { await source.close(); }
    },
  };
  const engine = new AnnexHostOperations(PREFIX, adapter);
  return {
    async read(target: TemplateTarget, owner: string, current: () => void) {
      if (!owner || !isTemplateTarget(target)) return fail('invalid');
      const source = await capture(target, current);
      try {
        const data: TemplateView = { version: 1, target: structuredClone(target), revision: seal(owner, target, source.revision), template: source.template, templateRevision: source.templateRevision, templates: source.templates, parts: source.parts, consumers: source.consumers };
        if (!isTemplateView(data, target)) return fail('unavailable');
        current(); source.publicationCurrent(); return { data, assertRecoveryCurrent: source.publicationCurrent };
      } finally { await source.close(); }
    },
    operations: {
      async admit(owner: string, raw: unknown, current: () => void) {
        const slot: Slot = { owner }, data = await engine.admit(owner, { raw, [ownerSlot]: slot }, current);
        if (!slot.assertion) return fail('authorization_revoked'); current(); slot.assertion(); return { data, assertRecoveryCurrent: slot.assertion };
      },
      submit: (owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void) => engine.submit(owner, raw, current, track),
      status: (owner: string, operation: string, current: () => void) => engine.status(owner, operation, current), close: () => engine.close(),
    },
  };
}
