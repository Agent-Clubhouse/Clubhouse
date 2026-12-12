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
export const auditPhases = ['idle', 'setup', 'ignore', 'read', 'config', 'verify', 'finalize', 'done'];

export function createAuditReport() {
  return {
    candidateCount: 0, auditedCount: 0, totalBytes: 0,
    missing: [], fatal: [], errors: [],
    spent: {
      setupMs: 0, ignoreCalls: 0, ignoreMs: 0, readCalls: 0, readMs: 0, configCalls: 0, configMs: 0, verifyCalls: 0, verifyMs: 0, complete: 0,
      verifyLastMs: 0, verifyLastIndex: 0, verifyLastBytes: 0,
      verifyMaxMs: 0, verifyMaxIndex: 0, verifyMaxBytes: 0, verifiedBytes: 0,
    },
    timing: { phase: 'idle', candidateIndex: 0, elapsedMs: 0 },
  };
}

/** Validate diagnostic scalars only; these never decide final-report acceptance. */
export function readVerifyMeasurements(spent, candidateCount, totalBytes) {
  if (!spent || typeof spent !== 'object') return;
  const { verifyLastMs, verifyLastIndex, verifyLastBytes, verifyMaxMs, verifyMaxIndex, verifyMaxBytes, verifiedBytes } = spent;
  // Validate every diagnostic scalar before comparisons can coerce JSON objects.
  if ([verifyLastMs, verifyLastIndex, verifyLastBytes, verifyMaxMs, verifyMaxIndex, verifyMaxBytes, verifiedBytes,
    spent.verifyMs, spent.verifyCalls, candidateCount, totalBytes]
    .some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) return;
  if ([verifyLastMs, verifyMaxMs].some(ms => !Number.isFinite(ms) || ms < 0 || ms > spent.verifyMs)
    || verifyLastMs > verifyMaxMs
    || [verifyLastIndex, verifyMaxIndex].some(index => !Number.isSafeInteger(index) || index < 0 || index > candidateCount)
    || verifyMaxIndex > verifyLastIndex
    || (verifyMaxIndex === verifyLastIndex && (verifyMaxMs !== verifyLastMs || verifyMaxBytes !== verifyLastBytes))
    || [verifyLastBytes, verifyMaxBytes].some(bytes => !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 16 * 1024 * 1024 || bytes > verifiedBytes)
    || !Number.isSafeInteger(verifiedBytes) || verifiedBytes < 0 || verifiedBytes > totalBytes
    || verifiedBytes > 128 * 1024 * 1024 || verifiedBytes > spent.verifyCalls * 16 * 1024 * 1024
    || (verifyMaxIndex !== verifyLastIndex && verifyMaxBytes + verifyLastBytes > verifiedBytes)) return;
  if (spent.verifyCalls === 0) {
    if ([verifyLastMs, verifyLastIndex, verifyLastBytes, verifyMaxMs, verifyMaxIndex, verifyMaxBytes, verifiedBytes].some(value => value !== 0)) return;
  } else if (verifyLastIndex < spent.verifyCalls || verifyMaxIndex === 0) return;
  return { verifyLastMs, verifyLastIndex, verifyLastBytes, verifyMaxMs, verifyMaxIndex, verifyMaxBytes, verifiedBytes };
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
  const started = performance.now();
  const snapshot = (phase, candidateIndex) => {
    report.timing = { phase, candidateIndex, elapsedMs: performance.now() - started };
    progress(report);
  };
  report.candidateCount = files.length;
  assert(files.length <= 10_000, 'Directive audit exceeds 10,000 candidate files');
  snapshot('setup', 0);
  const setupStart = performance.now();
  const eslint = new ESLint({ cwd });
  const linter = new Linter({ cwd });
  report.spent.setupMs = performance.now() - setupStart;
  for (const [index, file] of files.entries()) {
    const absolute = path.join(cwd, file);
    snapshot('ignore', index + 1);
    const ignoreStart = performance.now();
    // The first ignore check can load config; explicit configMs alone excludes it.
    const ignored = await eslint.isPathIgnored(absolute);
    report.spent.ignoreMs += performance.now() - ignoreStart;
    report.spent.ignoreCalls += 1;
    if (ignored) continue;
    snapshot('read', index + 1);
    const readStart = performance.now();
    const bytes = fs.statSync(absolute).size;
    assert(bytes <= 16 * 1024 * 1024, `${file}: directive audit exceeds 16 MiB file cap`);
    report.totalBytes += bytes;
    assert(report.totalBytes <= 128 * 1024 * 1024, 'Directive audit exceeds 128 MiB total cap');
    const code = fs.readFileSync(absolute, 'utf8');
    report.spent.readMs += performance.now() - readStart;
    report.spent.readCalls += 1;
    if (!code.includes('eslint-disable')) continue;
    snapshot('config', index + 1);
    const configStart = performance.now();
    const config = await eslint.calculateConfigForFile(absolute);
    report.spent.configMs += performance.now() - configStart;
    report.spent.configCalls += 1;
    snapshot('verify', index + 1);
    const verifyStart = performance.now();
    const messages = verifyDisableDescriptions(linter, config.languageOptions, absolute, code);
    const verifyMs = performance.now() - verifyStart;
    report.spent.verifyMs += verifyMs;
    report.spent.verifyCalls += 1;
    // Completed calls only, including calls returning fatal/missing messages.
    // Indices are 1-based positions in the unchanged candidate list (0 = none).
    // Bytes use the existing capped pre-read stat size, not text length. On ties
    // max keeps the first candidate. Neither last nor max describes in-flight work.
    report.spent.verifyLastMs = verifyMs;
    report.spent.verifyLastIndex = index + 1;
    report.spent.verifyLastBytes = bytes;
    report.spent.verifiedBytes += bytes;
    if (report.spent.verifyMaxIndex === 0 || verifyMs > report.spent.verifyMaxMs) {
      report.spent.verifyMaxMs = verifyMs;
      report.spent.verifyMaxIndex = index + 1;
      report.spent.verifyMaxBytes = bytes;
    }
    report.auditedCount += 1;
    snapshot('finalize', index + 1);
    for (const message of messages) {
      if (message.fatal) report.fatal.push({ file, line: message.line, message: message.message });
      if (message.ruleId === ruleId) report.missing.push({ file, line: message.line, message: message.message });
    }
    assert(report.fatal.length === 0, `${file}: fatal directive audit parse: ${JSON.stringify(report.fatal)}`);
  }
  report.spent.complete = 1;
  report.timing = { phase: 'done', candidateIndex: files.length, elapsedMs: performance.now() - started };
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
  for (const key of ['ignoreCalls', 'readCalls']) {
    assert(Number.isSafeInteger(report.spent[key]) && report.spent[key] >= 0 && report.spent[key] <= report.candidateCount, `Invalid audit ${key}`);
  }
  for (const key of ['setupMs', 'ignoreMs', 'readMs', 'configMs', 'verifyMs']) {
    assert(Number.isFinite(report.spent[key]) && report.spent[key] >= 0, `Invalid audit ${key}`);
  }
  assert(report.timing && report.timing.phase === 'done' && report.timing.candidateIndex === report.candidateCount
    && Number.isFinite(report.timing.elapsedMs) && report.timing.elapsedMs >= 0, 'Invalid audit final timing');
  for (const key of ['missing', 'fatal', 'errors']) {
    assert(Array.isArray(report[key]) && report[key].length === 0, `Directive audit ${key}: ${JSON.stringify(report[key])}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  assert(process.send, 'The directive audit must run through its IPC parent');
  // Parent receipt measures observed startup, including module loading and IPC.
  process.send({ type: 'ready' });
  process.once('message', async ({ files }) => {
    const report = createAuditReport();
    try {
      assert(Array.isArray(files) && files.every(file => typeof file === 'string'), 'Invalid audit file list');
      await auditDisableDescriptions(root, report, files, ({ candidateCount, auditedCount, totalBytes, spent, timing }) => {
        process.send({ type: 'progress', candidateCount, auditedCount, totalBytes, spent, timing });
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
