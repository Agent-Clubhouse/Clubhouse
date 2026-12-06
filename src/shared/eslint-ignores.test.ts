/* TODO(TC-CRIT-03): structural readFileSync tests pending behavioral conversion */
/**
 * Validates that eslint.config.mjs ignores generated output directories,
 * including those inside agent worktrees (.clubhouse/agents/**).
 *
 * Regression test for GitHub Issue #656 — lint baseline was too noisy because
 * agent worktree .webpack output (~214k issues) was not excluded.
 */
import { describe, it, expect } from 'vitest';
import { ESLint } from 'eslint';
import * as fs from 'fs';
import * as path from 'path';
import config from '../../eslint.config.mjs';

const root = path.resolve(__dirname, '../..');
const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });

describe('eslint ignores configuration', () => {
  const ignores = config[0].ignores;

  it('puts the standalone global ignore object before scoped rule ignores', () => {
    expect(Object.keys(config[0])).toEqual(['ignores']);
  });

  it('excludes root-level generated directories', () => {
    expect(ignores).toContain('.webpack/**');
    expect(ignores).toContain('out/**');
    expect(ignores).toContain('dist/**');
    expect(ignores).toContain('node_modules/**');
  });

  it('excludes agent worktree generated directories', () => {
    expect(ignores).toContain('.clubhouse/agents/**/.webpack/**');
    expect(ignores).toContain('.clubhouse/agents/**/out/**');
    expect(ignores).toContain('.clubhouse/agents/**/dist/**');
    expect(ignores).toContain('.clubhouse/agents/**/node_modules/**');
  });

  it.each([
    'src/main/orchestrators/adapters/codex-protocol/generated-meta.ts',
    'src/main/services/managed-agents/builtin-text/index.ts',
    'src/shared/goobers-api-types.ts',
  ])('ignores the existing generated target %s through ESLint itself', async file => {
    expect(fs.existsSync(path.join(root, file))).toBe(true);
    expect(ignores).toContain(file);
    expect(await eslint.isPathIgnored(path.join(root, file))).toBe(true);
  });

  it('continues to lint ordinary source files', async () => {
    expect(await eslint.isPathIgnored(path.join(root, 'src/shared/types.ts'))).toBe(false);
  });
});

describe('eslint comment guard configuration', () => {
  async function messages(code: string, filePath: string, rule: string) {
    const [result] = await eslint.lintText(code, { filePath: path.join(root, filePath) });
    expect(result.fatalErrorCount).toBe(0);
    return result.messages.filter(message => message.ruleId === rule);
  }

  it.each(['ts-ignore', 'ts-nocheck'])('refuses @%s even with an explanation', async directive => {
    const found = await messages(`// @${directive} -- this is an explained bypass\nexport const value = 1;`, 'src/shared/comment-guard-probe.ts', '@typescript-eslint/ban-ts-comment');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe(2);
  });

  it.each(['', ' short'])('refuses an unexplained or short ts-expect-error: %j', async reason => {
    expect(await messages(`// @ts-expect-error${reason}\nexport const value = 1;`, 'src/shared/comment-guard-probe.test.ts', '@typescript-eslint/ban-ts-comment')).toHaveLength(1);
  });

  it('permits a described ts-expect-error without weakening its ten-character requirement', async () => {
    expect(await messages('// @ts-expect-error -- deliberately invalid contract for this test\nexport const value = 1;', 'src/shared/comment-guard-probe.test.ts', '@typescript-eslint/ban-ts-comment')).toEqual([]);
  });

  it.each(['TODO', 'FIXME', 'HACK', 'XXX'])('rejects a leading %s production comment', async term => {
    const found = await messages(`// ${term}: unfinished production behavior\nexport const value = 1;`, 'src/shared/comment-guard-probe.ts', 'no-warning-comments');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe(2);
  });

  it.each(['test.ts', 'test.tsx', 'spec.ts', 'spec.tsx', 'qa.ts'])('allows tracked test TODOs in %s', async suffix => {
    expect(await messages('// TODO(TC-CRIT-03): behavioral conversion\nexport const value = 1;', `src/shared/comment-guard-probe.${suffix}`, 'no-warning-comments')).toEqual([]);
  });

  it('allows explanatory prose that mentions a warning word away from the comment start', async () => {
    expect(await messages('// This preserves a workaround without introducing a TODO.\nexport const value = 1;', 'src/shared/comment-guard-probe.ts', 'no-warning-comments')).toEqual([]);
  });
});

describe('unused eslint disable directives', () => {
  async function lint(code: string) {
    const [result] = await eslint.lintText(code, {
      filePath: path.join(root, 'src/shared/unused-disable-probe.test.ts'),
    });
    expect(result.fatalErrorCount).toBe(0);
    return result;
  }

  it('reports a planted unused directive as an error through the actual config', async () => {
    const result = await lint('// eslint-disable-next-line no-unused-vars -- planted stale directive\nexport const value = 1;');
    expect(result.messages).toEqual([
      expect.objectContaining({ ruleId: null, severity: 2, message: expect.stringContaining('Unused eslint-disable directive') }),
    ]);
    expect(result.errorCount).toBe(1);
  });

  it('preserves a necessary directive and its explanation', async () => {
    const result = await lint('// eslint-disable-next-line @typescript-eslint/no-unused-vars -- deliberately unused fixture value\nconst unused = 1;\nexport {};');
    expect(result.messages).toEqual([]);
    expect(result.suppressedMessages).toEqual([
      expect.objectContaining({
        ruleId: '@typescript-eslint/no-unused-vars',
        suppressions: [{ kind: 'directive', justification: 'deliberately unused fixture value' }],
      }),
    ]);
  });

  it('reports only the unused rule in a mixed directive', async () => {
    const result = await lint('// eslint-disable-next-line @typescript-eslint/no-unused-vars, no-control-regex -- mixed fixture\nconst unused = 1;\nexport {};');
    expect(result.messages).toEqual([
      expect.objectContaining({ ruleId: null, severity: 2, message: expect.stringContaining("no problems were reported from 'no-control-regex'") }),
    ]);
    expect(result.suppressedMessages.map(message => message.ruleId)).toEqual(['@typescript-eslint/no-unused-vars']);
  });
});
