/**
 * Retired built-ins for tests of D99 adoption (`adoptRetiredBuiltins`). No
 * retired built-in ships now (#3958, D257, D258), but a later sync can retire
 * more, so the tests add a block, a skill and a template of their own:
 *
 *   vi.mock('./builtins', async (importOriginal) =>
 *     (await import('<path>/test/retired-builtins-fixture')).withRetiredBuiltins(await importOriginal()));
 */
import type * as Builtins from '../src/main/services/managed-agents/builtins';

export const RETIRED_BLOCK_ID = 'builtin-block-test-retired-reviewer';
export const RETIRED_SKILL_ID = 'builtin-skill-test-retired-post-result';
export const RETIRED_TEMPLATE_ID = 'builtin-template-test-old-reviews';

export const RETIRED_BLOCK_NAME = 'Code reviewer';
export const RETIRED_SKILL_NAME = 'Post result';
export const RETIRED_TEMPLATE_NAME = 'Old Reviews';

/** The builtins module with one retired block, skill and template added. */
export function withRetiredBuiltins(actual: typeof Builtins): typeof Builtins {
  const B = actual.BUILTIN_BLOCK_IDS;
  return {
    ...actual,
    builtinParts: () => [
      ...actual.builtinParts(),
      {
        id: RETIRED_BLOCK_ID, kind: 'block', name: RETIRED_BLOCK_NAME, description: 'Adversarial review of changes.', retired: true,
        payload: { content: '# Code reviewer\n\nReview the change adversarially and report what is wrong.' },
      },
      {
        id: RETIRED_SKILL_ID, kind: 'skill', name: RETIRED_SKILL_NAME, description: 'Delivers a finished result to the right place.', retired: true,
        payload: { skillName: 'post-result', files: [{ path: 'SKILL.md', content: '---\nname: post-result\ndescription: Delivers a finished result to the right place.\n---\n\nPost the result where it belongs.\n' }] },
      },
    ],
    builtinTemplates: () => [
      ...actual.builtinTemplates(),
      {
        id: RETIRED_TEMPLATE_ID, name: RETIRED_TEMPLATE_NAME, description: 'Replaced by Quality Assurance.', builtin: true, retired: true,
        setup: { blocks: [B.identity, B.basics, RETIRED_BLOCK_ID], skills: [], mcps: ['builtin-mcp-clubhouse'] },
        settings: { orchestration: { orchestrate: true, autoHelpers: true } },
      },
    ],
  };
}
