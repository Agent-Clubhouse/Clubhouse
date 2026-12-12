import * as path from 'node:path';
import { statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { ESLint, Linter } from 'eslint';
import { describe, expect, it, vi } from 'vitest';
import { requireDisableDescription } from '../../eslint-rules/require-disable-description.mjs';
import { assertCompletedDisableAudit, auditDisableDescriptions, createAuditReport, listAuditFiles, readVerifyMeasurements, verifyDisableDescriptions } from './audit-disable-descriptions.mjs';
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
    const clean = { ...createAuditReport(), spent: { ...createAuditReport().spent, complete: 1 }, timing: { phase: 'done', candidateIndex: 0, elapsedMs: 0 } };
    expect(() => assertCompletedDisableAudit(clean)).not.toThrow();
    for (const key of ['missing', 'fatal', 'errors'] as const) {
      expect(() => assertCompletedDisableAudit({ ...clean, [key]: [{ file: 'probe.ts', line: 1, message: 'planted failure' }] }))
        .toThrow(/planted failure/);
    }
    expect(() => assertCompletedDisableAudit({ ...clean, candidateCount: 10_001 })).toThrow(/file counts/);
    expect(() => assertCompletedDisableAudit({ ...clean, totalBytes: 128 * 1024 * 1024 + 1 })).toThrow(/total bytes/);
    expect(() => assertCompletedDisableAudit({ ...clean, auditedCount: 1, candidateCount: 1 })).toThrow(/configCalls/);
    expect(() => assertCompletedDisableAudit({ ...clean, spent: { ...clean.spent, readMs: NaN } })).toThrow(/readMs/);
    expect(() => assertCompletedDisableAudit({ ...clean, timing: { ...clean.timing, phase: 'verify' } })).toThrow(/final timing/);
  });

  it('publishes the phase before real ESLint work and keeps completed totals separate', async () => {
    const report = createAuditReport();
    const snapshots: typeof report[] = [];
    const files = ['scripts/ci/disable-descriptions.test.ts', 'scripts/ci/check-windows-paths.mjs', 'scripts/ci/audit-disable-descriptions.mjs'];
    const bytes = files.map(file => statSync(path.join(root, file)).size);
    let clock = 0;
    const durations = [40, 10, 40];
    const originalVerify = Linter.prototype.verify;
    const time = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    // Keep real parsing/rule execution, with deterministic completed-call timings.
    const verify = vi.spyOn(Linter.prototype, 'verify').mockImplementation(function (this: Linter, ...args: Parameters<Linter['verify']>) {
      const messages = originalVerify.apply(this, args);
      clock += durations.shift()!;
      return messages;
    });
    try {
      await auditDisableDescriptions(root, report, files, (partial: typeof report) => {
        snapshots.push(structuredClone(partial));
      });
    } finally {
      verify.mockRestore();
      time.mockRestore();
    }
    expect(snapshots.map(partial => partial.timing.phase)).toEqual([
      'setup', ...files.flatMap(() => ['ignore', 'read', 'config', 'verify', 'finalize']),
    ]);
    const verifying = snapshots.find(partial => partial.timing.phase === 'verify')!;
    expect(verifying.spent.configCalls).toBe(1);
    expect(verifying.spent.verifyCalls).toBe(0);
    expect(verifying.auditedCount).toBe(0);
    expect(verifying.spent.verifyLastIndex).toBe(0);
    const second = snapshots.filter(partial => partial.timing.phase === 'finalize')[1];
    expect(second.spent).toMatchObject({
      verifyLastMs: 10, verifyLastIndex: 2, verifyLastBytes: bytes[1],
      verifyMaxMs: 40, verifyMaxIndex: 1, verifyMaxBytes: bytes[0], verifiedBytes: bytes[0] + bytes[1],
    });
    expect(snapshots.every(partial => partial.spent.complete === 0)).toBe(true);
    assertCompletedDisableAudit(report);
    expect(report.spent.ignoreCalls).toBe(3);
    expect(report.spent.readCalls).toBe(3);
    expect(report.spent.verifyCalls).toBe(3);
    expect(report.spent).toMatchObject({
      verifyMs: 90, verifyLastMs: 40, verifyLastIndex: 3, verifyLastBytes: bytes[2],
      verifyMaxMs: 40, verifyMaxIndex: 1, verifyMaxBytes: bytes[0], verifiedBytes: bytes.reduce((sum, size) => sum + size, 0),
    });
    expect(report.timing.elapsedMs).toBeGreaterThanOrEqual(
      report.spent.setupMs + report.spent.ignoreMs + report.spent.readMs + report.spent.configMs + report.spent.verifyMs,
    );
  });

  it('bounds completed verify measurements without making them an acceptance oracle', () => {
    const spent = {
      ...createAuditReport().spent, verifyCalls: 2, verifyMs: 50,
      verifyLastMs: 10, verifyLastIndex: 3, verifyLastBytes: 10,
      verifyMaxMs: 40, verifyMaxIndex: 1, verifyMaxBytes: 20, verifiedBytes: 30,
    };
    expect(readVerifyMeasurements(spent, 3, 30)).toMatchObject({ verifiedBytes: 30, verifyLastIndex: 3, verifyMaxIndex: 1 });
    for (const field of ['verifyLastMs', 'verifyLastIndex', 'verifyLastBytes', 'verifyMaxMs', 'verifyMaxIndex', 'verifyMaxBytes', 'verifiedBytes']) {
      for (const value of [{ toString: null }, '30', true]) {
        expect(readVerifyMeasurements({ ...spent, [field]: value }, 3, 30)).toBeUndefined();
      }
    }
    expect(readVerifyMeasurements(null, 3, 30)).toBeUndefined();
    expect(readVerifyMeasurements(spent, { toString: null }, 30)).toBeUndefined();
    expect(readVerifyMeasurements(spent, 3, { toString: null })).toBeUndefined();
    const invalid: Partial<typeof spent>[] = [
      { verifyLastMs: NaN }, { verifyLastMs: -1 }, { verifyMaxMs: Infinity }, { verifyMaxMs: 51 }, { verifyMaxMs: 9 },
      { verifyLastIndex: 4 }, { verifyLastIndex: 1 }, { verifyMaxIndex: 0 }, { verifyMaxIndex: 1.5 }, { verifyMaxIndex: 3 },
      { verifyLastBytes: -1 }, { verifyLastBytes: 31 }, { verifiedBytes: 29 }, { verifiedBytes: 31 }, { verifiedBytes: Infinity },
    ];
    for (const change of invalid) expect(readVerifyMeasurements({ ...spent, ...change }, 3, 30)).toBeUndefined();
    expect(readVerifyMeasurements({ ...spent, verifyMaxBytes: 16 * 1024 * 1024 + 1, verifiedBytes: 17 * 1024 * 1024 }, 3, 17 * 1024 * 1024)).toBeUndefined();
    expect(readVerifyMeasurements({ ...spent, verifyCalls: 9, verifyLastIndex: 9, verifiedBytes: 128 * 1024 * 1024 + 1 }, 9, 128 * 1024 * 1024 + 1)).toBeUndefined();
    expect(readVerifyMeasurements({ ...createAuditReport().spent, verifyLastIndex: 1 }, 1, 0)).toBeUndefined();
    const report = {
      ...createAuditReport(), spent: { ...createAuditReport().spent, complete: 1, verifyLastMs: NaN },
      timing: { phase: 'done', candidateIndex: 0, elapsedMs: 0 },
    };
    expect(() => assertCompletedDisableAudit(report)).not.toThrow();
    expect(() => assertCompletedDisableAudit({ ...report, fatal: [{ message: 'planted fatal' }] })).toThrow(/planted fatal/);
  });

  it('audits tracked linted source even when a directive would disable the guard itself', async ({ signal, onTestFinished }) => {
    let run: ReturnType<typeof startDisableAudit> | undefined;
    let discoveryMs: number | undefined;
    let discoveryComplete = false;
    onTestFinished(async () => {
      // Reap even after timeout; the parent retains progress from completed files
      // and prints complete=0 without relying on a killed child's finally.
      try { await run?.stop(); } finally {
        console.log(`${run?.diagnostic() ?? 'disable-audit complete=0 report_source=none'} discovery_ms=${discoveryMs === undefined ? 'na' : Math.round(discoveryMs)} discovery_complete=${discoveryComplete ? 1 : 0}`);
      }
    });
    // Discovery, startup and verification all use the existing 15 s case budget.
    const discoveryStart = performance.now();
    let files: string[];
    try {
      files = listAuditFiles(root);
      discoveryComplete = true;
    } finally { discoveryMs = performance.now() - discoveryStart; }
    run = startDisableAudit(files, { cwd: root, signal });
    await run.result;
  });
});
