import { describe, expect, it } from 'vitest';
import { ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES } from '../../../shared/providers/antigravity';
import { composeInstructions } from '../asset-catalog/composer';
import { BUILTIN_TEXT } from './builtin-text/index';
import { BUILTIN_BLOCK_IDS, builtinParts, builtinTemplates } from './builtins';

/** Per-block UTF-8 byte caps for built-in instruction blocks (#5894). */
const PER_BLOCK_CAPS_BYTES: Record<string, number> = {
  'clubhouse-basics.md': 4_600,
  'orchestrator.md': 4_600,
  'group-project-admin.md': 1_600,
  'group-project-lead.md': 1_500,
  'quality-assurance.md': 1_500,
  'helper.md': 1_400,
  'product-owner.md': 1_400,
  'group-projects.md': 1_200,
  'researcher.md': 1_200,
  'merging.md': 900,
  'developer.md': 900,
  'pull-requests.md': 900,
  'identity.md': 400,
  'identity-helper.md': 250,
};

const DEFAULT_BLOCK_CAP_BYTES = 2_500;
const TOTAL_BUILTIN_BLOCKS_CAP_BYTES = 20_500;
const STANDARD_ORCHESTRATOR_COMPOSED_CAP_BYTES = 10_500;
const OFFERED_TEMPLATE_COMPOSED_CAP_BYTES = 10_000;

const utf8Bytes = (text: string): number => Buffer.byteLength(text.replace(/\r\n/g, '\n'), 'utf8');

function blockContentById(): Map<string, string> {
  const byId = new Map<string, string>();
  for (const part of builtinParts()) {
    if (part.kind === 'block' && 'content' in part.payload) {
      byId.set(part.id, part.payload.content);
    }
  }
  return byId;
}

function composedByteSize(ids: readonly string[], byId: Map<string, string>): number {
  const blocks = ids.map((id) => {
    const content = byId.get(id);
    if (content === undefined) throw new Error(`Missing built-in block ${id}`);
    return { content };
  });
  const composed = composeInstructions(blocks);
  expect(composed.ok).toBe(true);
  if (composed.ok === false) throw new Error(`Failed to compose built-in blocks: ${composed.code}`);
  return composed.bytes;
}

describe('built-in instruction size budgets and anti-duplication (#5894)', () => {
  it('keeps every built-in instruction block within its per-block UTF-8 byte cap', () => {
    const entries = Object.entries(BUILTIN_TEXT);
    expect(entries.length).toBeGreaterThan(0);

    for (const file of Object.keys(PER_BLOCK_CAPS_BYTES)) {
      expect(typeof BUILTIN_TEXT[file], `stale cap entry ${file}`).toBe('string');
    }

    for (const [file, text] of entries) {
      const cap = PER_BLOCK_CAPS_BYTES[file] ?? DEFAULT_BLOCK_CAP_BYTES;
      const bytes = utf8Bytes(text);
      expect(bytes, `${file} (${bytes} B > ${cap} B)`).toBeLessThanOrEqual(cap);
    }
  });

  it('keeps all built-in instruction blocks combined within the total UTF-8 byte cap', () => {
    const total = Object.values(BUILTIN_TEXT).reduce((sum, text) => sum + utf8Bytes(text), 0);
    expect(total, `all built-in blocks total ${total} B > ${TOTAL_BUILTIN_BLOCKS_CAP_BYTES} B`).toBeLessThanOrEqual(TOTAL_BUILTIN_BLOCKS_CAP_BYTES);
  });

  it('keeps the standard Orchestrator (+ Merging) composed setup within budget and well under the Antigravity per-file limit', () => {
    const byId = blockContentById();
    const bytes = composedByteSize([
      BUILTIN_BLOCK_IDS.identity,
      BUILTIN_BLOCK_IDS.basics,
      BUILTIN_BLOCK_IDS.orchestrator,
      BUILTIN_BLOCK_IDS.merging,
    ], byId);
    expect(bytes, `standard Orchestrator composed ${bytes} B > ${STANDARD_ORCHESTRATOR_COMPOSED_CAP_BYTES} B`).toBeLessThanOrEqual(STANDARD_ORCHESTRATOR_COMPOSED_CAP_BYTES);
    expect(bytes).toBeLessThan(ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES);
  });

  it('keeps every offered built-in template within the composed UTF-8 byte cap', () => {
    const byId = blockContentById();
    const offered = builtinTemplates().filter((t) => !t.retired);
    expect(offered.length).toBeGreaterThan(0);

    for (const template of offered) {
      const bytes = composedByteSize(template.setup.blocks, byId);
      expect(bytes, `${template.id} composed ${bytes} B > ${OFFERED_TEMPLATE_COMPOSED_CAP_BYTES} B`).toBeLessThanOrEqual(OFFERED_TEMPLATE_COMPOSED_CAP_BYTES);
      expect(bytes, `${template.id} exceeds Antigravity limit`).toBeLessThan(ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES);
    }
  });

  it('keeps the canonical landing and Merging policy in Clubhouse basics without duplicating it verbatim in Orchestrator or Helper', () => {
    const basics = BUILTIN_TEXT['clubhouse-basics.md'];
    const orchestrator = BUILTIN_TEXT['orchestrator.md'];
    const helper = BUILTIN_TEXT['helper.md'];

    expect(basics).toContain('Landing, pushes to protected/default branches, releases, and deletions require existing authorization');
    expect(basics).toContain('An attached Merging part authorizes landing your own PRs and deleting their merged remote branches');

    const duplicatedPhrases = [
      'Landing, pushes to protected',
      'require existing authorization from',
      'An attached Merging part',
      'deleting their merged remote branches',
    ];
    for (const [file, text] of [['orchestrator.md', orchestrator], ['helper.md', helper]] as const) {
      expect(text, `${file} should defer to Clubhouse basics`).toContain('landing/Merging rules in Clubhouse basics apply');
      for (const phrase of duplicatedPhrases) {
        expect(text, `${file} repeats landing/Merging policy phrase "${phrase}"`).not.toContain(phrase);
      }
    }
  });
});
