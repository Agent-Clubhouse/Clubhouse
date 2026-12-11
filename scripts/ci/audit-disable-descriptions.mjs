/** The tracked-source directive audit, isolated from the nightly V8 worker. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ESLint, Linter } from 'eslint';
import { requireDisableDescription } from '../../eslint-rules/require-disable-description.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ruleId = 'clubhouse-comments/require-disable-description';
const extensions = '**/*.{js,cjs,mjs,jsx,ts,tsx,cts,mts}';

export function createAuditReport() {
  return {
    candidateCount: 0, auditedCount: 0, totalBytes: 0,
    missing: [], fatal: [], errors: [],
    spent: { configCalls: 0, configMs: 0, verifyCalls: 0, verifyMs: 0, complete: 0 },
  };
}

/** Keep the real per-file parser and ESLint's directive semantics. */
export function verifyDisableDescriptions(linter, languageOptions, filename, code) {
  return linter.verify(code, [{
    files: [extensions], languageOptions,
    // Ordinary lint continues to honor inline suppressions. Only this audit ignores them.
    linterOptions: { noInlineConfig: true },
    plugins: { 'clubhouse-comments': { rules: { 'require-disable-description': requireDisableDescription } } },
    rules: { [ruleId]: 'error' },
  }], { filename });
}

/** Run candidate discovery in the parent; config loading still owns its Git inventory. */
export function listAuditFiles(cwd) {
  const listed = spawnSync('git', ['grep', '-l', '-z', '--fixed-strings', 'eslint-disable', '--', '*.js', '*.cjs', '*.mjs', '*.jsx', '*.ts', '*.tsx', '*.cts', '*.mts'], {
    cwd, encoding: 'utf8', maxBuffer: 1024 * 1024,
  });
  if (listed.error) throw listed.error;
  assert([0, 1].includes(listed.status), `git grep failed: ${listed.stderr}`);
  const files = listed.stdout.split('\0').filter(Boolean);
  assert(files.length <= 10_000, 'Directive audit exceeds 10,000 candidate files');
  return files;
}

export async function auditDisableDescriptions(cwd, report, files, progress = () => {}) {
  const eslint = new ESLint({ cwd });
  const linter = new Linter({ cwd });
  report.candidateCount = files.length;
  assert(files.length <= 10_000, 'Directive audit exceeds 10,000 candidate files');
  progress(report);
  for (const file of files) {
    const absolute = path.join(cwd, file);
    if (await eslint.isPathIgnored(absolute)) continue;
    const bytes = fs.statSync(absolute).size;
    assert(bytes <= 16 * 1024 * 1024, `${file}: directive audit exceeds 16 MiB file cap`);
    report.totalBytes += bytes;
    assert(report.totalBytes <= 128 * 1024 * 1024, 'Directive audit exceeds 128 MiB total cap');
    const code = fs.readFileSync(absolute, 'utf8');
    if (!code.includes('eslint-disable')) continue;
    const configStart = performance.now();
    const config = await eslint.calculateConfigForFile(absolute);
    report.spent.configMs += performance.now() - configStart;
    report.spent.configCalls += 1;
    const verifyStart = performance.now();
    const messages = verifyDisableDescriptions(linter, config.languageOptions, absolute, code);
    report.spent.verifyMs += performance.now() - verifyStart;
    report.spent.verifyCalls += 1;
    report.auditedCount += 1;
    progress(report);
    for (const message of messages) {
      if (message.fatal) report.fatal.push({ file, line: message.line, message: message.message });
      if (message.ruleId === ruleId) report.missing.push({ file, line: message.line, message: message.message });
    }
    assert(report.fatal.length === 0, `${file}: fatal directive audit parse: ${JSON.stringify(report.fatal)}`);
  }
  report.spent.complete = 1;
}

/** Treat a missing/incomplete/malformed report as failure, even after exit 0. */
export function assertCompletedDisableAudit(report) {
  assert(report && typeof report === 'object', 'Missing directive audit report');
  for (const key of ['candidateCount', 'auditedCount', 'totalBytes']) {
    assert(Number.isSafeInteger(report[key]) && report[key] >= 0, `Invalid audit ${key}`);
  }
  assert(report.candidateCount <= 10_000 && report.auditedCount <= report.candidateCount, 'Invalid audit file counts');
  assert(report.totalBytes <= 128 * 1024 * 1024, 'Invalid audit total bytes');
  assert(report.spent && report.spent.complete === 1, 'Directive audit did not complete');
  for (const key of ['configCalls', 'verifyCalls']) {
    assert(report.spent[key] === report.auditedCount, `Invalid audit ${key}`);
  }
  for (const key of ['configMs', 'verifyMs']) {
    assert(Number.isFinite(report.spent[key]) && report.spent[key] >= 0, `Invalid audit ${key}`);
  }
  for (const key of ['missing', 'fatal', 'errors']) {
    assert(Array.isArray(report[key]) && report[key].length === 0, `Directive audit ${key}: ${JSON.stringify(report[key])}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  assert(process.send, 'The directive audit must run through its IPC parent');
  process.once('message', async ({ files }) => {
    const report = createAuditReport();
    try {
      assert(Array.isArray(files) && files.every(file => typeof file === 'string'), 'Invalid audit file list');
      await auditDisableDescriptions(root, report, files, ({ candidateCount, auditedCount, totalBytes, spent }) => {
        process.send({ type: 'progress', candidateCount, auditedCount, totalBytes, spent });
      });
      assertCompletedDisableAudit(report);
    } catch (error) {
      report.errors.push(error instanceof Error ? error.message : String(error));
      console.error(error);
      process.exitCode = 1;
    }
    process.send({ type: 'result', report }, () => process.disconnect());
  });
}
