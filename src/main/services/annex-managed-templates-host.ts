/** App-level human template operations. No agent MCP registration and no agent-addressed route. */
import type { AccessLevel } from '../../shared/agent-access';
import { HostOperationError } from './annex-host-operations';
import { reviewedSource } from './annex-reviewed-changes';
import { ManagedError } from './managed-agents/service';
import { createManagedTemplateSource } from './managed-template-source';
import { MANAGED_TEMPLATES_PREFIX as PREFIX, isTemplateChange, isTemplateTarget, isTemplateView, templateFits, type TemplateChange, type TemplateTarget, type TemplateSummary, type TemplateResult, type TemplateView } from '../../shared/remote-managed-templates';

const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
type Capture = ReturnType<typeof createManagedTemplateSource>;
type Source = Awaited<ReturnType<Capture>>;

async function plan(source: Source, change: TemplateChange, authority: (level: AccessLevel) => void): Promise<TemplateSummary> {
  try { return await source.plan(change, authority); }
  catch (error) { if (error instanceof ManagedError) return fail(error.code === 'name_taken' ? 'name_taken' : 'invalid'); throw error; }
}

export function createAnnexManagedTemplates(capture: Capture = createManagedTemplateSource()) {
  const { read, operations } = reviewedSource<TemplateTarget, TemplateChange, TemplateView, TemplateSummary, TemplateResult, Source, TemplateChange>({
    prefix: PREFIX, capture,
    view(source, head) {
      const data: TemplateView = { ...head, template: source.template, templateRevision: source.templateRevision, templates: source.templates, parts: source.parts, consumers: source.consumers };
      return isTemplateView(data, head.target) ? data : fail('unavailable');
    },
    parse: raw => isTemplateChange(raw) ? structuredClone(raw) : fail('invalid'),
    async review(source, change, current) {
      const summary = await plan(source, change, () => current());
      if (!templateFits({ operation: '0'.repeat(36), admission: '0'.repeat(64), summary })) return fail('too_large');
      return { summary, kept: change };
    },
    async apply(source, change, fence) {
      // The host route's original paired-human authority is the same full management authority as local Settings.
      // Recheck it for every resulting consumer requirement; no renderer supplies a ceiling or approval.
      const authority = (_required: AccessLevel) => fence();
      await plan(source, change, authority); fence();
      return source.apply(change, fence, authority);
    },
  });
  return { operations, read: async (target: TemplateTarget, owner: string, current: () => void) => owner && isTemplateTarget(target) ? read(target, owner, current) : fail('invalid') };
}
