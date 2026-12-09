import * as path from 'node:path';
import { ESLint, Linter } from 'eslint';
import { describe, expect, it } from 'vitest';
import { requireDisableDescription } from '../../eslint-rules/require-disable-description.mjs';
import { assertCompletedDisableAudit, createAuditReport, listAuditFiles, verifyDisableDescriptions } from './audit-disable-descriptions.mjs';
import { startDisableAudit } from './run-disable-audit';

const root = path.resolve(__dirname, '../..');
const ruleId = 'clubhouse-comments/require-disable-description';

function check(code: string, noInlineConfig: boolean) {
  const linter = new Linter();
  const messages = linter.verify(code, [{
    linterOptions: { noInlineConfig },
    plugins: { 'clubhouse-comments': { rules: { 'require-disable-description': requireDisableDescription } } },
    rules: { [ruleId]: 'error', 'no-unused-vars': 'error', 'no-undef': 'error' },
  }]);
  expect(messages.some(message => message.fatal)).toBe(false);
  return { messages, suppressed: linter.getSuppressedMessages() };
}

describe('ESLint disable descriptions', () => {
  it.each([
    '/* eslint-disable no-unused-vars */\nconst unused = 1;',
    '/* eslint-disable */\nconst unused = 1;',
    '// eslint-disable-next-line no-unused-vars\nconst unused = 1;',
    '// eslint-disable-next-line\nconst unused = 1;',
    'const unused = 1; // eslint-disable-line no-unused-vars',
    'const unused = 1; // eslint-disable-line',
    '/* eslint-disable no-unused-vars, no-undef */\nconst unused = missing;',
    '/* eslint-disable no-unused-vars --   */\nconst unused = 1;',
    '/* eslint-disable no-unused-vars --missing-separator-space */\nconst unused = 1;',
    '/* eslint-disable clubhouse-comments/require-disable-description */',
  ])('finds an unexplained effective directive in the unsuppressible audit: %s', code => {
    expect(check(code, true).messages.filter(message => message.ruleId === ruleId)).toEqual([
      expect.objectContaining({ severity: 2, messageId: 'missing' }),
    ]);
  });

  it.each([
    '/* eslint-disable no-unused-vars -- deliberately unused fixture value */\nconst unused = 1;',
    '/* eslint-disable -- fixture keeps an intentionally unused value */\nconst unused = 1;',
    '// eslint-disable-next-line no-unused-vars -- deliberately unused fixture value\nconst unused = 1;',
    'const unused = 1; // eslint-disable-line no-unused-vars -- deliberately unused fixture value',
    '/* eslint-disable no-unused-vars, no-undef -- fixture probes missing and unused values */\nconst unused = missing;',
    '/* eslint-disable-next-line no-unused-vars --\n deliberately unused fixture value */\nconst unused = 1;',
    '/* eslint-disable no-unused-vars --- deliberately unused fixture value */\nconst unused = 1;',
    '/* eslint-disable no-unused-vars -- test */\nconst unused = 1;',
    '/* eslint-disable no-unused-vars\t--\tdeliberately unused fixture value */\nconst unused = 1;',
  ])('accepts ESLint-parsed justifications and preserves normal suppression: %s', code => {
    expect(check(code, true).messages.filter(message => message.ruleId === ruleId)).toEqual([]);
    const normal = check(code, false);
    expect(normal.messages).toEqual([]);
    expect(normal.suppressed.some(message => message.ruleId === 'no-unused-vars')).toBe(true);
    expect(normal.suppressed.every(message => message.suppressions.every(suppression => suppression.justification.trim()))).toBe(true);
    if (code.includes('no-unused-vars, no-undef')) {
      const unsuppressed = check('const unused = missing;', false);
      expect(unsuppressed.messages.map(message => message.ruleId).sort()).toEqual(['no-undef', 'no-unused-vars']);
      expect(normal.suppressed.map(message => message.ruleId).sort()).toEqual(['no-undef', 'no-unused-vars']);
    }
  });

  it.each([
    '/* eslint-disable */\nconst unused = 1;',
    '/* eslint-disable clubhouse-comments/require-disable-description */',
  ])('proves why unscoped and self-disables need the audit: %s', code => {
    const normal = check(code, false);
    expect(normal.messages).toEqual([]);
    expect(normal.suppressed).toContainEqual(expect.objectContaining({ ruleId, messageId: 'missing' }));
    expect(check(code, true).messages).toContainEqual(expect.objectContaining({ ruleId, messageId: 'missing', severity: 2 }));
  });

  it.each([
    'export const text = "eslint-disable no-unused-vars";',
    '// eslint-disable no-unused-vars\nexport const value = 1;',
    '/* eslint-enable no-unused-vars */\nexport const value = 1;',
    '// eslint-disable-next-lineish no-unused-vars\nexport const value = 1;',
    '/** eslint-disable no-unused-vars */\nexport const value = 1;',
    '/* prose mentioning eslint-disable no-unused-vars */\nexport const value = 1;',
  ])('ignores text ESLint does not treat as a disabling directive: %s', code => {
    expect(check(code, true).messages.filter(message => message.ruleId === ruleId)).toEqual([]);
  });

  it('enables the rule normally without weakening ignore or inline suppression configuration', async () => {
    const eslint = new ESLint({ cwd: root });
    const config = await eslint.calculateConfigForFile(path.join(root, 'src/shared/disable-description-probe.ts'));
    expect(config.rules[ruleId]).toEqual([2]);
    expect(config.linterOptions.noInlineConfig).not.toBe(true);
    expect(config.linterOptions.reportUnusedDisableDirectives).toBe(2);
    expect(config.processor).toBeUndefined();
    expect(await eslint.isPathIgnored(path.join(root, 'src/main/orchestrators/adapters/codex-protocol/generated-meta.ts'))).toBe(true);
    const [result] = await eslint.lintText('// eslint-disable-next-line @typescript-eslint/no-unused-vars -- deliberately unused fixture value\nconst unused = 1;\nexport {};', {
      filePath: path.join(root, 'src/shared/disable-description-probe.ts'),
    });
    expect(result.messages).toEqual([]);
    expect(result.suppressedMessages).toContainEqual(expect.objectContaining({ ruleId: '@typescript-eslint/no-unused-vars' }));
  });

  it('uses the configured parser and cannot suppress missing descriptions in the audit', async () => {
    const eslint = new ESLint({ cwd: root });
    const filename = path.join(root, 'src/shared/disable-description-probe.ts');
    const config = await eslint.calculateConfigForFile(filename);
    const linter = new Linter({ cwd: root });
    const audit = (code: string) => verifyDisableDescriptions(linter, config.languageOptions, filename, code);
    expect(audit('/* eslint-disable */\nconst value: number = 1;')).toContainEqual(
      expect.objectContaining({ ruleId, messageId: 'missing' }),
    );
    expect(audit('/* eslint-disable clubhouse-comments/require-disable-description */\nconst value: number = 1;')).toContainEqual(
      expect.objectContaining({ ruleId, messageId: 'missing' }),
    );
    const justified = audit('/* eslint-disable -- intentionally unused fixture */\nconst value: number = 1;');
    expect(justified.filter(message => message.ruleId === ruleId || message.fatal)).toEqual([]);
    expect(audit('const broken: = ;')).toContainEqual(expect.objectContaining({ fatal: true }));
  });

  it('rejects incomplete reports and reports containing actionable failures', () => {
    expect(() => assertCompletedDisableAudit({})).toThrow();
    expect(() => assertCompletedDisableAudit(createAuditReport())).toThrow(/did not complete/);
    const clean = { ...createAuditReport(), spent: { ...createAuditReport().spent, complete: 1 } };
    expect(() => assertCompletedDisableAudit(clean)).not.toThrow();
    for (const key of ['missing', 'fatal', 'errors'] as const) {
      expect(() => assertCompletedDisableAudit({ ...clean, [key]: [{ file: 'probe.ts', line: 1, message: 'planted failure' }] }))
        .toThrow(/planted failure/);
    }
    expect(() => assertCompletedDisableAudit({ ...clean, candidateCount: 10_001 })).toThrow(/file counts/);
    expect(() => assertCompletedDisableAudit({ ...clean, totalBytes: 128 * 1024 * 1024 + 1 })).toThrow(/total bytes/);
    expect(() => assertCompletedDisableAudit({ ...clean, auditedCount: 1, candidateCount: 1 })).toThrow(/configCalls/);
  });

  it('audits tracked linted source even when a directive would disable the guard itself', async ({ signal, onTestFinished }) => {
    let run: ReturnType<typeof startDisableAudit> | undefined;
    onTestFinished(async () => {
      // Reap even after timeout; the parent retains progress from completed files
      // and prints complete=0 without relying on a killed child's finally.
      try { await run?.stop(); } finally {
        console.log(run?.diagnostic() ?? 'disable-audit config_calls=0 config_ms=0 verify_calls=0 verify_ms=0 complete=0');
      }
    });
    // Discovery, startup and verification all use the existing 15 s case budget.
    run = startDisableAudit(listAuditFiles(root), { cwd: root, signal });
    await run.result;
  });
});
