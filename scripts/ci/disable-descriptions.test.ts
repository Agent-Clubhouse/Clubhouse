import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ESLint, Linter } from 'eslint';
import { describe, expect, it } from 'vitest';
import { requireDisableDescription } from '../../eslint-rules/require-disable-description.mjs';

const root = path.resolve(__dirname, '../..');
const ruleId = 'clubhouse-comments/require-disable-description';
const extensions = '**/*.{js,cjs,mjs,jsx,ts,tsx,cts,mts}';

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

  it('audits tracked linted source even when a directive would disable the guard itself', async ({ onTestFinished }) => {
    // Diagnostic: where this audit's time goes. Printed after a pass, a failure
    // or a timeout; complete=0 means the loop hadn't finished by then.
    const spent = { configCalls: 0, configMs: 0, verifyCalls: 0, verifyMs: 0, complete: 0 };
    onTestFinished(() => {
      console.log(`disable-audit config_calls=${spent.configCalls} config_ms=${Math.round(spent.configMs)} verify_calls=${spent.verifyCalls} verify_ms=${Math.round(spent.verifyMs)} complete=${spent.complete}`);
    });
    const eslint = new ESLint({ cwd: root });
    const linter = new Linter({ cwd: root });
    // Git limits scope to tracked candidate files; matching text is only a cheap
    // prefilter. The actual parser and ESLint's directive semantics decide below.
    const listed = spawnSync('git', ['grep', '-l', '-z', '--fixed-strings', 'eslint-disable', '--', '*.js', '*.cjs', '*.mjs', '*.jsx', '*.ts', '*.tsx', '*.cts', '*.mts'], {
      cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024,
    });
    if (listed.error) throw listed.error;
    expect([0, 1]).toContain(listed.status);
    const files = listed.stdout.split('\0').filter(Boolean);
    expect(files.length).toBeLessThanOrEqual(10_000);
    let totalBytes = 0;
    const missing = [];
    for (const file of files) {
      const absolute = path.join(root, file);
      if (await eslint.isPathIgnored(absolute)) continue;
      const bytes = fs.statSync(absolute).size;
      expect(bytes, file).toBeLessThanOrEqual(16 * 1024 * 1024);
      totalBytes += bytes;
      expect(totalBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
      const code = fs.readFileSync(absolute, 'utf8');
      if (!code.includes('eslint-disable')) continue;
      const configStart = performance.now();
      const config = await eslint.calculateConfigForFile(absolute);
      spent.configMs += performance.now() - configStart;
      spent.configCalls += 1;
      const verifyStart = performance.now();
      const messages = linter.verify(code, [{
        files: [extensions],
        languageOptions: config.languageOptions,
        // Only this test instance ignores inline disabling. Ordinary lint still
        // honors every existing suppression and all the production rules.
        linterOptions: { noInlineConfig: true },
        plugins: { 'clubhouse-comments': { rules: { 'require-disable-description': requireDisableDescription } } },
        rules: { [ruleId]: 'error' },
      }], { filename: absolute });
      spent.verifyMs += performance.now() - verifyStart;
      spent.verifyCalls += 1;
      expect(messages.filter(message => message.fatal), file).toEqual([]);
      for (const message of messages.filter(message => message.ruleId === ruleId)) {
        missing.push({ file, line: message.line, message: message.message });
      }
    }
    spent.complete = 1;
    expect(missing).toEqual([]);
  });
});
