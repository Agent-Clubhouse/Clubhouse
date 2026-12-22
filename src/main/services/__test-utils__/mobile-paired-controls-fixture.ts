/** Native leaves for the canonical mobile producer. Real router and review engines own the wire protocol. */
import type { createAnnexAgentPermissions } from '../annex-agent-permissions-host';
import type { createAnnexManagedSetup } from '../annex-managed-setup-host';
import type { createAnnexManagedParts } from '../annex-managed-parts-host';
import type { createAnnexManagedTemplates } from '../annex-managed-templates-host';
import type { ManagedPartTarget, ManagedPartAction, ManagedPartChange } from '../../../shared/remote-managed-parts';
import { normalizedManagedSetup, type ManagedSetupSelection } from '../../../shared/remote-managed-setup';
import type { TemplateTarget, TemplateChange } from '../../../shared/remote-managed-templates';
import type { ManagedSkillDraft } from '../../../shared/remote-managed-payloads';
import type { createAnnexManagedSkills } from '../annex-managed-payload-host';

export const controlsRevision = 'a'.repeat(64);
export const controlsTarget = { projectId: 'proj_app', agentId: 'durable_sleepy' };
export const controlsSetup = { blocks: ['block_example'], skills: [] as never[], mcps: [] as never[] };
export const controlsDraft = { name: 'Example instructions', description: 'Human-owned instructions', content: 'Keep the task scoped.' };
export const controlsSkill = { name: 'Example skill', description: 'Human-owned skill', content: { skillName: 'example-skill', files: [{ path: 'SKILL.md', content: '# Example\nFollow the task.' }] } };
export const controlsTemplate = { name: 'Example template', description: 'Human-owned setup', setup: controlsSetup, settings: {} };
const partResult = { partId: 'part_example', complete: true, catalog: 'committed', metadata: 'saved', selection: 'observed' } as const;
// These captures substitute native stores only. The production adapters still seal,
// validate, prepare and retain each intent, and the router owns private publication.
export function permissionControlsFixture(factory: typeof createAnnexAgentPermissions) {
  const capture = async (_path: string, _agent: string, current: () => void) => {
    current(); return { projectId: controlsTarget.projectId, revision: 'fixture-source', content: '{}', provider: 'claude-code',
      relative: '.claude/settings.local.json', scope: 'agent-worktree', missing: false, editable: true,
      current: () => {}, publicationCurrent: () => {}, close: async () => {}, validate: (_content: string) => {},
      replace: async (_content: string, fence: () => void) => { fence(); return { applied: true, result: { saved: true } }; } };
  };
  return factory({ projects: async () => ({ readable: true, projects: [{ id: controlsTarget.projectId, path: '/fixture/app' }] }), capture } as unknown as Parameters<typeof factory>[0]);
}
export function setupControlsFixture(factory: typeof createAnnexManagedSetup) {
  const capture = async (_target: unknown, current: () => void) => {
    current(); return { revision: 'fixture-source', setup: controlsSetup, parts: [] as never[],
      validate: async (setup: ManagedSetupSelection) => normalizedManagedSetup(setup), publicationCurrent: () => {}, close: async () => {},
      apply: async (_setup: ManagedSetupSelection, fence: () => void) => { fence(); return { applied: true, result: { saved: true, persistence: 'observed' } }; } };
  };
  return factory(capture as unknown as NonNullable<Parameters<typeof factory>[0]>);
}
export function blockControlsFixture(factory: typeof createAnnexManagedParts) {
  const capture = async (target: ManagedPartTarget, current: () => void) => {
    current(); return { revision: 'fixture-source', part: target.partId ? { ...controlsDraft, id: target.partId, revision: 1, builtin: false } : null,
      selected: !!target.partId, consumers: [] as never[], templates: [] as never[], validate: (change: ManagedPartChange) => change.draft ?? controlsDraft,
      publicationCurrent: () => {}, close: async () => {},
      apply: async (_change: ManagedPartChange, fence: () => void) => { fence(); return { applied: true, result: partResult }; } };
  };
  return factory(capture as unknown as NonNullable<Parameters<typeof factory>[0]>);
}
export function templateControlsFixture(factory: typeof createAnnexManagedTemplates) {
  const capture = async (target: TemplateTarget, current: () => void) => {
    current(); return { revision: 'fixture-source', template: target.templateId ? { ...controlsTemplate, id: target.templateId, builtin: false } : null,
      templateRevision: target.templateId ? controlsRevision : null, templates: [] as never[], parts: [] as never[], consumers: [] as never[],
      plan: async (change: TemplateChange) => ({ action: change.action, draft: change.draft, consumers: [] as never[], changes: ['setup'], requiredAccess: [] as never[] }),
      publicationCurrent: () => {}, close: async () => {}, apply: async (_change: TemplateChange, fence: () => void) => {
        fence(); return { applied: true, result: { templateId: 'template_example', templateRevision: controlsRevision, template: 'saved', complete: true, consumers: [] as never[] } };
      } };
  };
  return factory(capture as unknown as NonNullable<Parameters<typeof factory>[0]>);
}

export function skillControlsFixture(factory: typeof createAnnexManagedSkills) {
  const capture = async (target: ManagedPartTarget, current: () => void) => {
    current();
    return { revision: 'fixture-source', part: target.partId ? { ...controlsSkill, id: target.partId, revision: 1, builtin: false } : null as null,
      consumers: [] as never[], templates: [] as never[], selected: !!target.partId, validate: (_action: ManagedPartAction, draft?: ManagedSkillDraft) => draft ?? controlsSkill,
      publicationCurrent: () => {}, close: async () => {}, apply: async (_action: ManagedPartAction, _draft: ManagedSkillDraft, fence: () => void) => { fence(); return { applied: true, result: partResult }; } };
  };
  return factory(capture as unknown as NonNullable<Parameters<typeof createAnnexManagedSkills>[0]>);
}
